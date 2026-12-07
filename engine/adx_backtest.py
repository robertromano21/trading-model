"""Backtest the ADX Summary screen with independent, fixed-size positions."""

from datetime import date

import numpy as np

from adx_history import STATIC_FIELDS, indicator_history, matches_symbol, matching_bars
from papertrade import exit_limit_reason, holding_calendar

POSITION_AMOUNT = 10


def run_adx_period(connection, config, period_days, rules):
    first, last = period_days[0], period_days[-1]
    hold = config["params"]["holdSessions"]
    calendar = holding_calendar(date.fromisoformat(first), date.fromisoformat(last), hold)
    hold_ends = dict(zip(calendar, calendar[hold:]))
    next_sessions = dict(zip(calendar, calendar[1:]))
    static = [rule for rule in rules if rule[0] in STATIC_FIELDS]
    dynamic = [rule for rule in rules if rule[0] not in STATIC_FIELDS]
    fields = {field for field, _, _ in dynamic}
    pnl_changes = np.zeros(len(period_days))
    invested_changes = np.zeros(len(period_days))
    closed, open_positions = [], []
    symbol_count = 0
    limits = config["exitLimits"]
    check_limits = any(limits.values())

    for ticker in config["tickers"]:
        rows = connection.execute(
            "SELECT date, open, high, low, close FROM daily_prices WHERE ticker = ? AND date <= ? ORDER BY date",
            (ticker, last),
        ).fetchall()
        if not rows:
            continue
        days = np.array([row[0] for row in rows])
        quotes = np.array([tuple(row)[2:] for row in rows], dtype=float)
        usable = (days >= first) & np.isin(days, calendar) & (quotes[:, 2] > 0)
        if not usable.any():
            continue
        symbol_count += 1
        if not matches_symbol(ticker, True, static):
            continue
        trade_days = days[usable]
        closes = quotes[usable, 2]
        opens = {row[0]: row[1] for row in rows if row[0] >= first and row[1] > 0}
        curve_indices = np.searchsorted(period_days, trade_days)
        indicators = indicator_history(days, quotes, fields)
        signals = matching_bars(indicators, dynamic)[usable] & np.isin(trade_days, period_days)
        next_entry = 0
        for entry in np.flatnonzero(signals):
            if entry < next_entry:
                continue
            entry_day = str(trade_days[entry])
            hold_end = hold_ends[entry_day]
            scheduled = next_sessions[hold_end]
            trigger = hold_end if hold_end <= last else None
            reason = "Holding period" if trigger else None
            entry_price = float(closes[entry])
            if check_limits:
                for current in range(entry + 1, int(trade_days.searchsorted(hold_end))):
                    limit_reason = exit_limit_reason(entry_price, float(closes[current]), limits)
                    if limit_reason:
                        trigger, reason = str(trade_days[current]), limit_reason
                        break
            exit_day = next_sessions[trigger] if trigger else None
            fill = opens.get(exit_day)
            exit_index = int(trade_days.searchsorted(exit_day)) if fill is not None else len(closes)
            terminal = exit_index - 1
            mark = float(closes[terminal])
            value = fill if fill is not None else mark
            units = POSITION_AMOUNT / entry_price
            pnl = units * (value - entry_price)
            invested_changes[curve_indices[entry]] += POSITION_AMOUNT
            np.add.at(pnl_changes, curve_indices[entry + 1:terminal + 1], units * np.diff(closes[entry:terminal + 1]))
            if fill is not None:
                pnl_changes[np.searchsorted(period_days, exit_day)] += units * (fill - mark)
            position = {"ticker": ticker, "entryDate": entry_day, "entryPrice": entry_price, "units": units,
                        "scheduledExitDate": scheduled, "exitSignalDate": trigger,
                        "pnl": pnl, "pnlPct": 100 * pnl / POSITION_AMOUNT}
            if fill is None:
                open_positions.append({**position, "priceDate": str(trade_days[terminal]), "markPrice": mark,
                                       "pendingExitDate": exit_day})
                break
            closed.append({**position, "exitDate": exit_day, "exitPrice": fill, "reason": reason})
            next_entry = exit_index

    invested = np.cumsum(invested_changes)
    pnl = np.cumsum(pnl_changes)
    return_pct = np.divide(100 * pnl, invested, out=np.zeros_like(pnl), where=invested > 0)
    returns = [{"date": day, "pnl": float(value), "returnPct": float(change) if stake else None}
               for day, value, change, stake in zip(period_days, pnl, return_pct, invested)]
    spy = list(connection.execute(
        "SELECT close FROM daily_prices WHERE ticker = 'SPY' AND date BETWEEN ? AND ? AND close > 0 ORDER BY date",
        (first, last),
    ))
    warnings = []
    missing = config["membershipCount"] - symbol_count
    if missing:
        warnings.append(f"{missing} of {config['membershipCount']} S&P 500 snapshot symbols have no usable prices in this period.")
    if not spy:
        warnings.append("SPY buy-and-hold prices are unavailable for this period.")
    closed.sort(key=lambda row: (row["exitDate"], row["ticker"]))
    return {
        "firstDate": first, "lastDate": last, "symbolCount": symbol_count, "returnCurve": returns,
        "trades": closed, "openPositions": open_positions, "warnings": warnings,
        "metrics": {
            "totalReturnPct": returns[-1]["returnPct"], "totalPnl": float(pnl[-1]), "totalInvested": float(invested[-1]),
            "meanClosedReturnPct": sum(trade["pnlPct"] for trade in closed) / len(closed) if closed else None,
            "benchmarkReturnPct": (spy[-1][0] / spy[0][0] - 1) * 100 if spy else None,
            "winRatePct": 100 * sum(trade["pnl"] > 0 for trade in closed) / len(closed) if closed else None,
            "totalTrades": len(closed), "openPositions": len(open_positions),
        },
    }
