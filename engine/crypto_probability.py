"""Estimate spot-crypto return probabilities with the purged walk-forward model."""

from datetime import datetime, timedelta, timezone
import json
import os

for variable in ("OPENBLAS_NUM_THREADS", "OMP_NUM_THREADS", "MKL_NUM_THREADS", "NUMEXPR_NUM_THREADS"):
    os.environ[variable] = "1"

import numpy as np
import pandas as pd

import crypto_data as cd
from market_data import Panel
import prob_model as pm
from prob_walkforward import walk_forward_probs


def build_spot_forecasts(close, through):
    # A Coinbase daily candle is dated by its UTC open. Exclude the in-progress candle.
    close = close.sort_index().loc[:pd.Timestamp(through)].where(lambda p: p > 0).dropna(axis=1, how="all")
    if close.empty:
        raise ValueError("No completed spot-crypto candles.")
    close = close.reindex(pd.date_range(close.index[0], close.index[-1], freq="D"))
    panel = Panel(close, close, close, close, close, close * 0)
    returns = close.pct_change(fill_method=None)
    frames = {f"ret_{k}": close.pct_change(k, fill_method=None) for k in (5, 20, 50, 100)}
    for k in (20, 60):
        frames[f"vol_{k}"] = returns.rolling(k).std() * np.sqrt(365)
    frames["mr_z"] = pm._flat_z(panel)
    for k in (20, 50, 100):
        frames[f"tsmom_{k}"] = pm._tsmom_matrix(close, close, k)
    frames["xs_ret20"] = frames["ret_20"].rank(axis=1, pct=True)
    frames["xs_vol60"] = frames["vol_60"].rank(axis=1, pct=True)
    features = pm.stack_features(frames, tickers=list(close.columns), names=list(frames))
    full_history = close.notna().rolling(101).sum().eq(101).stack(future_stack=True)
    features = features.loc[full_history.reindex(features.index).fillna(False)]
    estimates, diagnostics = {}, {}
    for horizon in (5, 20):
        # Only evaluate labeled paths that actually have every intervening daily close.
        complete_path = close.notna().rolling(horizon + 1).sum().shift(-horizon).eq(horizon + 1).stack(future_stack=True)
        training = features.loc[complete_path.reindex(features.index).fillna(False)]
        pred, folds, pack = walk_forward_probs(panel, training, list(close.columns), "ret", horizon,
                                                min_train=365, refit_every=21)
        if pack is None or pred.empty:
            continue
        target = pack["target"]["name"]
        diagnostics[target] = {
            "method": "Purged, embargoed walk-forward with dated unseen windows",
            "start": pred.index.get_level_values("date").min().date().isoformat(),
            "end": pred.index.get_level_values("date").max().date().isoformat(),
            "folds": len(folds),
            **{key: value for key, value in pm.classification_report(pred["y"], pred["p"]).items()
               if key in ("n", "brier", "logLoss", "auc")},
        }
        for symbol in close.columns:
            if symbol not in pred.index.get_level_values("ticker"):
                continue
            last_close = close[symbol].last_valid_index()
            if last_close != close.index[-1]:
                continue
            key = (last_close, symbol)
            if key not in features.index:
                continue
            forecast = float(pm.predict_pack(pack, features.loc[[key]])[0])
            if np.isfinite(forecast):
                row = estimates.setdefault(symbol, {"date": last_close.date().isoformat(), "assetClass": "spot_crypto"})
                row[target] = forecast
    if not estimates:
        raise ValueError("Not enough completed history to fit and evaluate spot-crypto probabilities.")
    return {"asof": max(row["date"] for row in estimates.values()), "source": "crypto_walk_forward",
            "assetClass": "spot_crypto", "liveTarget": "ret_20_0p0", "tickers": estimates, "spy": {},
            "metrics": diagnostics, "coverage": {"eligible": len(cd.COINS), "scored": len(estimates)},
            "caveats": ["Coinbase spot USD daily candles. A session is a completed UTC calendar day.",
                        "Estimates cover positive spot returns before fees. They are research evidence."]}


def main():
    close = {}
    for symbol in cd.COINS:
        bars = cd.read_csv(cd.SPOT_DIR / f"{symbol}.csv")
        if bars is not None and len(bars):
            close[symbol] = bars["close"]
    cutoff = datetime.now(timezone.utc).date() - timedelta(days=1)
    snapshot = build_spot_forecasts(pd.DataFrame(close).sort_index(), cutoff)
    print(json.dumps(pm._to_plain(snapshot), allow_nan=False))


if __name__ == "__main__":
    main()

