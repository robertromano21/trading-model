"""Continuous BTC and ETH paper accounts using completed Coinbase candles."""

import json
import sqlite3
import time
from contextlib import closing
from datetime import datetime, timedelta, timezone
from math import isfinite
from urllib.parse import urlencode

import pandas as pd

from crypto_data import COINBASE, COINS, CRYPTO_DIR, _get_json, write_json
from crypto_chart import hourly_raw
from crypto_research import FEE, SLIP
import crypto_signals as hourly
from schwab_data import SchwabMarketData
from paper_cash import MAX_INVESTED, profit_size

STRATEGIES = {
    "trend": ("Moving-average momentum", 224),
    "breakout": ("Price breakout", 226),
    "matched": ("Momentum during dollar coverage", 228),
    "dollar": ("Momentum with a flat or falling dollar", 230),
}
ACCOUNTS = {first + i: (symbol, strategy) for strategy, (_, first) in STRATEGIES.items()
            for i, symbol in enumerate(("BTC", "ETH"))}
INTERVAL = 15 * 60
HISTORY = 192
FAST, SLOW = 8, 24
INITIAL, ALLOCATION, ENTRY_SPREAD = 10_000.0, 0.25, 0.005
PAPER_DIR = CRYPTO_DIR / "paper"


def iso(stamp):
    return datetime.fromtimestamp(stamp, timezone.utc).isoformat()


def candle_range(symbol, first, latest):
    query = urlencode({"granularity": INTERVAL, "start": iso(first), "end": iso(latest + INTERVAL)})
    url = COINBASE.format(product=COINS[symbol]["product"])
    bars = {}
    for stamp, _, _, opening, close, _ in _get_json(f"{url}?{query}", timeout=6):
        if first <= stamp <= latest and stamp % INTERVAL == 0 and all(isfinite(p) and p > 0 for p in (opening, close)):
            bars[stamp] = (opening, close)
    return bars


def candles(symbol, latest):
    return candle_range(symbol, latest - (HISTORY - 1) * INTERVAL, latest)


def dollar_range(client, start, end):
    payload = client.price_history("UUP", start, end, frequency=1, extended=True)
    return {int(r["datetime"]) // 1000: r["close"] for r in payload.get("candles", [])
            if isfinite(r["close"]) and r["close"] > 0 and r["datetime"] // 1000 + 60 <= end.timestamp()}


def dollar_candles(latest):
    end = datetime.fromtimestamp(latest + INTERVAL, timezone.utc)
    start = end - timedelta(seconds=HISTORY * INTERVAL, minutes=20)
    return dollar_range(SchwabMarketData(), start, end)


def dollar_change(bars, close_time):
    for delay in range(3):
        last = close_time - (delay + 1) * 60
        prior = last - 15 * 60
        if last in bars and prior in bars:
            return bars[last] / bars[prior] - 1
    return None


def new_account():
    return dict(cash=INITIAL, equity=INITIAL, qty=0.0, last=None, pending=None, price=None, decision=None,
                basis=0.0, profitCash=0.0, taken=False)


def execute_open(state, stamp, opening, rule=None, record=True):
    side = state["pending"]
    trim = 0.0
    direction = rule.direction if rule else 1
    costs = (1 + SLIP) * (1 + FEE)
    signal_reason = state.get("pendingReason", "Strategy signal")
    if not side and not state.get("taken"):
        basis = state.get("basis", 0.0)
        if direction < 0:
            held_years = (stamp - state.get("entered", stamp)) / (365 * 24 * hourly.HOUR)
            net = basis - opening * costs - basis * hourly.SHORT_CARRY * held_years
            if basis > 0 and net >= basis * rule.target:
                trim = state["qty"] * 0.5
        else:
            target = {"trigger": rule.target} if rule else {}
            trim = profit_size(state["qty"], opening * (1 - SLIP) * (1 - FEE), basis, **target)
        if trim:
            side = "SELL"
    if not side:
        return None
    opening_trade = side == "BUY"
    cash_direction = direction if opening_trade else -direction
    price = opening * (1 + cash_direction * SLIP)
    if opening_trade:
        allocation = MAX_INVESTED if rule else ALLOCATION
        budget = max(0.0, state["cash"] - state.get("profitCash", 0.0)) * allocation
        qty = budget / (price * (1 + FEE))
        fee = qty * price * FEE
        state["cash"] -= direction * qty * price + fee
        state.update(qty=qty, basis=price * (1 + direction * FEE), taken=False, entered=stamp,
                     financedThrough=stamp, peak=opening)
    else:
        qty = trim or state["qty"]
        fee = qty * price * FEE
        state["cash"] += direction * qty * price - fee
        if state.get("basis", 0) > 0:
            gain = direction * qty * (price - state["basis"]) - fee
            if direction < 0:
                gain -= qty * state["basis"] * hourly.SHORT_CARRY * (stamp - state["entered"]) / (365 * 24 * hourly.HOUR)
            state["profitCash"] = state.get("profitCash", 0.0) + 0.5 * max(0.0, gain)
        state["qty"] -= qty
        state["taken"] = bool(trim)
    if qty <= 0:
        return None
    if not record:
        return True
    if direction < 0:
        side = "SHORT" if opening_trade else "COVER"
    return {"side": side, "at": iso(stamp), "price": price, "qty": qty, "fee": fee,
            "reason": "Profit target" if trim else signal_reason}


def advance(state, bars, latest, strategy="trend", dollar_bars=None, replay=False):
    """Replay completed, contiguous bars; a close signal can fill only on the following open."""
    if latest not in bars:
        return [], "Waiting for the latest completed Coinbase candle."
    last = state["last"]
    if last is not None and latest <= last:
        return [], None

    first = latest if last is None else last + INTERVAL
    start = latest
    while start - INTERVAL in bars:
        start -= INTERVAL
    if replay:
        first = start + (SLOW - 1) * INTERVAL
    if first > latest:
        return [], "Waiting for contiguous candles to calculate both averages."
    gap = last is not None and first - (SLOW - 1) * INTERVAL < start
    if gap:
        # Resume at the newest close. An order from before the gap has no observable next open.
        first = latest
    if first - (SLOW - 1) * INTERVAL < start:
        return [], "Waiting for contiguous candles to calculate both averages."
    if gap:
        state["pending"] = None

    decisions = []
    for stamp in range(first, latest + 1, INTERVAL):
        opening, close = bars[stamp]
        fill = execute_open(state, stamp, opening)

        closes = [bars[t][1] for t in range(stamp - (SLOW - 1) * INTERVAL, stamp + 1, INTERVAL)]
        spread = (sum(closes[-FAST:]) / FAST) / (sum(closes) / SLOW) - 1
        move = dollar_change(dollar_bars or {}, stamp + INTERVAL)
        if strategy == "breakout":
            exit_signal = close <= sum(closes[-FAST:]) / FAST
            entry_signal = close > max(closes[-13:-1])
            exit_reason = "The close reached or fell below its 8-bar average."
            entry_reason = "The close exceeded the previous 12 closes."
            hold_reason = "The price breakout strategy found no exit or new entry."
        else:
            exit_signal, entry_signal = spread <= 0, spread >= ENTRY_SPREAD
            exit_reason = "The 8-bar average fell to or below the 24-bar average."
            entry_reason = "The 8-bar average is at least 0.5% above the 24-bar average."
            hold_reason = ("The 8-bar average still leads the 24-bar average." if state["qty"] else
                           "The 8-bar average is below the entry threshold.")
        if state["qty"] and exit_signal:
            signal = "SELL"
            reason = exit_reason
        elif not state["qty"] and entry_signal:
            if strategy in ("matched", "dollar") and move is None:
                signal, reason = "HOLD", "The entry signal needs recent one-minute UUP prices."
            elif strategy == "dollar" and move > 0:
                signal, reason = "HOLD", "UUP rose over the last 15 minutes, so the dollar filter blocked the entry."
            else:
                signal, reason = "BUY", entry_reason
        else:
            signal, reason = "HOLD", hold_reason
        if gap:
            reason = f"Resumed from the newest candle after a data gap. {reason}"
        state.update(last=stamp, pending=signal if signal != "HOLD" else None,
                     equity=state["cash"] + state["qty"] * close, price=close)
        decision = {"at": iso(stamp + INTERVAL), "signal": signal, "reason": reason, "spread": spread,
                    "dollarReturn": move, "equity": state["equity"], "fill": fill}
        state["decision"] = decision
        decisions.append((stamp, decision))
    return decisions, None


def hourly_candles(symbol, latest):
    frame, warning = hourly_raw(symbol, refresh=True)
    if warning:
        raise RuntimeError(warning)
    return {row.ts: (row.open, row.close, row.volume) for row in frame.itertuples(index=False)
            if row.ts <= latest and row.ts % hourly.HOUR == 0 and all(isfinite(p) and p > 0 for p in (row.open, row.close))}


def prepare_hourly(bars):
    frame = pd.DataFrame.from_dict(bars, orient="index", columns=["open", "close", "volume"])
    if frame.empty:
        return frame
    return frame.reindex(range(min(bars), max(bars) + 1, hourly.HOUR))


def short_carry(state, stamp, rule):
    if rule.direction > 0 or not state["qty"] or stamp <= state["financedThrough"]:
        return 0.0
    elapsed = (stamp - state["financedThrough"]) / (365 * 24 * hourly.HOUR)
    cost = state["qty"] * state["basis"] * hourly.SHORT_CARRY * elapsed
    state["cash"] -= cost
    state["financedThrough"] = stamp
    state["carryPaid"] = state.get("carryPaid", 0.0) + cost
    return cost


def advance_hourly(state, frame, latest, rule, values):
    if latest not in frame.index or not isfinite(frame.at[latest, "close"]):
        return [], "Waiting for the latest completed Coinbase hourly candle."
    last = state["last"]
    if last is not None and last >= latest:
        return [], None
    entry, exit_signal = hourly.signals(rule, values)
    decisions = []
    first = latest if last is None else last + hourly.HOUR
    for i in range(frame.index.searchsorted(first), len(frame)):
        stamp = int(frame.index[i])
        if stamp > latest:
            break
        # A pending signal cannot execute against an open we did not observe.
        if state["last"] is not None and stamp != state["last"] + hourly.HOUR:
            state["pending"] = None
        if not values.valid.iat[i]:
            state["pending"] = None
            continue
        opening, close = frame.open.iat[i], frame.close.iat[i]
        financing = short_carry(state, stamp, rule)
        fill = execute_open(state, stamp, opening, rule)
        financing += short_carry(state, stamp + hourly.HOUR, rule)
        side, reason = hourly.close_signal(state, rule, stamp, close, entry[i], exit_signal[i])
        state.update(last=stamp, pending=side, pendingReason=reason, equity=state["cash"] + rule.direction * state["qty"] * close, price=close)
        action = side if rule.direction > 0 else {"BUY": "SHORT", "SELL": "COVER"}.get(side)
        decision = {"at": iso(stamp + hourly.HOUR), "signal": action or "HOLD", "reason": reason,
                    "equity": state["equity"], "financing": financing, "fill": fill}
        state["decision"] = decision
        decisions.append((stamp, decision))
    return decisions, None if state["last"] == latest else "Waiting for contiguous hourly prices to calculate the signal."


def leaderboard(events):
    aligned = set.intersection(*(set(events[i]) for i in ACCOUNTS))
    stamps = sorted(aligned)
    if not stamps:
        return {"bars": 0, "rows": [], "dollarBars": 0, "dollarDelta": None}
    first = stamps[0]
    rows = []
    for strategy, (label, account) in STRATEGIES.items():
        pair = (events[account], events[account + 1])
        peak, drawdown, fills = 1.0, 0.0, 0
        for stamp in stamps:
            value = sum(book[stamp]["equity"] / book[first]["equity"] for book in pair) / 2
            peak = max(peak, value)
            drawdown = min(drawdown, value / peak - 1)
            if stamp > first:
                fills += sum(book[stamp]["fill"] is not None for book in pair)
        rows.append({"strategy": strategy, "label": label, "return": value - 1, "maxDrawdown": drawdown, "fills": fills})
    returns = {row["strategy"]: row["return"] for row in rows}
    dollar_bars = sum(events[228][t].get("dollarReturn") is not None for t in stamps)
    return {"bars": len(stamps), "start": iso(first + INTERVAL), "end": iso(stamps[-1] + INTERVAL),
            "dollarBars": dollar_bars, "dollarDelta": returns["dollar"] - returns["matched"] if dollar_bars else None,
            "rows": sorted(rows, key=lambda row: -row["return"])}


def run(directory=PAPER_DIR, now=None, load=candles, load_dollar=dollar_candles, load_hourly=hourly_candles):
    from report_provenance import frame_version, provenance
    now = time.time() if now is None else now
    latest = int((now - 60) // INTERVAL) * INTERVAL - INTERVAL
    feeds = {}
    for symbol in ("BTC", "ETH"):
        try:
            feeds[symbol] = (load(symbol, latest), None)
        except (RuntimeError, OSError, ValueError, TypeError) as error:
            feeds[symbol] = ({}, str(error))
    dollar_error = None
    try:
        dollar_bars = load_dollar(latest)
    except (RuntimeError, OSError, ValueError, TypeError) as error:
        dollar_bars, dollar_error = {}, str(error).split(" To fix:")[0]

    replay = {}
    for account, (symbol, strategy) in ACCOUNTS.items():
        decisions, _ = advance(new_account(), feeds[symbol][0], latest, strategy, dollar_bars, replay=True)
        replay[account] = dict(decisions)

    directory.mkdir(parents=True, exist_ok=True)
    hour = int((now - 60) // hourly.HOUR) * hourly.HOUR - hourly.HOUR
    candidates = hourly.ACCOUNTS
    hourly_frames, hourly_values, hourly_errors = {}, {}, {}
    database = directory / "crypto_intraday.sqlite3"
    if candidates:
        saved_hours = {}
        if database.is_file():
            with closing(sqlite3.connect(database, timeout=30)) as db:
                if db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='accounts'").fetchone():
                    saved_hours = {i: json.loads(row)["last"] for i, row in db.execute("SELECT id, state FROM accounts") if i in candidates}
        for symbol in sorted({symbol for symbol, _ in candidates.values()}):
            rules = [(i, rule) for i, (coin, rule) in candidates.items() if coin == symbol]
            if all((saved_hours.get(i) or 0) >= hour for i, _ in rules):
                continue
            try:
                hourly_frames[symbol] = prepare_hourly(load_hourly(symbol, hour))
                if not hourly_frames[symbol].empty:
                    hourly_values[symbol] = {(hours, direction): hourly.features(hourly_frames[symbol], hours, direction)
                                             for hours, direction in {(rule.hours, rule.direction) for _, rule in rules}}
            except (RuntimeError, OSError, ValueError, TypeError) as error:
                hourly_errors[symbol] = str(error)
    inputs = {f"15m:{symbol}": pd.DataFrame.from_dict(bars, orient="index").sort_index() for symbol, (bars, _) in feeds.items()}
    inputs.update({f"1h:{symbol}": frame for symbol, frame in hourly_frames.items()})
    inputs["UUP"] = pd.Series(dollar_bars, dtype=float).sort_index()
    publication = provenance(("crypto_intraday.py", "crypto_signals.py", "paper_cash.py", "forward_observation.py"), frame_version(inputs),
                             "Hash of this update's loaded candles. Earlier inputs remain in prior decisions.")
    accounts, n_new, n_fills = [], 0, 0
    with closing(sqlite3.connect(database, timeout=30)) as db, db:
        db.execute("BEGIN IMMEDIATE")
        db.execute("CREATE TABLE IF NOT EXISTS accounts (id INTEGER PRIMARY KEY, state TEXT NOT NULL)")
        db.execute("""CREATE TABLE IF NOT EXISTS decisions (
            account INTEGER, candle INTEGER, payload TEXT NOT NULL, PRIMARY KEY (account, candle))""")
        db.execute("""CREATE INDEX IF NOT EXISTS crypto_fills ON decisions (candle DESC, account)
                      WHERE json_extract(payload, '$.fill') IS NOT NULL""")
        db.execute("""CREATE TABLE IF NOT EXISTS equity_marks (
            account INTEGER, close_time INTEGER, equity REAL NOT NULL, PRIMARY KEY (account, close_time))""")
        transferred = set()
        if db.execute("SELECT 1 FROM sqlite_master WHERE name='rotation_handoffs'").fetchone():
            transferred = {row[0] for row in db.execute("SELECT id FROM rotation_handoffs")}
        for account, (symbol, strategy) in (ACCOUNTS | candidates).items():
            row = db.execute("SELECT state FROM accounts WHERE id = ?", (account,)).fetchone()
            state = json.loads(row[0]) if row else new_account()
            details = {}
            if account in candidates:
                label = strategy.name
                details = {"intervalMinutes": 60, "candidate": True, "rule": strategy.description,
                           "positionSide": "short" if strategy.direction < 0 else "long",
                           "parameters": {"family": strategy.family, "lookbackHours": strategy.hours,
                                          "threshold": strategy.threshold, "trailingStop": strategy.stop,
                                          "profitTarget": strategy.target, "initialAllocation": MAX_INVESTED,
                                          "annualShortCarry": hourly.SHORT_CARRY if strategy.direction < 0 else None}}
                frame = hourly_frames.get(symbol)
                decisions, message = ([], hourly_errors.get(symbol))
                if account not in transferred and frame is not None and not frame.empty and symbol not in hourly_errors:
                    decisions, message = advance_hourly(state, frame, hour, strategy, hourly_values[symbol][strategy.hours, strategy.direction])
                elif symbol in hourly_frames and not message:
                    message = "Waiting for completed Coinbase hourly candles."
            else:
                label = STRATEGIES[strategy][0]
                bars, error = feeds[symbol]
                decisions, message = advance(state, bars, latest, strategy, dollar_bars) if not error and account not in transferred else ([], error)
            if account in transferred:
                message = "24/7 spot rotation"
            if decisions:
                for _, decision in decisions:
                    decision["implementationSha256"] = publication["implementationSha256"]
                    decision["dataVersion"] = publication["dataVersion"]
                db.executemany("INSERT INTO decisions VALUES (?, ?, ?)",
                               [(account, stamp, json.dumps(decision)) for stamp, decision in decisions])
                db.execute("INSERT OR REPLACE INTO accounts VALUES (?, ?)", (account, json.dumps(state)))
            n_new += len(decisions)
            n_fills += sum(d["fill"] is not None for _, d in decisions)
            if account in candidates and account not in transferred and state["last"] is not None:
                quarter_bar = feeds[symbol][0].get(latest)
                close_time = latest + INTERVAL
                if quarter_bar and close_time % hourly.HOUR and close_time > state["last"] + hourly.HOUR:
                    mark_price = quarter_bar[1]
                    mark_equity = state["cash"] + strategy.direction * state["qty"] * mark_price
                    details.update(markAt=iso(close_time), markPrice=mark_price, equity=mark_equity)
                    db.execute("INSERT OR IGNORE INTO equity_marks VALUES (?, ?, ?)", (account, close_time, mark_equity))
            accounts.append({"id": account, "symbol": symbol, "strategy": label, **state, **details, "message": message,
                             "totalReturn": details.get("equity", state["equity"]) / INITIAL - 1})
        recent = db.execute("""SELECT account, payload FROM decisions
                               WHERE json_extract(payload, '$.fill') IS NOT NULL
                               ORDER BY candle DESC, account LIMIT 20""").fetchall()
        history = {account: {} for account in ACCOUNTS}
        for account, candle, payload in db.execute("SELECT account, candle, payload FROM decisions WHERE candle >= ? AND account BETWEEN 224 AND 231",
                                                   (latest - 30 * 86400,)):
            decision = json.loads(payload)
            if "equity" in decision:
                history[account][candle] = decision
        status = {"status": "waiting" if all(a["message"] for a in accounts) else
                  "partial" if any(a["message"] for a in accounts) else "tracking",
                  "updatedAt": iso(now), "intervalMinutes": INTERVAL // 60, "initialEquity": INITIAL,
                  "fees": {"perSide": FEE, "slippage": SLIP, "annualShortCarry": hourly.SHORT_CARRY}, "accounts": accounts,
                  "provenance": publication,
                  "recentFills": [{"account": i, "symbol": (ACCOUNTS | candidates)[i][0], **json.loads(payload)["fill"]}
                                  for i, payload in recent if i in ACCOUNTS or i in candidates],
                  "dollar": {"symbol": "UUP", "lastBar": iso(max(dollar_bars) + 60) if dollar_bars else None,
                             "change": dollar_change(dollar_bars, latest + INTERVAL), "error": dollar_error},
                  "leaderboard": leaderboard(history), "replayLeaderboard": leaderboard(replay)}
        study = directory / "crypto_candidate_study.json"
        if study.is_file() and candidates:
            status["candidateStudy"] = json.loads(study.read_text(encoding="utf-8"))
    # Serialize the status export as well so a late concurrent runner cannot publish an older ledger.
    with closing(sqlite3.connect(directory / "crypto_intraday.sqlite3", timeout=30)) as db, db:
        db.execute("BEGIN IMMEDIATE")
        for account in accounts:
            saved = db.execute("SELECT state FROM accounts WHERE id = ?", (account["id"],)).fetchone()
            if saved and (account["last"] is None or json.loads(saved[0])["last"] > account["last"]):
                return {**status, "message": "A concurrent run advanced the intraday ledger."}
        path = directory / "crypto_intraday_status.json"
        if path.exists() and json.loads(path.read_text(encoding="utf8"))["updatedAt"] > status["updatedAt"]:
            return {**status, "message": "A newer intraday status was already published."}
        write_json(directory / "crypto_intraday_replay.json", {
            "updatedAt": status["updatedAt"],
            "accounts": {i: [{k: d[k] for k in ("at", "equity", "signal", "dollarReturn")} for d in events.values()]
                         for i, events in replay.items()},
        })
        write_json(path, status)
    # A retry can recover a journaled close. The provenance was stamped when the decision was booked.
    observation = directory.parent.parent / "forward-observation"
    if observation.is_dir():
        from forward_observation import record_marks
        samples = {}
        with closing(sqlite3.connect(database, timeout=30)) as db:
            for a in accounts:
                if a["id"] in transferred:
                    continue
                row = db.execute("""SELECT payload FROM decisions WHERE account=? AND candle BETWEEN ? AND ?
                                 AND (candle % 86400) IN (85500, 82800)
                                 AND unixepoch(json_extract(payload, '$.at')) % 86400 = 0
                                 ORDER BY candle DESC LIMIT 1""", (a["id"], latest - 86400, latest)).fetchone()
                if not row:
                    continue
                decision = json.loads(row[0])
                if decision.get("implementationSha256") != publication["implementationSha256"]:
                    continue
                day = iso(int(datetime.fromisoformat(decision["at"]).timestamp()) - 1)[:10]
                config = {"coin": a["symbol"], "strategy": a["strategy"], "barMinutes": a.get("intervalMinutes", INTERVAL // 60),
                          "costs": {"fee": FEE, "slippage": SLIP}, "parameters": a.get("parameters", {})}
                samples[a["id"]] = (config, day, decision["equity"], decision.get("dataVersion"))
        record_marks(observation, "intraday", publication, samples)
    return {**status, "message": f"Crypto intraday: {n_new} new decision(s), {n_fills} paper fill(s)."}


if __name__ == "__main__":
    print(json.dumps(run()))
