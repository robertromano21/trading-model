from datetime import date, timedelta
from pathlib import Path
from tempfile import TemporaryDirectory
from types import SimpleNamespace
from unittest import TestCase
from unittest.mock import patch

import numpy as np

from backtester import Series, adjusted_signals, parse_config, run, simulate, universe
from papertrade import holding_calendar
from price_history import open_history, save_session


def day_list(length):
    first = date(2025, 1, 1)
    return [(first + timedelta(days=offset)).isoformat() for offset in range(length)]


def config(dates, **overrides):
    return {"mode": "single", "tickers": ["AAA"], "strategy": "sma_crossover",
            "params": {"fast": 2, "slow": 3}, "startDate": dates[0], "endDate": dates[-1],
            "costs": {"initialCapital": 1000, "commissionPct": 1, "fixedFee": 1, "slippageBps": 100},
            **overrides}


class BacktesterTests(TestCase):
    def test_scanner_replays_the_model_stop_without_carrying_the_position_into_test(self):
        dates = day_list(207)
        stat = SimpleNamespace(st_size=1, st_mtime_ns=1)
        options = config(dates, strategy="model_breakout", tickers=["TEST"], testStartDate=dates[202], params={})
        with TemporaryDirectory() as directory, open_history(Path(directory) / "prices.sqlite3", writable=True) as db:
            for index, day in enumerate(dates):
                close = 130 if index == 200 else 100 + index * 0.2
                save_session(db, day, [{"ticker": "TEST", "open": close, "close": close, "high": close + 0.5,
                                        "low": close - 0.5, "volume": 300 if index == 199 else 100}], stat)
            result = run(db, options)
        trade, = result["training"]["trades"]
        self.assertEqual((trade["entryDate"], trade["exitDate"], trade["exitPrice"], trade["reason"]),
                         (dates[199], dates[200], 130, "Protective stop"))
        self.assertAlmostEqual(trade["pnlPct"], 100 * (130 / (100 + 199 * 0.2) - 1))
        self.assertEqual(result["test"]["trades"], [])
        self.assertEqual(result["test"]["metrics"]["totalInvested"], 0)

    def test_adx_split_uses_same_filters_and_seven_session_exits_without_carryover(self):
        dates = holding_calendar(date(2025, 1, 2), date(2025, 2, 20))[:29]
        stat = SimpleNamespace(st_size=1, st_mtime_ns=1)

        def bar(ticker, price):
            return {"ticker": ticker, "open": price, "close": price, "low": price, "high": price, "volume": 100}

        options = config(dates, mode="sp500", tickers=[], strategy="adx_summary", testStartDate=dates[16], params={},
                         costs={"initialCapital": 1000, "commissionPct": 0, "slippageBps": 0, "maxPositions": 2},
                         adxFilters={"columns": [
                             ["close", {"join": "and", "conditions": [{"op": "lte", "value": "8"}]}],
                             ["priorClose", {"join": "and", "conditions": [{"op": "eq", "value": "10"}]}],
                         ]})
        with (TemporaryDirectory() as directory,
              open_history(Path(directory) / "prices.sqlite3", writable=True) as db,
              patch("backtester.membership_snapshot", return_value=({"AAA", "LATE"}, "2025-01-29"))):
            for index, day in enumerate(dates):
                price = 8 if index in (5, 6, 14, 15, 16) else 12 if index == 12 else 10
                bars = [bar("AAA", price), bar("OTHER", price), bar("SPY", price)]
                if index in (8, 13, 18, 24):
                    bars[0].update(open=11, high=max(11, price))
                if index >= 16:
                    bars.append(bar("LATE", 20))
                save_session(db, day, bars, stat)
            result = run(db, options)
            with_limits = run(db, {**options, "exitLimits": {"takeProfitPct": 3, "stopLossPct": 3}})
            short_hold = run(db, {**options, "params": {"holdSessions": 3}})
            long_hold = run(db, {**options, "params": {"holdSessions": 45}})

        training, test = result["training"], result["test"]
        self.assertEqual((training["lastDate"], test["firstDate"]), (dates[15], dates[16]))
        self.assertEqual((training["symbolCount"], test["symbolCount"]), (1, 2))
        self.assertEqual(training["metrics"]["openPositions"], 1)
        open_position, = training["openPositions"]
        self.assertEqual((open_position["ticker"], open_position["entryDate"], open_position["priceDate"], open_position["markPrice"]),
                         ("AAA", dates[14], dates[15], 8))
        self.assertEqual(test["openPositions"], [])
        self.assertEqual(test["returnCurve"][0]["pnl"], 0)
        for period, entry, exit in [(training, 5, 13), (test, 16, 24)]:
            trade, = period["trades"]
            self.assertEqual((trade["ticker"], trade["entryDate"], trade["exitDate"], trade["reason"]),
                             ("AAA", dates[entry], dates[exit], "Holding period"))
            self.assertEqual((trade["exitSignalDate"], trade["exitPrice"]), (dates[exit - 1], 11))
        for period, entry, exit in [("training", 5, 8), ("test", 16, 18)]:
            trade, = with_limits[period]["trades"]
            self.assertEqual((trade["ticker"], trade["entryDate"], trade["exitDate"], trade["reason"]),
                             ("AAA", dates[entry], dates[exit], "Take profit"))
            self.assertEqual((trade["exitSignalDate"], trade["exitPrice"]), (dates[exit - 1], 11))
        for period, entry in [("training", 5), ("test", 16)]:
            trade, = short_hold[period]["trades"]
            self.assertEqual((trade["entryDate"], trade["exitSignalDate"], trade["exitDate"]),
                             (dates[entry], dates[entry + 3], dates[entry + 4]))
            self.assertEqual(long_hold[period]["trades"], [])
            open_trade, = long_hold[period]["openPositions"]
            calendar = holding_calendar(date.fromisoformat(dates[entry]), date.fromisoformat(dates[-1]), 45)
            self.assertEqual(open_trade["scheduledExitDate"], calendar[46])

    def test_entries_and_exits_use_the_next_open_with_costs(self):
        dates = day_list(8)
        prices = [12, 11, 10, 13, 14, 12, 11, 18]
        opens = [12, 11, 10, 13, 20, 12, 11, 17]
        stat = SimpleNamespace(st_size=1, st_mtime_ns=1)
        with TemporaryDirectory() as directory, open_history(Path(directory) / "prices.sqlite3", writable=True) as db:
            for day, opening, close in zip(dates, opens, prices):
                save_session(db, day, [{"ticker": "AAA", "open": opening, "close": close,
                                        "low": min(opening, close), "high": max(opening, close), "volume": 100}], stat)
            result = run(db, config(dates))
            self.assertEqual(universe(db)["tickers"][0]["missingMarketSessions"], 0)
        trade, = result["trades"]
        self.assertEqual((trade["entryDate"], trade["exitDate"]), (dates[4], dates[7]))
        self.assertAlmostEqual(trade["entryPrice"], 20.2)
        self.assertAlmostEqual(trade["exitPrice"], 16.83)
        self.assertGreater(result["metrics"]["totalFeesPaid"], 2)
        self.assertAlmostEqual(result["metrics"]["finalEquity"], 1000 + trade["pnl"])

    def test_ex_date_does_not_create_a_signal_price_drop_or_double_count_income(self):
        dates = day_list(4)
        prices = np.array([10, 10, 9, 9], float)
        series = {"AAA": Series(np.arange(4), prices, prices, prices, np.zeros(4, dtype=bool))}
        dividends = {"AAA": {dates[2]: (1, 0)}}
        self.assertTrue(np.allclose(adjusted_signals(prices, np.array([0, 0, 1, 0])), 10))
        spec = parse_config(config(dates, costs={"initialCapital": 1000, "commissionPct": 0, "slippageBps": 0}))
        curve, trades, fees, income, _positions = simulate(
            spec, dates, 0, series, {1: [(1, "AAA", 10, 1)]}, dividends, "AAA",
        )
        self.assertEqual((trades, fees, income), ([], 0, 100))
        self.assertAlmostEqual(curve[-1]["equity"], 1000)
        self.assertAlmostEqual(curve[-1]["benchmark"], 1000)

    def test_portfolio_slots_allocate_equally_and_stop_gaps_use_the_open(self):
        dates = day_list(3)
        a = np.array([10, 10, 5], float)
        b = np.array([10, 10, 12], float)
        dates_idx = np.arange(3)
        flags = np.zeros(3, dtype=bool)
        series = {"AAA": Series(dates_idx, a, a, a, flags), "BBB": Series(dates_idx, b, b, b, flags)}
        spec = parse_config(config(dates, mode="portfolio", tickers=["AAA", "BBB"], costs={
            "initialCapital": 1000, "commissionPct": 0, "slippageBps": 0, "maxPositions": 2, "stopLossPct": 10,
        }))
        curve, trades, fees, income, positions = simulate(
            spec, dates, 0, series, {1: [(1, "AAA", 10, 1), (1, "BBB", 10, 1)]}, {}, "SPY",
        )
        trade, = trades
        self.assertEqual((trade["exitPrice"], trade["reason"]), (5, "Stop gap"))
        self.assertEqual((positions["BBB"].units, fees, income), (50, 0, 0))
        self.assertAlmostEqual(curve[-1]["equity"], 850)

    def test_dividends_require_a_covered_window(self):
        dates = day_list(2)
        stat = SimpleNamespace(st_size=1, st_mtime_ns=1)
        with TemporaryDirectory() as directory, open_history(Path(directory) / "prices.sqlite3", writable=True) as db:
            for day in dates:
                save_session(db, day, [{"ticker": "AAA", "open": 10, "close": 10, "low": 10, "high": 10,
                                        "volume": 100}], stat)
            with self.assertRaisesRegex(ValueError, "Dividend data does not cover"):
                run(db, config(dates, includeDividends=True))
