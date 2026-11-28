"""Forward fills for the replacement currency books using completed Schwab candles."""

import json
import math
import sqlite3
from contextlib import closing

import exchange_calendars
import pandas as pd

from dollar_paper import BOOK, COST, book_distribution, execute
from dollar_rules import RULES, TRADED
from fetch_and_model import DATABASE, write_atomically
from intraday import load_bars
from schwab_data import connect_cache


def book_bars(state, rule, bars, session, distributions):
    """Opening entries follow the prior close target. Then standing paper orders trim gains or stop out."""
    for minute, group in bars.groupby("minute", sort=True):
        if minute <= state.get("intradayMinute", -1):
            continue
        prints = group.set_index("symbol")
        held = state["ticker"]
        opening = state.get("intradaySession") != session
        desired = state["pending"] if opening else held
        needed = {symbol for symbol in (held, desired) if symbol}
        prices = {symbol: float(prints.at[symbol, "open"]) for symbol in needed if symbol in prints.index}
        if len(prices) != len(needed) or any(not math.isfinite(p) or p <= 0 for p in prices.values()):
            continue
        stamp = f"{session} {minute // 60:02d}:{minute % 60:02d} ET"
        if opening and held:
            payment = distributions.get(held, 0)
            state.update(intradayDividendSymbol=held, intradayDividendShares=state["shares"], intradayDividendPaid=payment)
            book_distribution(state, held, stamp, payment * state["shares"])
            state["dividendsPerShare"] = state.get("dividendsPerShare", 0) + payment
        if not opening and held:
            lo, hi = prints.at[held, "low"], prints.at[held, "high"]
            dividends = state.get("dividendsPerShare", 0)
            stop = (state["basis"] * (1 - rule.stop) - dividends) / (1 - COST)
            target = (state["basis"] * (1 + rule.target) - dividends) / (1 - COST)
            # The ordering is ambiguous inside an OHLC candle. Give the protective stop priority.
            if lo <= stop:
                prices[held] = min(prices[held], stop * (1 - 1e-12))
            elif not state["taken"] and hi >= target:
                prices[held] = max(prices[held], target * (1 + 1e-12))
        if opening or held:
            execute(state, desired, prices, stamp, (rule.target, rule.trim), rule.hold,
                    stop=rule.stop, tick=opening, entry_reason="Prior close currency signal")
        held = state["ticker"]
        mark = float(prints.at[held, "close"]) if held else None
        state["equity"] = state["cash"] + (state["shares"] * mark if mark is not None else 0)
        state.update(intradaySession=session, intradayMinute=int(minute), markPrice=mark)
    return state


def distributions_for(session):
    try:
        with closing(sqlite3.connect(DATABASE.resolve().as_uri() + "?mode=ro", uri=True)) as db:
            return dict(db.execute("SELECT ticker, SUM(cash) FROM backtest_dividends WHERE market_date=? AND unsupported=0 GROUP BY ticker", (session,)))
    except sqlite3.Error:
        return {}


def watch(session, minute, book=BOOK):
    db_file = book / "book.sqlite3"
    if not db_file.exists():
        return None
    calendar = exchange_calendars.get_calendar("XNYS")
    if not calendar.is_session(session):
        return None
    previous = calendar.previous_session(session).date().isoformat()
    open_ = calendar.session_open(session).tz_convert("America/New_York")
    close = calendar.session_close(session).tz_convert("America/New_York")
    start, end = open_.hour * 60 + open_.minute, close.hour * 60 + close.minute
    with closing(connect_cache()) as cache:
        candles = load_bars(cache, 5, symbols=TRADED, start=session, end=session)
    complete = candles[(candles.minute >= start) & (candles.minute + 5 <= min(minute, end))]
    distributions = distributions_for(session)
    result = {"session": session, "accounts": []}
    with closing(sqlite3.connect(db_file, timeout=30)) as db, db:
        db.execute("BEGIN IMMEDIATE")
        for rule in RULES:
            row = db.execute("SELECT payload FROM account WHERE id=?", (rule.id,)).fetchone()
            if not row:
                continue
            state = json.loads(row[0])
            if state["last"] != previous or state.get("intradaySession", session) != session:
                continue
            book_bars(state, rule, complete, session, distributions)
            db.execute("UPDATE account SET payload=? WHERE id=?", (json.dumps(state, allow_nan=False), rule.id))
            result["accounts"].append({"id": rule.id, "checkedMinute": state.get("intradayMinute"),
                                       **{k: state[k] for k in ("pending", "ticker", "shares", "basis", "cash", "equity", "fills")},
                                       "markPrice": state.get("markPrice"), "cashEvents": state.get("cashEvents", [])})
        if result["accounts"]:
            write_atomically(book / "currency_watch_status.json", json.dumps(result, allow_nan=False).encode())
    return result if result["accounts"] else None
