import contextlib
import io
import sqlite3
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import pandas as pd

import crypto_chart
import crypto_data
import fred_catalog


class MarketBootstrapTests(unittest.TestCase):
    def test_scheduled_fred_import_creates_database_from_empty_keyless_install(self):
        values = pd.Series([4.0, 4.1], index=pd.to_datetime(["2025-11-01", "2025-12-01"]))
        core = {"UNRATE": ("M", 0, "Unemployment rate", "labor")}
        with tempfile.TemporaryDirectory() as temp:
            macro = Path(temp) / "Macro"
            with patch.object(fred_catalog.fred, "FRED_LONG_DIR", macro / "fred_long"), \
                    patch.object(fred_catalog.fred, "SERIES", core), \
                    patch.object(fred_catalog.fred, "has_key", return_value=False), \
                    patch.object(fred_catalog.fred, "fetch_graph", return_value=values) as fetch, \
                    patch.object(sys, "argv", ["fred_catalog.py", "--scheduled"]), \
                    contextlib.redirect_stdout(io.StringIO()):
                fred_catalog.main()
                fred_catalog.main()
                fetch.assert_called_once()
            with contextlib.closing(sqlite3.connect(macro / "fred.sqlite3")) as db:
                self.assertEqual(db.execute("SELECT series_id,date,value FROM fred_observations ORDER BY date").fetchall(),
                                 [("UNRATE", "2025-11-01", 4.0), ("UNRATE", "2025-12-01", 4.1)])
            self.assertTrue((macro / "fred_long" / "UNRATE.csv").is_file())

    def test_coinbase_first_install_and_incremental_updates_feed_the_chart_database(self):
        def candles(prices, dates):
            return pd.DataFrame({"open": prices, "high": prices, "low": prices, "close": prices, "volume": 1},
                                index=pd.DatetimeIndex(dates, name="date"))

        first = candles([100, 102], ["2025-12-01", "2025-12-02"])
        later = candles([103, 105], ["2025-12-02", "2025-12-03"])
        with tempfile.TemporaryDirectory() as temp:
            path = Path(temp)
            with patch.object(crypto_data, "SPOT_DIR", path / "coinbase"), \
                    patch.object(crypto_data, "SPOT_DB", path / "crypto.sqlite3"), \
                    patch.object(crypto_data, "fetch_coinbase_daily", side_effect=[first, later]) as fetch:
                self.assertEqual(crypto_data.update_spot(coins=["BTC"])["BTC"]["rows"], 2)
                self.assertEqual(crypto_data.update_spot(coins=["BTC"])["BTC"]["rows"], 3)
                self.assertEqual(fetch.call_args.args[1], pd.Timestamp("2025-11-27"))
                (crypto_data.SPOT_DIR / "BTC.csv").unlink()
                self.assertEqual(crypto_chart.daily_frame("BTC")["close"].to_dict(),
                                 {"2025-12-01": 100, "2025-12-02": 103, "2025-12-03": 105})
