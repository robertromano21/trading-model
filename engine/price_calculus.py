"""Compare acceleration and integrated trend filters with an unfiltered momentum rule."""

import json

import numpy as np
import pandas as pd

from crypto_data import SPOT_DIR, read_csv
from crypto_research import FEE, SLIP
from fetch_and_model import DATA_DIR, write_atomically
from market_data import load_panel
from metrics import performance


SYMBOLS = ["SPY", "QQQ", "IWM", "GLD", "USO", "DBC"]
CHRONOLOGICAL_SPLIT = "2023-01-01"
ETF_COST_PER_SIDE = 0.0005


def simulate(frame, cost):
    prices = frame.dropna(subset=["open", "close"])
    prices = prices[(prices.open > 0) & (prices.close > 0)]
    log_price = np.log(prices.close)
    momentum = log_price.diff(50)
    speed = log_price.diff(20)
    acceleration = speed - speed.shift(20)
    normalized_gap = prices.close / prices.close.rolling(50).mean() - 1
    # The time-average is the area under the gap curve divided by its 20-session window.
    area = (normalized_gap.rolling(21).sum() - (normalized_gap + normalized_gap.shift(20)) / 2) / 20
    targets = pd.DataFrame({
        "Momentum": momentum.gt(0),
        "Momentum + acceleration": momentum.gt(0) & acceleration.gt(0),
        "Momentum + integrated trend": momentum.gt(0) & area.gt(0),
        "Momentum + both filters": momentum.gt(0) & acceleration.gt(0) & area.gt(0),
    }).where(area.notna(), np.nan).astype(float)
    held = targets.shift(1).dropna()
    trade = held.diff().fillna(held).abs()
    # Positions are selected using the previous close, with exposure starting at the next open.
    daily = prices.open.shift(-1) / prices.open - 1
    net = held.mul(daily, axis=0) - trade * cost
    return net.dropna(how="all"), trade


def main():
    panel = load_panel(start="2014-01-01", tickers=SYMBOLS)
    assets = {symbol: (pd.DataFrame({"open": panel.open[symbol], "close": panel.close[symbol]}), ETF_COST_PER_SIDE)
              for symbol in SYMBOLS if symbol in panel.close}
    btc = read_csv(SPOT_DIR / "BTC.csv")
    if btc is not None:
        assets["BTC"] = (btc, FEE + SLIP)
    result = []
    for symbol, (prices, cost) in assets.items():
        returns, turnover = simulate(prices, cost)
        for period, subset in (("Earlier", returns.loc[returns.index < CHRONOLOGICAL_SPLIT]),
                               ("Later", returns.loc[CHRONOLOGICAL_SPLIT:])):
            for rule in subset:
                stats = performance(subset[rule], turnover=turnover[rule])
                result.append({"symbol": symbol, "sample": period, "rule": rule, "costPerSide": cost,
                               **{k: stats.get(k) for k in ["start", "end", "sessions", "totalReturn",
                                                          "cagr", "sharpe", "maxDrawdown", "turnoverPerYear"]}})
    report = {"split": CHRONOLOGICAL_SPLIT, "results": result}
    path = DATA_DIR / "Research" / "price_calculus.csv"
    write_atomically(path, pd.DataFrame(result).to_csv(index=False).encode())
    print(json.dumps(report, allow_nan=False))


if __name__ == "__main__":
    main()
