"""Regression tests for completed-bar bottom signals and dated outcomes."""
import unittest

import numpy as np
import pandas as pd

from bottom_signal import _intraday_frame, _weekly, evaluate


def prices():
    n = 120
    base = np.r_[np.full(80, 110.), np.linspace(110., 80., 33), [79., 80., 81., 82., 84., 87., 90.]]
    return pd.DataFrame({"open": base, "close": base, "high": base + 0.5, "low": base - 0.5,
                         "volume": np.full(n, 100.)}, index=pd.date_range("2025-01-01", periods=n))


class BottomTest(unittest.TestCase):
    def test_selloff_and_reclaim_are_measured_at_the_close(self):
        frame = prices()
        low = evaluate(frame.iloc[:-6], "spot")
        rebound = evaluate(frame, "spot")
        self.assertEqual(low["state"], "under_pressure")
        self.assertEqual(rebound["state"], "reclaimed")
        self.assertEqual(rebound["levels"]["recentLow"], 78.5)
        self.assertLess(rebound["levels"]["invalidationClose"], 78.5)
        self.assertLess(rebound["levels"]["reclaimClose"], rebound["close"])
        self.assertEqual(rebound["history"]["sessions"], 10)

    def test_scores_require_prices_and_consecutive_spot_candles(self):
        frame = prices()
        self.assertFalse(evaluate(frame.head(50))["available"])
        self.assertFalse(evaluate(frame.drop(frame.index[-7]), "spot")["available"])


    def test_weekly_and_intraday_timeframes_exclude_incomplete_bars(self):
        frame = prices()
        weekly = _weekly(frame, "spot", "2025-04-30")
        self.assertEqual(weekly.index[-1].date().isoformat(), "2025-04-27")
        bars = frame.iloc[:3].reset_index(drop=True).assign(ts=[0, 300_000, 600_000])
        complete = _intraday_frame(bars, 5, pd.Timestamp("1970-01-01T00:10:00Z"))
        self.assertEqual(len(complete), 2)
        self.assertEqual(complete.index[-1], pd.Timestamp("1970-01-01T00:10:00Z"))

    def test_each_reading_uses_its_own_windows(self):
        frame = prices()
        intraday = frame.set_axis(pd.date_range("2025-01-01", periods=len(frame), freq="5min", tz="UTC"))
        short = evaluate(intraday, "spot", "short", minutes=5)
        medium = evaluate(frame, "spot")
        weekly = frame.set_axis(pd.date_range("2022-01-02", periods=len(frame), freq="W-SUN"))
        long = evaluate(weekly, "spot", "long")
        self.assertEqual([x["supportBars"] for x in (short, medium, long)], [12, 20, 13])
        self.assertEqual([x["history"]["sessions"] for x in (short, medium, long)], [6, 10, 4])
