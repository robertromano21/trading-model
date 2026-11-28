"""Schwab five-minute paper counterpart to the twenty daily dollar ETF models."""

import json
import sys
from contextlib import closing

import pandas as pd

from dollar_paper import BOOK, INITIAL, PROFILES, SIGNALS, TICKERS, execute, new_account, positions
from fetch_and_model import write_atomically
from intraday import load_bars
from schwab_data import connect_cache

MAX_BARS = 6
FILE = BOOK / "intraday_status.json"
REPLAY = BOOK / "intraday_replay.json"


def replay(frame, source, profile, session, close_minute, *, flatten=False, starting=INITIAL):
    opens = frame.pivot(index="minute", columns="symbol", values="open").reindex(columns=TICKERS)
    closes = frame.pivot(index="minute", columns="symbol", values="close").reindex(columns=TICKERS)
    common = opens.dropna().index.intersection(closes.dropna().index)
    state = new_account(session)
    state.update(cash=starting, equity=starting)
    if common.empty:
        return state
    movement = closes.pct_change(MAX_BARS, fill_method=None)
    env = source.split("-")
    driver = movement[env[0]]
    if len(env) == 2:
        driver = driver - movement[env[1]]
    scores = movement.UUP if source == "UUP" else movement.UUP - 0.25 * driver
    pending = ""
    previous = None
    for minute in common:
        stamp = f"{session} {minute // 60:02d}:{minute % 60:02d} ET"
        if previous is not None and minute != previous + 5:
            pending = ""
        execute(state, pending, opens.loc[minute], stamp, profile, MAX_BARS)
        price = closes.loc[minute]
        state["equity"] = state["cash"] + (state["shares"] * float(price[state["ticker"]]) if state["ticker"] else 0)
        signal = scores.loc[minute]
        pending = positions(pd.Series([signal])).iloc[0] if pd.notna(signal) else ""
        previous = minute
    if flatten and previous == close_minute - 5:
        execute(state, "", closes.loc[previous], f"{session} {close_minute // 60:02d}:{close_minute % 60:02d} ET",
                profile, MAX_BARS, final=True)
        state["equity"] = state["cash"]
        pending = ""
    state.update(pending=pending, lastMinute=int(previous), hasClosingBar=previous == close_minute - 5)
    return state


def run(session, minute, close_minute, *, complete=False, research=False):
    if not (BOOK / "status.json").exists():
        return {"accounts": [], "message": "Waiting for the daily dollar book."}
    with closing(connect_cache()) as db:
        bars = load_bars(db, 5, symbols=TICKERS, start=None if research else session, end=session)
    if bars.empty:
        return {"accounts": [], "message": "Waiting for cached Schwab five-minute bars."}
    bars = bars[bars.minute + 5 <= minute] if not research else bars
    dates = sorted(bars.session_date.unique())[-30:]
    today = bars[bars.session_date == session]
    previous = json.loads(FILE.read_text()) if FILE.exists() else {}
    prior_replay = json.loads(REPLAY.read_text()) if REPLAY.exists() else {}
    daily = (pd.read_csv(BOOK / "backtests.csv", usecols=["id", "date", "return"])
             if research and (BOOK / "backtests.csv").exists() else pd.DataFrame(columns=["id", "date", "return"]))
    prior = {a["id"]: a for a in previous.get("accounts", [])}
    result = {"session": session, "minute": minute, "complete": complete, "accounts": []}
    for label, source in SIGNALS.items():
        for trigger, fraction in PROFILES:
            model_id = 300 + len(result["accounts"])
            old = prior.get(model_id, {})
            starting = old.get("starting", INITIAL) if previous.get("session") == session else old.get("equity", INITIAL)
            profile = (trigger / 4, fraction)
            latest = replay(today, source, profile, session, close_minute, flatten=complete, starting=starting)
            measured = []
            if research:
                for day in dates:
                    frame = bars[bars.session_date == day]
                    if frame.empty:
                        continue
                    from daytrader import session_window, _eastern_now
                    window = session_window(pd.Timestamp(day, tz=_eastern_now().tzinfo))
                    if not window:
                        continue
                    end = window[1].hour * 60 + window[1].minute
                    test = replay(frame[frame.minute < end], source, profile, day, end, flatten=True)
                    if test.get("hasClosingBar"):
                        measured.append((day, test["equity"] / INITIAL - 1, len(test["fills"])))
            entry = {"id": model_id, "strategy": label, "starting": starting, "equity": latest["equity"], "cash": latest["cash"],
                     "profitCash": latest["profitCash"], "ticker": latest["ticker"], "pending": latest["pending"],
                     "fills": latest["fills"], "lastMinute": latest.get("lastMinute"), "profitTrigger": profile[0]}
            if measured:
                test_dates = [d for d, _, _ in measured]
                matched = daily[(daily.id == model_id) & daily.date.isin(test_dates)].set_index("date")["return"]
                paired = [r for d, r, _ in measured if d in matched.index]
                entry["replay"] = {"sessions": len(measured), "meanReturn": sum(r for _, r, _ in measured) / len(measured),
                                   "fills": sum(c for _, _, c in measured), "matchedSessions": len(paired),
                                   "matchedIntradayMean": sum(paired) / len(paired) if paired else None,
                                   "matchedDailyMean": float(matched.mean()) if paired else None}
            elif prior_replay.get(str(model_id)):
                entry["replay"] = prior_replay[str(model_id)]
            result["accounts"].append(entry)
    if not research:
        write_atomically(FILE, json.dumps(result, allow_nan=False).encode())
    else:
        measured = {a["id"]: a["replay"] for a in result["accounts"] if a.get("replay")}
        write_atomically(REPLAY, json.dumps(measured, allow_nan=False).encode())
    return result


if __name__ == "__main__":
    result = run(sys.argv[1], 16 * 60, 16 * 60, complete=True, research=True)
    print(json.dumps({"session": result.get("session"), "accounts": len(result["accounts"]),
                      "replays": [a.get("replay") for a in result["accounts"]]}))
