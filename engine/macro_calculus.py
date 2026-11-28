"""Release-aware tests of calculus features across the dashboard's raw macro series."""

import json
from math import sqrt

import numpy as np
import pandas as pd
from statsmodels.stats.multitest import multipletests

import fred_macro as fred
from fetch_and_model import DATA_DIR, write_atomically
from macro_nowcast import _fit_ridge, _predict

REPORT = DATA_DIR / "Research" / "macro_calculus.json"
CSV = REPORT.with_suffix(".csv")
START = pd.Timestamp("2015-01-01")
HORIZONS = {"D": 21, "W": 4, "M": 1, "Q": 1}
BASE = ["velocity", "trend"]
DERIVATIVES = BASE + ["acceleration", "integral", "volRatio"]


def signals(obs, freq):
    obs = obs.sort_index()
    values = obs["value"]
    speed = values.diff()
    step = {"D": 5, "W": 2, "M": 2, "Q": 2}[freq]
    window = 4 * step
    horizon = HORIZONS[freq]
    unit = speed.abs().rolling(4 * window, min_periods=window).mean()
    unit = unit.where(unit > 1e-10)
    gap = (values - values.rolling(window).mean()) / unit
    integral = (gap.rolling(window + 1).sum() - (gap + gap.shift(window)) / 2) / window
    velocity = speed.rolling(step).mean() / unit
    available = obs["available"].cummax()
    return pd.DataFrame({
        "velocity": velocity,
        "trend": speed.rolling(window).mean() / unit,
        "acceleration": velocity - velocity.shift(step),
        "integral": integral,
        "volRatio": speed.abs().rolling(step).mean() / unit,
        "unit": unit,
        "value": values,
        "asOf": available,
        "known": available.shift(-horizon),
        "change": (values.shift(-horizon) - values) / (unit * sqrt(horizon)),
    }).replace([np.inf, -np.inf], np.nan)


def asof_feature(source, available):
    series = source.dropna(subset=["velocity"]).drop_duplicates("asOf", keep="last").set_index("asOf")["velocity"]
    if series.empty:
        return np.full(len(available), np.nan)
    return series.reindex(pd.DatetimeIndex(available), method="ffill", tolerance=pd.Timedelta(days=160)).to_numpy()


def evidence(loss_gain):
    values = np.asarray(loss_gain)
    n = len(values)
    width = min(4, n)
    indices = np.random.default_rng(731).integers(0, n, size=(2000, int(np.ceil(n / width)), 1))
    blocks = (indices + np.arange(width)) % n
    resamples = values[blocks.reshape(2000, -1)[:, :n]].mean(axis=1)
    estimate = values.mean()
    interval = np.quantile(resamples, [0.025, 0.975]).tolist()
    p_one_sided = (1 + np.sum(resamples - estimate >= estimate)) / (1 + len(resamples))
    return interval, float(p_one_sided)


def forecast(train, row, columns):
    x = train[columns].to_numpy(dtype=float)
    y = train["change"].to_numpy(dtype=float)
    model = _fit_ridge(x, y, alpha=8.0)
    estimate, weights = _predict(model, row[columns].to_numpy(dtype=float))
    fitted = model["intercept"] + ((x - model["mu"]) / model["sd"]) @ model["beta"]
    # Empirical probabilities from errors observed in the training sample.
    probability = (np.sum(estimate + y - fitted > 0) + 1) / (len(y) + 2)
    drivers = dict(zip(columns, [float(w) for w in weights]))
    return float(estimate), float(probability), drivers


def evaluate(series, freq, columns):
    horizon = HORIZONS[freq]
    resolved = series.dropna(subset=[*columns, "known", "change"])
    tested = resolved[resolved.asOf >= START].iloc[::horizon]
    choices = [BASE, DERIVATIVES, columns]
    results = []
    for _, row in tested.iterrows():
        train = resolved[resolved.known < row.asOf].tail({"D": 1260, "W": 520, "M": 240, "Q": 100}[freq])
        if len(train) < {"D": 126, "W": 80, "M": 42, "Q": 24}[freq]:
            continue
        actual = float(row["change"])
        guesses = [forecast(train, row, cols) for cols in choices]
        results.append((actual, guesses))
    if len(results) < 12:
        return None
    actual = np.asarray([r[0] for r in results])
    losses = {"flat": actual ** 2}
    scores = {"flat": {"rmse": float(np.sqrt(losses["flat"].mean()))}}
    for i, name in enumerate(("momentum", "calculus", "withPeers")):
        predictions = np.asarray([r[1][i][0] for r in results])
        probabilities = np.asarray([r[1][i][1] for r in results])
        losses[name] = (predictions - actual) ** 2
        scores[name] = {"rmse": float(np.sqrt(losses[name].mean())),
                        "direction": float(np.mean(np.sign(predictions) == np.sign(actual))),
                        "brier": float(np.mean((probabilities - (actual > 0)) ** 2))}
    interval, p = evidence(losses["momentum"] - losses["withPeers"])
    latest = series.dropna(subset=columns).iloc[-1]
    train = resolved[resolved.known < latest.asOf]
    estimate, probability, drivers = forecast(train, latest, columns)
    return {"observations": len(results), "horizon": horizon, "score": scores,
            "gainCI": interval, "p": p, "asOf": str(latest.asOf.date()),
            "change": estimate * float(latest.unit) * sqrt(horizon), "probabilityUp": probability,
            "drivers": sorted(drivers.items(), key=lambda x: -abs(x[1]))[:3]}


def run():
    frames = {}
    for symbol, (freq, _, _, _) in fred.SERIES.items():
        if symbol in fred.OUTSIDE_FORECASTS or freq not in HORIZONS:
            continue
        obs = fred.observations(symbol)
        if obs is not None and len(obs):
            frames[symbol] = signals(obs, freq)

    rows, sparse = [], []
    for symbol, (freq, _, title, group) in fred.SERIES.items():
        if symbol in fred.OUTSIDE_FORECASTS or freq not in HORIZONS:
            continue
        if symbol not in frames:
            sparse.append(symbol)
            continue
        frame = frames[symbol].copy()
        for name, peers in {
            "peerVelocity": [s for s in frames if s != symbol and fred.SERIES[s][3] == group],
            "regimeVelocity": [s for s in ("DTWEXBGS", "T10Y3M", "NFCI", "CPIAUCSL") if s != symbol and s in frames],
        }.items():
            aligned = [asof_feature(frames[s], frame.asOf) for s in peers]
            frame[name] = pd.DataFrame(aligned).median(axis=0).to_numpy() if aligned else 0.0
        columns = DERIVATIVES + ["peerVelocity", "regimeVelocity"]
        result = evaluate(frame, freq, columns)
        if result:
            rows.append({"symbol": symbol, "title": title, "frequency": freq, **result})
        else:
            sparse.append(symbol)

    if rows:
        corrected = multipletests([r["p"] for r in rows], method="holm")[1]
        for row, p in zip(rows, corrected):
            score = row["score"]
            row["holmP"] = float(p)
            row["passes"] = bool(p < 0.05 and row["gainCI"][0] > 0 and
                                 score["withPeers"]["rmse"] < score["flat"]["rmse"])
    report = {"start": str(START.date()), "tested": len(rows), "insufficient": sparse, "results": rows}
    write_atomically(REPORT, json.dumps(report, allow_nan=False).encode())
    flat = [{**{k: r[k] for k in ["symbol", "title", "frequency", "horizon", "observations", "asOf", "change", "probabilityUp", "holmP", "passes"]},
             "gainLow": r["gainCI"][0], "gainHigh": r["gainCI"][1],
             **{f"{model}_{metric}": x for model, metrics in r["score"].items() for metric, x in metrics.items()}} for r in rows]
    write_atomically(CSV, pd.DataFrame(flat).to_csv(index=False).encode())
    return report


if __name__ == "__main__":
    output = run()
    print(json.dumps({"tested": output["tested"], "insufficient": output["insufficient"],
                      "passes": [r["symbol"] for r in output["results"] if r["passes"]],
                      "dollar": next((r for r in output["results"] if r["symbol"] == "DTWEXBGS"), None)}, allow_nan=False))
