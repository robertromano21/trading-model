"""Replay the Dashboard Model's signals using independent fixed-dollar positions."""

from bisect import bisect_left
from itertools import groupby

import numpy as np

from adx_backtest import POSITION_AMOUNT
from price_history import BAR_COLUMNS, complete_market_dates, model_history
from strategy_model import STRATEGIES, analyze, model_inputs

MODEL_NAMES = {
    "breakout": "Trend-Following Breakout",
    "pullback": "Mean-Reversion Pullback",
    "crossover": "Dual MA Crossover",
}
SCANNER_STRATEGIES = {f"model_{name}": MODEL_NAMES[name] for name in STRATEGIES}
MODEL_DEFAULTS = {"baseline": "sma", "fastEma": 5, "trailing": "ma", "breakoutStop": "atr", "trendDays": 12}


def load_scanner_history(connection, config):
    # Pullback uses the Model's market-wide volatility percentile, even for a single symbol.
    selected = config["tickers"]
    end = config["endDate"]
    if selected and config["strategy"] != "model_pullback":
        scoped = sorted(set(selected) | {"SPY"})
        placeholders = ", ".join("?" for _ in scoped)
        rows = connection.execute(
            f"SELECT {BAR_COLUMNS} FROM daily_prices WHERE date <= ? AND ticker IN ({placeholders}) ORDER BY date, ticker",
            (end, *scoped),
        )
        sessions = ((day, [dict(row) for row in group]) for day, group in groupby(rows, key=lambda row: row["date"]))
    else:
        sessions = model_history(connection, end)
    return model_inputs(sessions, complete_market_dates(connection))[:3]


def scanner_period(history, config, start, end):
    dates, cutoffs, symbols = history
    days = dates[start:end]
    selected = config["tickers"]
    names = sorted(selected if selected or config["mode"] == "sp500" else symbols)
    rule = config["strategy"].removeprefix("model_")
    pnl_changes, invested_changes = np.zeros(len(days)), np.zeros(len(days))
    closed, open_positions = [], []
    count = 0
    for ticker in names:
        bars = symbols.get(ticker)
        if bars is None or bisect_left(bars.days, end) <= max(199, bisect_left(bars.days, start)):
            continue
        count += 1
        position = None

        def record(strategy, day, close, state):
            nonlocal position
            if strategy != rule:
                return
            side = 1 if state["side"] == "long" else -1
            kind = state["state"]
            price = state["exitPrice"] if kind == "exit" else close
            if kind == "entry":
                position = {"ticker": ticker, "entryDate": dates[day], "entryPrice": price,
                            "units": POSITION_AMOUNT / price, "side": state["side"], "pnl": 0.0}
                invested_changes[day - start] += POSITION_AMOUNT
            pnl = side * position["units"] * (price - position["entryPrice"])
            pnl_changes[day - start] += pnl - position["pnl"]
            position.update(pnl=pnl, pnlPct=100 * pnl / POSITION_AMOUNT)
            if kind == "exit":
                closed.append({**position, "exitDate": dates[day], "exitPrice": price, "reason": state["reason"]})
                position = None
            else:
                position.update(priceDate=dates[day], markPrice=price)

        analyze(ticker, bars, dates, cutoffs, MODEL_DEFAULTS, replay=record, start_day=start, end_day=end)
        if position:
            open_positions.append(position)

    invested = np.cumsum(invested_changes)
    pnl = np.cumsum(pnl_changes)
    returns = [{"date": day, "pnl": float(value), "returnPct": float(100 * value / stake) if stake else None}
               for day, value, stake in zip(days, pnl, invested)]
    spy = symbols.get("SPY")
    first_spy = bisect_left(spy.days, start) if spy else 0
    last_spy = bisect_left(spy.days, end) if spy else 0
    benchmark = 100 * (spy.closes[last_spy - 1] / spy.closes[first_spy] - 1) if last_spy > first_spy else None
    warnings = []
    if count < len(names):
        warnings.append(f"{len(names) - count} symbols lacked enough saved prices to calculate the 200-day average in this period.")
    if benchmark is None:
        warnings.append("SPY buy-and-hold prices are unavailable for this period.")
    closed.sort(key=lambda trade: (trade["exitDate"], trade["ticker"]))
    return {
        "firstDate": days[0], "lastDate": days[-1], "symbolCount": count, "returnCurve": returns,
        "trades": closed, "openPositions": open_positions, "warnings": warnings,
        "metrics": {"totalReturnPct": returns[-1]["returnPct"], "totalPnl": float(pnl[-1]), "totalInvested": float(invested[-1]),
                    "meanClosedReturnPct": sum(trade["pnlPct"] for trade in closed) / len(closed) if closed else None,
                    "benchmarkReturnPct": benchmark,
                    "winRatePct": 100 * sum(trade["pnl"] > 0 for trade in closed) / len(closed) if closed else None,
                    "totalTrades": len(closed), "openPositions": len(open_positions)},
    }
