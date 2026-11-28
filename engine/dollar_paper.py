"""Twenty dollar ETF paper models and stock↔dollar lead-lag research."""

import json
import sqlite3
from contextlib import closing

import numpy as np
import pandas as pd

from fetch_and_model import DATA_DIR, write_atomically
from macro_calculus import evidence
from macro_nowcast import _fit_ridge, _predict
from market_data import load_panel
from metrics import performance
from paper_cash import CASH_FRACTION, deployment, profit_size
from dollar_rules import DEVELOPMENT, EXTRA_TICKERS, HOLDOUT, RULES, TRADED, VALIDATION, targets as rule_targets

ROOT = DATA_DIR / "Research"
BOOK = ROOT / "dollar_paper"
START = pd.Timestamp("2023-01-01")
HORIZON = 5
COST = 0.0005
INITIAL = 10000.0
MIN_MOVE = 0.0015
MAX_SESSIONS = 30
PROFILES = [(0.0075, 0.25), (0.0075, 0.50), (0.015, 0.25), (0.015, 0.50)]
SIGNALS = {
    "Dollar trend": "UUP", "S&P 500 trend": "SPY", "Nasdaq-100 trend": "QQQ",
    "Treasury trend": "TLT", "Stock–Treasury rotation": "SPY-TLT",
}
TICKERS = ["UUP", "UDN", "SPY", "QQQ", "TLT"]


def quotes(panel):
    return panel.close[TICKERS].dropna()


def returns(opening, target):
    price = opening[target]
    return price.shift(-HORIZON - 1) / price.shift(-1) - 1


def make_forecast(features, actual, *, strided=False):
    """Fit only after the final open of a training trade is known."""
    data = features.to_numpy(dtype=float)
    truth = actual.reindex(features.index).to_numpy(dtype=float)
    finite = np.isfinite(data).all(axis=1)
    output = np.full(len(features), np.nan)
    dates = range(756, len(data), HORIZON if strided else 1)
    fitted, refit = None, 0
    for i in dates:
        if not finite[i]:
            continue
        if fitted is None or i >= refit:
            # Exit of row j is the open of j+6, already known by the close of i.
            stop = i - HORIZON
            start = max(0, stop - 1260)
            use = finite[start:stop] & np.isfinite(truth[start:stop])
            if use.sum() < 250:
                continue
            fitted = _fit_ridge(data[start:stop][use], truth[start:stop][use], alpha=10)
            refit = i + 10
        output[i], _ = _predict(fitted, data[i])
    return pd.Series(output, index=features.index)


def predictors(close, own, other, lookback):
    p = np.log(close)
    frame = pd.DataFrame({"own5": p[own].diff(5), "own20": p[own].diff(20)})
    instruments = other.split("-")
    signal = p[instruments[0]].diff(lookback)
    if len(instruments) == 2:
        signal = signal - p[instruments[1]].diff(lookback)
    frame["signal"] = signal
    return frame


def compare_direction(close, opening, target, driver, actual=None):
    features = predictors(close, target, driver, 20)
    actual = returns(opening, target) if actual is None else actual
    predictions = pd.DataFrame({"actual": actual,
                                "own": make_forecast(features[["own5", "own20"]], actual, strided=True),
                                "withDriver": make_forecast(features, actual, strided=True)})
    result = predictions.loc[START:].dropna()
    if len(result) < 12:
        return None
    scores = {}
    for key, prediction in {"flat": 0.0, "own": result.own, "withDriver": result.withDriver}.items():
        scores[key] = {"rmse": float(np.sqrt(((prediction - result.actual) ** 2).mean())),
                       "direction": float((np.sign(prediction) == np.sign(result.actual)).mean()) if key != "flat" else None}
    gain = (result.own - result.actual) ** 2 - (result.withDriver - result.actual) ** 2
    ci, p = evidence(gain)
    return {"target": target, "driver": driver, "n": len(result), "horizon": HORIZON, "scores": scores,
            "lossGainCI": ci, "p": p, "start": str(result.index[0].date()), "end": str(result.index[-1].date())}


def positions(scores):
    return scores.map(lambda v: "UUP" if v > MIN_MOVE else "UDN" if v < -MIN_MOVE else "")


def backtest(scores, opening, close, profile):
    signals = scores.dropna()
    if signals.empty:
        return pd.Series(dtype=float), pd.Series(dtype=float)
    first = signals.index[0]
    book = new_account(str(first.date()))
    book["pending"] = positions(signals.head(1)).iloc[0]
    advance(book, scores, opening, close.loc[first:], profile)
    equity = pd.Series({pd.Timestamp(r["date"]): r["equity"] for r in book["history"]})
    fills = pd.Series(0.0, index=equity.index)
    for fill in book["fills"]:
        fills.loc[pd.Timestamp(fill["date"])] += fill["shares"] * fill["price"] / equity.loc[fill["date"]]
    return equity.pct_change(fill_method=None).dropna(), fills


def new_account(day):
    return {"last": day, "cash": INITIAL, "ticker": "", "shares": 0, "equity": INITIAL, "basis": 0.0,
            "profitCash": 0.0, "taken": False, "heldBars": 0, "expired": "", "pending": "",
            "history": [{"date": day, "equity": INITIAL}], "fills": [], "cashEvents": []}


def book_distribution(state, ticker, stamp, amount):
    state["cash"] += amount
    if amount:
        state.setdefault("cashEvents", []).append({"ticker": ticker, "date": stamp, "reason": "ETF distribution", "notional": amount})


def execute(state, desired, prices, stamp, profile, max_bars, *, final=False, cost=COST, stop=None, entry_reason="Forecast cleared costs", tick=True):
    trigger, portion = profile
    held = state["ticker"]
    if not desired or desired != state["expired"]:
        state["expired"] = ""
    timed_out = tick and held and state["heldBars"] >= max_bars
    stopped = held and stop and float(prices[held]) * (1 - cost) + state.get("dividendsPerShare", 0) <= state["basis"] * (1 - stop)
    if timed_out or stopped:
        state["expired"] = held
    if final or desired == state["expired"]:
        desired = ""
    def sell(shares, reason):
        price = float(prices[held])
        proceeds = price * shares * (1 - cost)
        gain = proceeds - state["basis"] * shares
        state["cash"] += proceeds
        state["profitCash"] += max(0.0, gain) * 0.5
        state["shares"] -= shares
        state["fills"].append({"date": stamp, "side": "sell", "ticker": held, "shares": shares, "price": price,
                               "fee": price * shares * cost, "tradingPnl": gain, "reason": reason})
        if state["shares"] == 0:
            state.update(ticker="", basis=0.0, heldBars=0, taken=False, dividendsPerShare=0.0)
    if held and (held != desired or timed_out or stopped or final):
        sell(state["shares"], "Session end" if final else "Protective stop" if stopped else "Maximum holding time" if timed_out else "Signal changed")
    elif held and not state["taken"]:
        shares = profit_size(state["shares"], float(prices[held]) * (1 - cost) + state.get("dividendsPerShare", 0), state["basis"], trigger, portion, whole=True)
        if shares:
            sell(shares, "Profit target")
            state["taken"] = state["shares"] > 0
            if not state["shares"]:
                desired = ""
                state["expired"] = held
    if not state["ticker"] and desired and not state["taken"]:
        price = float(prices[desired])
        basis = price * (1 + cost)
        budget = deployment(state["cash"], state["cash"], state["profitCash"])
        shares = int(budget / basis)
        if shares:
            state["cash"] -= shares * basis
            state.update(ticker=desired, shares=shares, basis=basis, heldBars=0, taken=False, dividendsPerShare=0.0)
            state["fills"].append({"date": stamp, "side": "buy", "ticker": desired, "shares": shares, "price": price,
                                   "fee": price * shares * cost, "reason": entry_reason})
    if tick and state["ticker"]:
        state["heldBars"] += 1
    return state


def advance(state, scores, opening, close, profile, now_date=None):
    desired = positions(scores)
    for date, prices in close.iterrows():
        day = str(date.date())
        if day <= state["last"]:
            continue
        if now_date is not None and day >= now_date:
            break
        execute(state, state["pending"], opening.loc[date], day, profile, MAX_SESSIONS)
        mark = float(prices[state["ticker"]]) if state["ticker"] else None
        equity = state["cash"] + (state["shares"] * mark if mark is not None else 0)
        state.update(last=day, equity=equity, pending=desired.at[date], markPrice=mark)
        state["history"].append({"date": day, "equity": equity})
    return state


def advance_rule(state, rule, desired, opening, close, dividends, cost=COST):
    pending = desired.shift().fillna("")
    for day in close.index[close.index > pd.Timestamp(state["last"])]:
        stamp = day.date().isoformat()
        watched = state.get("intradaySession") == stamp
        if state.get("intradaySession", "") > stamp:
            continue  # the watch already started a later session
        held = state["ticker"]
        if watched:
            if symbol := state.pop("intradayDividendSymbol", ""):
                owed = dividends.at[day, symbol] - state.pop("intradayDividendPaid", 0)
                book_distribution(state, symbol, stamp, owed * state.pop("intradayDividendShares", 0))
                if held == symbol:
                    state["dividendsPerShare"] = state.get("dividendsPerShare", 0) + owed
            for key in ("intradaySession", "intradayMinute"):
                state.pop(key, None)
        elif held:
            payout = dividends.at[day, held]
            book_distribution(state, held, stamp, payout * state["shares"])
            state["dividendsPerShare"] = state.get("dividendsPerShare", 0) + payout
        if not watched:
            execute(state, pending.at[day], opening.loc[day], stamp, (rule.target, rule.trim), rule.hold,
                    cost=cost, stop=rule.stop, entry_reason="Strategy entry condition met")
        held = state["ticker"]
        mark = float(close.at[day, held]) if held else None
        equity = state["cash"] + (state["shares"] * mark if mark is not None else 0)
        state.update(last=stamp, equity=equity, pending=desired.at[day], markPrice=mark)
        state["history"].append({"date": stamp, "equity": equity})
    return state


def evaluate_rule(rule, desired, opening, close, dividends, start, end=None, cost=COST):
    clip = close.loc[start:end]
    if clip.empty:
        return {}, pd.Series(dtype=float)
    accounts = new_account((clip.index[0] - pd.Timedelta(days=1)).date().isoformat())
    advance_rule(accounts, rule, desired, opening, clip, dividends, cost)
    equity = pd.Series([day["equity"] for day in accounts["history"][1:]], index=clip.index)
    returns = equity.pct_change(fill_method=None)
    returns.iloc[0] = equity.iloc[0] / INITIAL - 1
    return {**performance(returns), "entries": sum(r["side"] == "buy" for r in accounts["fills"])}, returns


def currency_research(panel):
    names = TICKERS + EXTRA_TICKERS
    close, opening = panel.close.reindex(columns=names), panel.open.reindex(columns=names)
    dates = close.index[(close.gt(0) & opening.gt(0)).all(axis=1)]
    if not len(dates):
        return {}, []
    dates = dates.sort_values()
    close, opening = close.loc[dates], opening.loc[dates]
    dividends = panel.dividends.reindex(index=dates, columns=names).fillna(0)
    returns = panel.total_return().reindex(index=dates, columns=names).fillna(0)
    total = (1 + returns).cumprod()
    rate_path = DATA_DIR / "Macro" / "fred" / "DGS2.csv"
    observed = pd.read_csv(rate_path, index_col="date", parse_dates=True)["DGS2"].dropna() if rate_path.exists() else pd.Series(dtype=float)
    rate = observed.reindex(dates, method="ffill", tolerance=pd.Timedelta(days=7)).shift(2)
    desired = rule_targets(total, rate)
    metadata, exports = {}, []
    for rule in RULES:
        target = desired[rule.id]
        development, r0 = evaluate_rule(rule, target, opening, close, dividends, DEVELOPMENT, "2022-12-31")
        validation, r1 = evaluate_rule(rule, target, opening, close, dividends, VALIDATION, "2024-12-31")
        holdout, r2 = evaluate_rule(rule, target, opening, close, dividends, HOLDOUT)
        stressed, _ = evaluate_rule(rule, target, opening, close, dividends, HOLDOUT, cost=COST * 2)
        shadow = validation.get("totalReturn", 0) > 0 and holdout.get("totalReturn", 0) > 0
        keep = (shadow
                and stressed.get("totalReturn", 0) > 0 and validation.get("entries", 0) >= 4 and holdout.get("entries", 0) >= 4)
        metadata[rule.id] = {"rule": rule, "target": target, "opening": opening, "close": close, "dividends": dividends,
                             "development": development, "validation": validation, "holdout": holdout, "stressed": stressed,
                             "eligible": keep, "shadow": shadow}
        for label, sample in (("development", r0), ("validation", r1), ("holdout", r2)):
            exports.extend({"id": rule.id, "date": day.date().isoformat(), "return": r, "sample": label} for day, r in sample.items())
    return metadata, exports


def run(book=BOOK):
    from report_provenance import frame_version, provenance
    panel = load_panel(start="2012-01-01", tickers=TICKERS + EXTRA_TICKERS, min_avg_dollar_volume=0, min_avg_price=0)
    close = quotes(panel)
    opening = panel.open.reindex(close.index)[TICKERS]
    valid = opening.gt(0).all(axis=1)
    close, opening = close.loc[valid], opening.loc[valid]
    last = str(close.index[-1].date())
    actual = returns(opening, "UUP")
    variants, chart_rows = [], []
    for label, source in SIGNALS.items():
        lookback = 20
        scores = make_forecast(predictors(close, "UUP", source, lookback), actual)
        for trigger, portion in PROFILES:
            model_id = 300 + len(variants)
            profile = (trigger, portion)
            equity, turnover = backtest(scores, opening, close, profile)
            earlier = equity[equity.index < START]
            later = equity[equity.index >= START]
            variants.append((model_id, label, source, lookback, profile, scores, performance(earlier, turnover=turnover),
                             performance(later, turnover=turnover)))
            chart_rows.extend({"id": model_id, "date": str(t.date()), "return": v, "sample": "later" if t >= START else "earlier"}
                              for t, v in equity.items())
    comparisons = [compare_direction(close, opening, "UUP", "SPY"),
                   compare_direction(close, opening, "SPY", "UUP"),
                   compare_direction(close, opening, "UUP", "TLT")]
    dxy_path = DATA_DIR / "Macro" / "dxy_proxy.csv"
    if dxy_path.exists():
        dxy = pd.read_csv(dxy_path, index_col="date", parse_dates=True)["dxy"].reindex(close.index)
        proxy = close.assign(DXY=dxy.shift(1)).dropna()   # the previous session’s FX quote is available by stock close
        comparisons.append(compare_direction(proxy, opening.reindex(proxy.index), "DXY", "SPY",
            actual=(proxy.DXY.shift(-HORIZON - 1) / proxy.DXY.shift(-1) - 1)))
    report = {"asOf": last, "comparisons": [c for c in comparisons if c], "accounts": []}
    candidates, study_rows = currency_research(panel)
    report["provenance"] = provenance(("dollar_paper.py", "dollar_rules.py", "paper_cash.py", "market_data.py"),
                                      frame_version({"open": panel.open, "close": panel.close, "dividends": panel.dividends}),
                                      "Hash of indexed opening, closing and dividend inputs for the ETF strategies")
    chart_rows.extend(study_rows)
    book.mkdir(parents=True, exist_ok=True)
    with closing(sqlite3.connect(book / "book.sqlite3", timeout=30)) as db, db:
        db.execute("BEGIN IMMEDIATE")
        db.execute("CREATE TABLE IF NOT EXISTS account (id INTEGER PRIMARY KEY, payload TEXT NOT NULL)")
        for model_id, label, source, horizon, profile, scores, earlier, later in variants:
            row = db.execute("SELECT payload FROM account WHERE id = ?", (model_id,)).fetchone()
            if row:
                state = json.loads(row[0])
                state = {**new_account(state["last"]), **state}
                state["pending"] = ""
                state = advance(state, scores * 0, opening, close, profile)
            else:
                state = new_account(last)
            db.execute("INSERT OR REPLACE INTO account VALUES (?, ?)", (model_id, json.dumps(state)))
            report["accounts"].append({"id": model_id, "label": f"{label} · {profile[0]:.2%} target / {profile[1]:.0%} trim",
                                      "driver": source, "lookback": horizon, "archived": bool(candidates),
                                      "profitTrigger": profile[0], "profitFraction": profile[1], "cashReserve": CASH_FRACTION,
                                      "forecast": float(scores.iloc[-1]) if np.isfinite(scores.iloc[-1]) else None,
                                      "earlier": earlier, "backtest": later, **state})
        for model_id, candidate in candidates.items():
            rule, desired = candidate["rule"], candidate["target"]
            as_of = desired.index[-1].date().isoformat()
            row = db.execute("SELECT payload FROM account WHERE id=?", (model_id,)).fetchone()
            state = json.loads(row[0]) if row else new_account(as_of)
            # Eligibility selects accounts at deployment, never changes an already opened book mid-trade.
            state["active"] = True  # all approved replacement models collect forward paper evidence
            active = True
            if active:
                state = advance_rule(state, rule, desired, candidate["opening"], candidate["close"], candidate["dividends"])
                state["pending"] = desired.iloc[-1]
            db.execute("INSERT OR REPLACE INTO account VALUES (?, ?)", (model_id, json.dumps(state, allow_nan=False)))
            report["accounts"].append({"id": model_id, "label": rule.label, "driver": rule.family, "description": rule.description,
                                       "cashReserve": CASH_FRACTION, "profitTrigger": rule.target, "profitFraction": rule.trim,
                                       "stop": rule.stop, "hold": rule.hold, "active": active, "eligible": candidate["eligible"],
                                       "earlier": candidate["development"], "validation": candidate["validation"],
                                       "backtest": candidate["holdout"], "stressed": candidate["stressed"], **state})
        write_atomically(book / "backtests.csv", pd.DataFrame(chart_rows).to_csv(index=False).encode())
        write_atomically(book / "status.json", json.dumps(report, allow_nan=False).encode())
        write_atomically(book / "lead_lag.json", json.dumps({k: report[k] for k in ("asOf", "comparisons")}, allow_nan=False).encode())
    return report


if __name__ == "__main__":
    report = run()
    print(json.dumps({"asOf": report["asOf"], "accounts": len(report["accounts"]), "comparisons": report["comparisons"],
                      "pending": pd.Series(a["pending"] for a in report["accounts"]).value_counts().to_dict()}))
