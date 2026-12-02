"""Build the dashboard's HMM snapshot through a completed local price session."""

import argparse
from datetime import date
import json
import os

for variable in ("OPENBLAS_NUM_THREADS", "OMP_NUM_THREADS", "MKL_NUM_THREADS", "NUMEXPR_NUM_THREADS"):
    os.environ[variable] = "1"

from market_data import load_panel
from regime_hmm import latest_snapshot, regime_policy


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--through", type=date.fromisoformat, required=True)
    through = parser.parse_args().through.isoformat()
    panel = load_panel(end=through)
    snapshot = latest_snapshot(regime_policy(panel, model="hmm"), asof=through)
    if not snapshot or snapshot["asOf"] != through or snapshot["model"] != "hmm":
        raise RuntimeError(f"No fitted HMM state for completed session {through}.")
    print(json.dumps(snapshot, allow_nan=False))


if __name__ == "__main__":
    main()
