"""Verify the forward scoring boundary and frozen forecast selection."""

from hashlib import sha256
import json
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

import numpy as np
import pandas as pd

import prob_model as pm
from prob_walkforward import latest_for_tool
from refresh_probabilities import score_close


class ProbabilityRefreshTest(unittest.TestCase):
    def test_new_session_uses_the_saved_universe_and_target(self):
        date = pd.Timestamp("2026-12-04")
        rows = pd.DataFrame({"SPY": [100.], "NVDA": [90.], "BTC": [50.]}, index=[date])
        panel = type("Panel", (), {"dates": rows.index, "close": rows})()
        study = {"asof": "2026-11-24", "tickers": {"SPY": {}, "NVDA": {}}, "metrics": {"n": 12}}
        pack = {"target": {"name": "ret_20_0p0"}, "featureNames": ["ret_5"]}
        with patch.object(pm, "build_features", return_value={"ret_5": rows / 100}), \
                patch.object(pm, "predict_pack", return_value=np.array([0.57, 0.63])) as predict:
            snapshot = score_close(study, pack, "2026-12-04", load=lambda **kwargs: panel)
        self.assertEqual(list(predict.call_args.args[1].index), ["SPY", "NVDA"])
        self.assertEqual(snapshot["asof"], "2026-12-04")
        self.assertEqual(snapshot["studyAsOf"], "2026-11-24")
        self.assertEqual(snapshot["tickers"]["NVDA"]["ret_20_0p0"], 0.63)
        self.assertEqual(snapshot["metrics"], {"n": 12})
        with self.assertRaises(ValueError):
            score_close(study, pack, "2026-12-07", load=lambda **kwargs: panel)

    def test_tool_prefers_a_forward_forecast_for_the_current_study(self):
        with TemporaryDirectory() as root:
            study_path = Path(root) / "prob_latest.json"
            study_bytes = b'{"asof":"2026-11-24","tickers":{"SPY":{}}}'
            study_path.write_bytes(study_bytes)
            path = study_path.with_name("prob_forward_latest.json")
            forward = {"asof": "2026-12-04", "source": "frozen_forward",
                       "studyVersion": sha256(study_bytes).hexdigest(), "tickers": {"SPY": {}}}
            path.write_text(json.dumps(forward), encoding="utf-8")
            with patch.object(pm, "LATEST_PATH", study_path):
                forecast = latest_for_tool({"tickers": ["SPY", "BTC"]})
                self.assertEqual(forecast["asOfByAsset"]["listed"], "2026-12-04")
                self.assertEqual(forecast["source"], "mixed_assets")
                self.assertIn("BTC", forecast["unavailable"])
                forward["tickers"]["BTC"] = {"ret_20_0p0": 0.48}
                path.write_text(json.dumps(forward), encoding="utf-8")
                spot = {"asof": "2026-12-05", "source": "crypto_walk_forward", "assetClass": "spot_crypto",
                        "tickers": {"BTC": {"ret_20_0p0": 0.55}}}
                path.with_name("prob_spot_latest.json").write_text(json.dumps(spot), encoding="utf-8")
                self.assertEqual(latest_for_tool({"ticker": "BTC"})["tickers"]["BTC"]["ret_20_0p0"], 0.55)
                self.assertEqual(latest_for_tool({"ticker": "BTC", "asset": "listed"})["tickers"]["BTC"]["ret_20_0p0"], 0.48)
                self.assertEqual(latest_for_tool({"tickers": ["BTC", "SPY"]})["source"], "mixed_assets")
                study_path.write_bytes(study_bytes + b"\n")
                self.assertEqual(latest_for_tool()["asof"], "2026-11-24")

