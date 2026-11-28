"""Select hourly crypto rules before the evaluation year and publish costed replay evidence."""

import argparse
import csv
import json
from dataclasses import asdict
from datetime import datetime, timezone

import numpy as np
import pandas as pd

import crypto_signals as signals
from crypto_chart import _fetch_hourly
from crypto_data import CRYPTO_DIR, write_json
from crypto_intraday import FEE, INITIAL, SLIP, execute_open, iso, new_account, short_carry
from paper_cash import MAX_INVESTED

TRAIN_START = pd.Timestamp("2021-11-01", tz="UTC")
TRAIN_END = pd.Timestamp("2025-11-28", tz="UTC")
RETROSPECTIVE_END = pd.Timestamp("2026-11-28T06:00:00Z")
WINDOWS = {"24h": pd.Timedelta(days=1), "7d": pd.Timedelta(days=7),
           "1m": pd.DateOffset(months=1), "1y": pd.DateOffset(years=1)}
PAPER = CRYPTO_DIR / "paper"


def load_history(symbol, end, refresh):
    path = CRYPTO_DIR / "hourly_full" / f"{symbol}.csv"
    frames = [pd.read_csv(file) for file in
              (path, CRYPTO_DIR / "hourly" / f"{symbol}.csv") if file.is_file()]
    history = pd.concat(frames) if frames else pd.DataFrame(columns=["ts", "open", "close", "volume"])
    if refresh:
        start = (pd.Timestamp(int(history.ts.max()), unit="s", tz="UTC") - pd.Timedelta(hours=2)
                 if len(history) else TRAIN_START - pd.Timedelta(days=42))
        if start < end:
            history = pd.concat([history, _fetch_hourly(symbol, start, end)])
        history = history[history.ts < end.timestamp()].drop_duplicates("ts", keep="last").sort_values("ts")
        path.parent.mkdir(parents=True, exist_ok=True)
        temp = path.with_suffix(".tmp")
        history.to_csv(temp, index=False)
        temp.replace(path)
    stamps = pd.date_range(TRAIN_START - pd.Timedelta(days=42), end - pd.Timedelta(hours=1), freq="h")
    frame = history.drop_duplicates("ts", keep="last").set_index("ts").reindex(stamps.as_unit("s").asi8)
    frame.index = stamps
    return frame.where(frame.open.gt(0) & frame.close.gt(0), np.nan, axis=0)


def replay(frame, values, rule, start, end, audit=None):
    """Act on a signal only after its bar closes, with the runner's cash and fill policy."""
    stamps = frame.index.as_unit("s").asi8
    opens, closes = frame.open.to_numpy(), frame.close.to_numpy()
    entries, exits = signals.signals(rule, values)
    valid = values.valid.to_numpy()
    first, stop = frame.index.searchsorted([start, end])
    equity = np.full(stop - first + 1, INITIAL)
    fills = np.zeros(stop - first + 1, dtype=int)
    costs = np.zeros((stop - first + 1, 3))
    state = new_account()
    if first and entries[first - 1]:
        state["pending"] = "BUY"
        state["pendingReason"] = f"{rule.name} met its entry conditions."
    last_mark = INITIAL
    for i in range(first, stop):
        stamp = int(stamps[i])
        offset = i - first + 1
        fill = None
        financing = 0.0
        if not valid[i]:
            state["pending"] = None
        else:
            if state["qty"] or state["pending"]:
                financing = short_carry(state, stamp, rule)
                fill = execute_open(state, stamp, opens[i], rule, record=audit is not None)
                financing += short_carry(state, stamp + signals.HOUR, rule)
            state["pending"], state["pendingReason"] = signals.close_signal(state, rule, stamp, closes[i], entries[i], exits[i])
        if np.isfinite(closes[i]):
            last_mark = state["cash"] + rule.direction * state["qty"] * closes[i]
        equity[offset], fills[offset] = last_mark, int(bool(fill))
        if audit is not None:
            fee = (fill or {}).get("fee", 0)
            slippage = abs(fill["price"] - opens[i]) * fill["qty"] if fill else 0
            costs[offset] = (fee, slippage, financing)
            action = state["pending"]
            if rule.direction < 0:
                action = {"BUY": "SHORT", "SELL": "COVER"}.get(action)
            audit.writerow([iso(stamp + signals.HOUR), last_mark, state["cash"], rule.direction * state["qty"],
                            None if not np.isfinite(closes[i]) else closes[i], action or "HOLD",
                            (fill or {}).get("side"), (fill or {}).get("price"), (fill or {}).get("qty"), fee, slippage, financing,
                            None if not np.isfinite(opens[i]) else opens[i],
                            None if not np.isfinite(frame.volume.iat[i]) else frame.volume.iat[i]])
    columns = {"equity": equity, "fills": fills}
    if audit is not None:
        columns.update(fees=costs[:, 0], slippage=costs[:, 1], shortCarry=costs[:, 2])
    return pd.DataFrame(columns, index=pd.date_range(start, end, freq="h"))


def metrics(path):
    equity = path.equity
    daily = equity.resample("D").last().pct_change().dropna()
    risk = daily.std()
    result = {"start": equity.index[0].isoformat(), "end": equity.index[-1].isoformat(),
            "totalReturn": float(equity.iloc[-1] / equity.iloc[0] - 1),
            "maxDrawdown": float((equity / equity.cummax() - 1).min()),
            "sharpe": float(daily.mean() / risk * np.sqrt(365)) if risk > 0 else None,
            "fills": int(path.fills.iloc[1:].sum()), "hours": len(path) - 1}
    if "fees" in path:
        costs = path[["fees", "slippage", "shortCarry"]].iloc[1:].sum().to_dict()
        result.update(costs=costs, grossReturn=result["totalReturn"] + sum(costs.values()) / equity.iloc[0])
    return result


def discover(frames):
    """Use the same earlier data and family-diversity quota for both coins."""
    selection = {}
    grid = list(signals.grid())
    for symbol, frame in frames.items():
        values = {(h, d): signals.features(frame, h, d) for h, d in {(r.hours, r.direction) for r in grid}}
        ranked = []
        for rule in grid:
            path = replay(frame, values[rule.hours, rule.direction], rule, TRAIN_START, TRAIN_END)
            score = metrics(path)
            yearly = path.equity.resample("365D", origin="start").first().to_list()
            regime = np.diff(np.log(yearly))
            daily_returns = path.equity.resample("D").last().pct_change().fillna(0).to_numpy()
            # Reward consistent growth and penalize steep drawdowns and redundant daily exposures.
            growth = np.log1p(score["totalReturn"]) / ((TRAIN_END - TRAIN_START).days / 365)
            rank = growth + 0.5 * np.median(regime) + 0.5 * score["maxDrawdown"]
            ranked.append((rank, rule, daily_returns, score))
        ranked.sort(key=lambda item: item[0], reverse=True)
        chosen = []
        for direction in (1, -1):
            side = []
            same_direction = [row for row in ranked if row[1].direction == direction and row[3]["fills"] >= 8]
            while len(side) < 5:
                def diversified(row):
                    corr = [np.corrcoef(row[2], other[2])[0, 1] for other in side if row[2].std() and other[2].std()]
                    family_penalty = 0.025 * sum(other[1].family == row[1].family for other in side)
                    return row[0] - 0.15 * max([0, *corr]) - family_penalty
                used = {row[1] for row in side}
                side.append(max((row for row in same_direction if row[1] not in used), key=diversified))
            chosen.extend(side)
        selection[symbol] = [(asdict(rule), score) for _, rule, _, score in chosen]
    return selection


def study(frames, end):
    from report_provenance import frame_version, provenance
    PAPER.mkdir(parents=True, exist_ok=True)
    shared_start = end - WINDOWS["1y"]
    results = []
    baselines = {}
    price_coverage = {}
    values = {symbol: {(h, d): signals.features(frames[symbol], h, d)
                       for h, d in {(r.hours, r.direction) for coin, r in signals.ACCOUNTS.values() if coin == symbol}}
              for symbol in frames}
    for symbol, frame in frames.items():
        sample = frame.loc[(frame.index >= shared_start) & (frame.index < end)]
        price_coverage[symbol] = {"observed": int(sample.close.count()), "expected": len(sample)}
        qty = INITIAL * MAX_INVESTED / (frame.at[shared_start, "open"] * (1 + SLIP) * (1 + FEE))
        equity = INITIAL * (1 - MAX_INVESTED) + qty * sample.close.ffill()
        hold = pd.concat([pd.Series([INITIAL], index=[shared_start]), equity.set_axis(equity.index + pd.Timedelta(hours=1))])
        baselines[symbol] = {key: float(hold.iloc[-1] / hold.loc[end - offset] - 1)
                             for key, offset in WINDOWS.items()}
    for account, (symbol, rule) in signals.ACCOUNTS.items():
        frame, inputs = frames[symbol], values[symbol][rule.hours, rule.direction]
        # When a study is run farther into the future, keep the frozen selection cutoff.
        start = max(shared_start, TRAIN_END)
        path = PAPER / f"crypto_candidate_{account}.csv"
        temp = path.with_suffix(".tmp")
        with temp.open("w", newline="", encoding="utf-8") as handle:
            audit = csv.writer(handle)
            audit.writerow(["time_utc", "equity", "cash", "quantity", "close", "signal",
                            "fill_side", "fill_price", "fill_quantity", "fill_fee", "slippage_cost", "short_carry", "open", "volume"])
            audit.writerow([start.isoformat(), INITIAL, INITIAL, 0])
            test = replay(frame, inputs, rule, start, end, audit)
        temp.replace(path)
        train = replay(frame, inputs, rule, TRAIN_START, TRAIN_END)
        windows = {name: metrics(test.loc[end - offset:]) if end - offset >= start else None
                   for name, offset in WINDOWS.items()}
        results.append({"id": account, "symbol": symbol, "strategy": rule.name, "rule": rule.description,
                        "retrospective": account in signals.RETROSPECTIVE,
                        "parameters": asdict(rule), "discovery": metrics(train), "evaluation": metrics(test), "windows": windows})
    ranks = {key: [r["id"] for r in sorted(results, key=lambda r: (r["windows"][key] or {}).get("totalReturn", -np.inf), reverse=True)]
             for key in WINDOWS}
    return {"asOf": end.isoformat(), "trainingEnd": TRAIN_END.isoformat(), "trainStart": TRAIN_START.isoformat(),
            "provenance": provenance(("crypto_candidate_study.py", "crypto_signals.py", "crypto_intraday.py", "paper_cash.py"),
                                     frame_version(frames), "Hash of indexed candidate research candles"),
            "retrospectiveSelectionEnd": RETROSPECTIVE_END.isoformat(),
            "candidateCount": len(list(signals.grid())) * len(frames), "initialEquity": INITIAL, "coverage": price_coverage,
            "fees": {"perSide": FEE, "slippage": SLIP, "annualShortCarry": signals.SHORT_CARRY}, "allocation": MAX_INVESTED,
            "baselines": baselines, "rankings": ranks, "accounts": results}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--refresh", action="store_true", help="Update recent Coinbase hourly history.")
    parser.add_argument("--discover", action="store_true", help="Print rules selected using only the earlier sample.")
    args = parser.parse_args()
    latest = pd.Timestamp(datetime.now(timezone.utc)).floor("h")
    frames = {symbol: load_history(symbol, latest, args.refresh) for symbol in signals.SYMBOLS}
    if args.discover:
        print(json.dumps(discover(frames), indent=2))
        return
    end = min(frame.close.last_valid_index() for frame in frames.values()) + pd.Timedelta(hours=1)
    if end <= TRAIN_END:
        parser.error("There are no completed hourly candles in the evaluation period.")
    report = study(frames, end)
    write_json(PAPER / "crypto_candidate_study.json", report)
    print(json.dumps({key: report[key] for key in ("asOf", "coverage", "candidateCount", "baselines")}))
    for key in WINDOWS:
        rows = {row["id"]: row for row in report["accounts"]}
        winners = [rows[i] for i in report["rankings"][key] if rows[i]["windows"][key]]
        print(key, [(r["id"], r["symbol"], r["strategy"], round(r["windows"][key]["totalReturn"] * 100, 2))
                    for r in winners[:5]], "positive", sum(r["windows"][key]["totalReturn"] > 0 for r in winners))


if __name__ == "__main__":
    main()
