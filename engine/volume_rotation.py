"""Test whether unusually heavy up days in stock or Treasury ETFs precede weakness in the other."""

import json

import pandas as pd
from statsmodels.stats.multitest import multipletests

from fetch_and_model import DATA_DIR, write_atomically
from macro_calculus import evidence
from market_data import load_panel

PAIRS = [("TLT", "SPY"), ("IEF", "SPY"), ("SPY", "TLT"), ("SPY", "IEF"), ("QQQ", "TLT")]
HORIZONS = (5, 20, 63)
VOLUME_MULTIPLE = 2.0
REPORT = DATA_DIR / "Research" / "volume_rotation.json"


def outcomes(panel, source, target, horizon, start, end):
    f = pd.DataFrame({
        "sourceMove": panel.close[source].pct_change(fill_method=None),
        "volumeRatio": panel.volume[source] / panel.volume[source].shift().rolling(20).median(),
        "closePosition": (panel.close[source] - panel.low[source]) / (panel.high[source] - panel.low[source]),
        "targetTrend": panel.close[target] / panel.close[target].rolling(200).mean() - 1,
        "nextReturn": panel.open[target].shift(-horizon - 1) / panel.open[target].shift(-1) - 1,
        "nextLow": panel.low[target].rolling(horizon).min().shift(-horizon) / panel.open[target].shift(-1) - 1,
    }).dropna()
    f = f.loc[start:end].copy()
    f["targetUp"] = f.targetTrend > 0
    f["step"] = range(len(f))
    up = f[(f.sourceMove > 0) & (f.closePosition >= 0.65)]
    events = up[up.volumeRatio >= VOLUME_MULTIPLE]
    normal = up[up.volumeRatio.between(0.75, 1.25)]
    selected, last = [], -horizon
    for day, event in events.iterrows():
        if event.step - last < horizon:
            continue
        candidates = normal[(normal.index.year == day.year) & (normal.targetUp == event.targetUp)]
        candidates = candidates[(candidates.step - event.step).abs() >= horizon]
        if len(candidates) < 3:
            continue
        distance = (candidates.sourceMove - event.sourceMove).abs() + 0.25 * (candidates.targetTrend - event.targetTrend).abs()
        controls = candidates.loc[distance.nsmallest(3).index]
        selected.append({"date": day.date().isoformat(), "volumeRatio": event.volumeRatio,
                         "sourceMove": event.sourceMove, "targetReturn": event.nextReturn,
                         "targetLow": event.nextLow, "controlReturn": controls.nextReturn.mean(),
                         "controlBearRate": (controls.nextLow <= -0.20).mean(),
                         "controlDates": "|".join(d.date().isoformat() for d in controls.index)})
        last = event.step
    return selected


def run():
    symbols = sorted(set(sum(([a, b] for a, b in PAIRS), [])))
    panel = load_panel(start="2014-01-01", tickers=symbols, min_avg_dollar_volume=0, min_avg_price=0)
    pairs, events = [], []
    for source, target in PAIRS:
        if source not in panel.close or target not in panel.close:
            continue
        for label, start, end in (("Full", "2015-01-01", None), ("Since 2022", "2022-01-01", None)):
            for horizon in HORIZONS:
                rows = outcomes(panel, source, target, horizon, start, end)
                if not rows:
                    continue
                comparison = pd.DataFrame(rows)
                gain = comparison.controlReturn - comparison.targetReturn
                interval, p = evidence(gain) if len(rows) >= 8 else (None, None)
                key = {"from": source, "to": target, "sample": label, "horizon": horizon}
                pairs.append({**key, "events": len(rows), "meanReturn": float(comparison.targetReturn.mean()),
                              "matchedReturn": float(comparison.controlReturn.mean()), "weaknessCI": interval, "p": p,
                              "negativeRate": float((comparison.targetReturn < 0).mean()),
                              "bearRate": float((comparison.targetLow <= -0.20).mean()),
                              "matchedBearRate": float(comparison.controlBearRate.mean())})
                events.extend({**key, **row} for row in rows)
    scored = [r for r in pairs if r["p"] is not None]
    if scored:
        corrected = multipletests([r["p"] for r in scored], method="holm")[1]
        for r, p in zip(scored, corrected):
            r["holmP"] = float(p)
            r["passes"] = bool(p < 0.05 and r["weaknessCI"][0] > 0)
    report = {"end": panel.dates[-1].date().isoformat(), "volumeMultiple": VOLUME_MULTIPLE, "results": pairs}
    write_atomically(REPORT, json.dumps(report, allow_nan=False).encode())
    write_atomically(REPORT.with_suffix(".csv"), pd.DataFrame(pairs).to_csv(index=False).encode())
    write_atomically(REPORT.with_name("volume_rotation_events.csv"), pd.DataFrame(events).to_csv(index=False).encode())
    return report


if __name__ == "__main__":
    report = run()
    print(json.dumps([row for row in report["results"] if row["sample"] == "Full" and row["horizon"] == 20], allow_nan=False))
