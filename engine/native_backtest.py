"""Run Trading Model portfolio strategies with the research simulator."""

from bisect import bisect_left
from datetime import date

import pandas as pd

from costs import CostModel
from market_data import MARKET, load_panel
from metrics import performance
from portfolio_sim import simulate
from research import WARMUP, benchmark_weights, make_strategy
from strategies import REGISTRY
from strategies.bonds import BOND_ETFS
from universe import CORE_ETFS

NATIVE_NAMES = {
    "tsmom": "Time-series momentum",
    "meanrev": "Regime mean reversion",
    "combined": "Combined momentum and mean reversion",
    "bonds": "Fixed income",
}
NATIVE_STRATEGIES = {name: NATIVE_NAMES[name] for name in REGISTRY}
COST_MODEL = "Schwab stock costs"


def run_native_period(database, config, start, end):
    family = config["strategy"]
    selected = config["tickers"]
    restricted = bool(selected) or config["mode"] == "sp500"
    tickers = selected if restricted else {"tsmom": CORE_ETFS, "bonds": BOND_ETFS}.get(family)
    warmup = max(date.min.toordinal(), date.fromisoformat(start).toordinal() - 850)
    panel = load_panel(date.fromordinal(warmup), end, tickers=tickers, database=database)
    warnings = list(panel.warnings)
    if not config["includeDividends"]:
        panel.dividends = panel.dividends * 0.0
    if len(panel.dates) < WARMUP + 2:
        raise ValueError(f"Trading Model strategies need {WARMUP} warm-up sessions and at least two sessions to test.")
    first = max(WARMUP, bisect_left(panel.dates, pd.Timestamp(start)))
    if len(panel.dates) - first < 2:
        raise ValueError("Choose a period with at least two saved trading sessions after warm-up.")
    if first == WARMUP and panel.dates[first - 1] >= pd.Timestamp(start):
        warnings.append(f"The first {WARMUP} saved sessions were used to warm up this strategy.")

    priced = panel.close.iloc[first:].notna().any()
    missing = sorted(set(selected) - set(priced[priced].index))
    if missing and config["mode"] != "sp500":
        raise ValueError("No usable prices in the selected period for " + ", ".join(missing[:8]) + ".")
    symbol_count = int(priced.reindex(selected).sum() if restricted else priced.sum())
    if config["mode"] == "sp500" and symbol_count < config["membershipCount"]:
        warnings.append(f"{config['membershipCount'] - symbol_count} S&P 500 snapshot symbols have no usable prices in this period.")

    strategy = make_strategy(family, config["params"])
    weights = strategy.target_weights(panel)
    if restricted:
        weights.loc[:, ~weights.columns.isin(selected)] = 0.0
    if config.get("allocations"):
        allocation = pd.Series(config["allocations"]).reindex(weights.columns).fillna(0.0)
        weights = weights.gt(0).mul(allocation, axis=1)
    initial = config["costs"]["initialCapital"]
    seed = panel.dates[first - 1]
    result = simulate(panel, weights, strategy.stops(panel), start=seed, initial_equity=initial,
                      sleeve_of=getattr(strategy, "sleeve_of", None), whole_shares=True,
                      cost_model=CostModel.for_broker("schwab"), record_cash_events=True)
    equity = result.equity.iloc[1:]
    returns = result.returns.iloc[1:]
    stats = performance(returns, equity)
    benchmark = pd.Series(index=equity.index, dtype=float)
    if MARKET in panel.close and panel.close[MARKET].iloc[first:].notna().any():
        buy_hold = simulate(panel, benchmark_weights(panel, "spy"), start=seed, initial_equity=initial)
        benchmark = buy_hold.equity.iloc[1:]
    else:
        warnings.append("SPY buy-and-hold prices are unavailable for the selected period.")
    curve = [{"date": day.date().isoformat(), "equity": float(value), "benchmark": float(basis) if pd.notna(basis) else None}
             for day, value, basis in zip(equity.index, equity, benchmark)]
    trades = [{"ticker": row["ticker"], "entryDate": row["entry_date"].date().isoformat(), "entryPrice": row["entry_price"],
               "exitDate": row["exit_date"].date().isoformat(), "exitPrice": row["exit_price"],
               "units": row["max_shares"], "pnl": row["pnl"], "pnlPct": 100 * row["return"], "reason": row["exit_reason"]}
              for row in result.trades.to_dict("records")]
    open_positions = marked_positions(result, panel)
    fees = result.costs.mul(result.equity.shift(fill_value=initial)).sum()
    return {
        "firstDate": curve[0]["date"], "lastDate": curve[-1]["date"],
        "symbolCount": symbol_count,
        "equityCurve": curve, "trades": trades, "openPositions": open_positions, "warnings": warnings,
        "metrics": {"initialCapital": initial, "finalEquity": curve[-1]["equity"],
                    "totalReturnPct": 100 * stats["totalReturn"], "cagrPct": 100 * stats["cagr"],
                    "maxDrawdownPct": 100 * stats["maxDrawdown"], "sharpeRatio": stats["sharpe"],
                    "benchmarkReturnPct": 100 * (benchmark.iloc[-1] / initial - 1) if benchmark.notna().any() else None,
                    "winRatePct": 100 * sum(trade["pnl"] > 0 for trade in trades) / len(trades) if trades else None,
                    "totalTrades": len(trades), "openPositions": len(open_positions), "totalFeesPaid": float(fees),
                    "dividendIncome": float(result.decisions.loc[result.decisions.reason.eq("dividend"), "notional"].sum())},
    }


def marked_positions(result, panel):
    positions = []
    last_exits = result.trades.groupby("ticker").exit_date.max()
    for ticker, shares in sorted(result.final_positions.items()):
        events = result.decisions[result.decisions.ticker.eq(ticker)]
        if ticker in last_exits:
            events = events[events.fill_date > last_exits[ticker]]
        fills = events[events.status.eq("filled")]
        buys = fills[fills.action.eq("buy")]
        sells = fills[fills.action.eq("sell")]
        basis = buys.notional.sum()
        prices = panel.close[ticker].dropna()
        mark = float(prices.iloc[-1])
        cash = sells.fill_price.mul(-sells.shares).sum() + events.loc[events.status.eq("booked"), "notional"].sum()
        pnl = shares * mark + cash - buys.fill_price.mul(buys.shares).sum()
        positions.append({"ticker": ticker, "entryDate": buys.fill_date.iloc[0].date().isoformat(),
                          "entryPrice": float(basis / buys.shares.sum()), "units": shares, "markPrice": mark,
                          "priceDate": prices.index[-1].date().isoformat(), "pnl": float(pnl), "pnlPct": float(100 * pnl / basis)})
    return positions
