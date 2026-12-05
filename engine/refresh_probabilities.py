"""Score the latest completed close with the frozen stock/ETF probability model."""

import argparse
from datetime import date, timedelta
from hashlib import sha256
import json
import os
import warnings

for variable in ("OPENBLAS_NUM_THREADS", "OMP_NUM_THREADS", "MKL_NUM_THREADS", "NUMEXPR_NUM_THREADS"):
    os.environ[variable] = "1"

import numpy as np
import pandas as pd

import prob_model as pm
from fetch_and_model import DATABASE
from market_data import load_panel
from price_history import open_history
from universe import classify


FORWARD_PATH = pm.LATEST_PATH.with_name("prob_forward_latest.json")


def available_symbols(through):
    with open_history(DATABASE) as connection:
        rows = connection.execute(
            "SELECT ticker FROM daily_prices WHERE date=? AND close>0 ORDER BY ticker", (through,)
        ).fetchall()
    classes = classify([row[0] for row in rows])
    return classes.index[classes.isin(["stock", "etf"])].tolist()


def _feature_rows(panel, universe, feature_names, day):
    if not len(panel.dates) or panel.dates[-1] != day:
        raise ValueError(f"Complete prices for {day.date()} are not available.")
    frames = pm.build_features(panel, tickers=universe)
    tickers = panel.close.iloc[-1].dropna().index.intersection(universe)
    rows = pd.DataFrame({
        name: frame.loc[day].reindex(tickers) for name, frame in frames.items()
        if name in feature_names
    }, index=tickers)
    if "tsmom_100" in frames:
        rows = rows.loc[frames["tsmom_100"].loc[day].reindex(rows.index).notna()]
    return rows.dropna(how="all")


def _reference_ranks(rows, reference):
    # Keep each new name on the training universe's cross-sectional scale.
    for raw, rank in (("tsmom_100", "xs_tsmom100"), ("vol_60", "xs_vol60"), ("growth_z", "xs_growth_z")):
        if raw not in rows or raw not in reference:
            continue
        distribution = np.sort(reference[raw].dropna().to_numpy())
        values = rows[raw].dropna()
        if len(distribution):
            left = np.searchsorted(distribution, values, side="left")
            right = np.searchsorted(distribution, values, side="right")
            rows[rank] = pd.Series((left + right + 2) / (2 * (len(distribution) + 1)), index=values.index)
        else:
            rows[rank] = np.nan


def score_close(study, pack, through, *, load=load_panel, symbols=None):
    universe = list(study["tickers"])
    target = pack["target"]["name"]
    if through <= study["asof"] or not universe:
        raise ValueError("The requested session must follow the saved probability study.")
    day = pd.Timestamp(through)
    names = pack["featureNames"]
    reference = _feature_rows(load(end=through, tickers=universe, use_long_history=True), universe, names, day)
    if pm.MARKET not in reference.index:
        raise ValueError(f"No probability feature rows with an SPY benchmark for {through}.")
    frames = [reference]
    extra = sorted(set(symbols or []) - set(universe))
    warmup = (day.date() - timedelta(days=750)).isoformat()
    for offset in range(0, len(extra), 400):
        batch = extra[offset:offset + 400]
        panel = load(start=warmup, end=through, tickers=batch, use_long_history=False)
        rows = _feature_rows(panel, batch, names, day)
        _reference_ranks(rows, reference)
        if not rows.empty:
            frames.append(rows)
    latest_rows = pd.concat(frames)
    predictions = pm.predict_pack(pack, latest_rows)
    if not np.isfinite(predictions).all():
        raise ValueError(f"The frozen probability model returned invalid values for {through}.")
    scored = pd.DataFrame({"date": day, "ticker": latest_rows.index, target: predictions})
    snapshot = pm.latest_snapshot(scored, {target: pack}, metrics=study.get("metrics"), caveats=[
        "Forward estimates use the frozen model on the latest completed stock session.",
        "Calibration metrics and the paper-account verdict are from the historical study.",
        "Expanded coverage uses the same fitted model and training-universe reference ranks. Calibration has not been established outside the study universe.",
        *(study.get("caveats") or []),
    ])
    original = set(universe)
    for ticker, result in snapshot["tickers"].items():
        result["coverage"] = "study_universe" if ticker in original else "expanded_universe"
    return {**snapshot, "source": "frozen_forward", "studyAsOf": study["asof"],
            "liveTarget": target, "verdict": study.get("verdict"),
            "coverage": {"eligible": len(set(extra) | original), "scored": len(latest_rows),
                         "studySymbols": len(reference), "expandedSymbols": len(latest_rows) - len(reference)}}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--through", type=date.fromisoformat, required=True)
    through = parser.parse_args().through.isoformat()
    study_bytes = pm.LATEST_PATH.read_bytes()
    pack = json.loads((pm.MODEL_DIR / "frozen.json").read_text(encoding="utf-8"))
    with warnings.catch_warnings():
        warnings.filterwarnings("ignore", message="Mean of empty slice", category=RuntimeWarning)
        snapshot = score_close(json.loads(study_bytes), pack, through, symbols=available_symbols(through))
    snapshot["studyVersion"] = sha256(study_bytes).hexdigest()
    print(json.dumps(snapshot, allow_nan=False))


if __name__ == "__main__":
    main()

