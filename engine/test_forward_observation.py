import json
import tempfile
import unittest
from pathlib import Path

import pandas as pd

from dollar_live import book_bars
from dollar_paper import COST, INITIAL, advance_rule, new_account
from dollar_rules import RULES
from forward_observation import record_marks


class ForwardObservationTest(unittest.TestCase):
    def test_only_matching_post_registration_closes_are_saved_and_retries_cannot_rewrite_them(self):
        record = {"id": 1, "registeredAt": "2026-11-28T15:00:00+00:00", "configuration": {"lookback": 50},
                  "implementation": {"swarm.py": "version-one"}}
        report = {"implementationFiles": record["implementation"], "recordedAt": "2026-11-30T22:00:00+00:00"}
        with tempfile.TemporaryDirectory() as tmp:
            folder = Path(tmp)
            (folder / "stocks-1-v1.json").write_text(json.dumps(record), encoding="utf-8")
            mark = folder / "marks" / "stocks-1-v1" / "2026-11-30.json"
            record_marks(folder, "stocks", report, {1: (record["configuration"], "2026-11-28", 10000, "prices")})
            record_marks(folder, "stocks", report, {1: ({"lookback": 100}, "2026-11-30", 10000, "prices")})
            self.assertFalse(mark.exists())
            record_marks(folder, "stocks", report, {1: (record["configuration"], "2026-11-30", 10000, "prices")})
            record_marks(folder, "stocks", report, {1: (record["configuration"], "2026-11-30", 11000, "revision")})
            self.assertEqual(json.loads(mark.read_text(encoding="utf-8"))["equity"], 10000)

    def test_dollar_intraday_restart_and_daily_rollup_book_the_dividend_once(self):
        rule = RULES[0]
        state = new_account("2026-11-25")
        state["pending"] = "UUP"
        first = pd.DataFrame([{"minute": 570, "symbol": "UUP", "open": 100.0, "close": 100.0, "low": 100.0, "high": 100.0}])
        book_bars(state, rule, first, "2026-11-27", {})
        shares = state["shares"]
        self.assertGreater(shares, 0)
        self.assertAlmostEqual(state["cash"], INITIAL - shares * 100 * (1 + COST))
        snapshot = json.loads(json.dumps(state))
        book_bars(snapshot, rule, first, "2026-11-27", {})
        self.assertEqual(state, snapshot)

        dates = pd.to_datetime(["2026-11-27", "2026-11-30"])
        target = pd.Series(["UUP", "UUP"], index=dates)
        prices = pd.DataFrame({"UUP": [100.0, 100.0]}, index=dates)
        dividends = pd.DataFrame({"UUP": [0.0, .20]}, index=dates)
        advance_rule(snapshot, rule, target, prices.iloc[:1], prices.iloc[:1], dividends.iloc[:1])
        book_bars(snapshot, rule, first, "2026-11-30", {"UUP": .05})
        resumed = json.loads(json.dumps(snapshot))
        advance_rule(resumed, rule, target, prices, prices, dividends)
        self.assertAlmostEqual(sum(event["notional"] for event in resumed["cashEvents"]), shares * .20)
        self.assertAlmostEqual(resumed["equity"], resumed["cash"] + resumed["shares"] * resumed["markPrice"])
        self.assertEqual(len(resumed["fills"]), 1)
        expected = json.loads(json.dumps(resumed))
        self.assertEqual(advance_rule(resumed, rule, target, prices, prices, dividends), expected)
