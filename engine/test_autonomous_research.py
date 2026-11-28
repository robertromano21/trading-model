import json
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest import TestCase
from unittest.mock import patch

import quant_tools


class AutonomousResearchBoundsTests(TestCase):
    def test_development_run_rejects_the_first_holdout_date_before_loading_prices(self):
        with TemporaryDirectory() as folder:
            root = Path(folder)
            swarm = root / "Research" / "swarm"
            swarm.mkdir(parents=True)
            (swarm / "design.json").write_text(json.dumps({"holdoutStart": "2026-07-09"}), encoding="utf-8")
            with patch("fetch_and_model.DATA_DIR", root), patch.object(quant_tools, "_panel_for_family") as load:
                result = quant_tools.run({"op": "backtest", "args": {
                    "wizard": True, "research_stage": "development", "start": "2023-01-01",
                    "evaluation_start": "2025-07-10", "end": "2026-07-09", "development_cutoff": "2026-07-09",
                }})
            self.assertEqual(result["error"]["code"], "BAD_ARGS")
            load.assert_not_called()

    def test_a_different_engine_version_cannot_open_a_forward_replay(self):
        with patch.object(quant_tools, "_panel_for_family") as load:
            result = quant_tools.run({"op": "backtest", "args": {
                "wizard": True, "research_stage": "forward", "start": "2023-01-01",
                "forward_start": "2026-11-01", "end": "2026-11-27", "expected_implementation": "0" * 64,
            }})
        self.assertEqual(result["error"]["code"], "VERSION_CHANGED")
        load.assert_not_called()
