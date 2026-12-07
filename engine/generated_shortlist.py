"""Freeze a deduplicated shortlist from saved daily-bar development backtests."""

import argparse
from contextlib import closing
from datetime import datetime, timezone
from functools import lru_cache
import hashlib
import json
import os
from pathlib import Path
import sqlite3
import sys


def json_digest(value):
    return hashlib.sha256(json.dumps(value, separators=(",", ":"), allow_nan=False).encode()).hexdigest()


def read_candidates(database, limit, include):
    with closing(sqlite3.connect(database.resolve().as_uri() + "?mode=ro", uri=True, timeout=15)) as db:
        db.row_factory = sqlite3.Row
        db.execute("BEGIN")
        campaign = dict(db.execute("SELECT start,end,warmup FROM campaign WHERE id=1").fetchone())
        criteria = "FROM trials WHERE status='complete' AND cagr IS NOT NULL AND fills>0"
        columns = "SELECT id,design,report,cagr "
        order = " ORDER BY cagr DESC,id"
        rows = db.execute(columns + criteria + order + " LIMIT ?", (limit,)).fetchall()
        ranked_count = len(rows)
        for family in ("tsmom", "meanrev"):
            rows.extend(db.execute(columns + criteria + " AND json_extract(design,'$.family')=?" + order + " LIMIT 1", (family,)))
        for trial_id in include:
            row = db.execute(columns + criteria + " AND id=?", (trial_id,)).fetchone()
            if row is None:
                raise ValueError(f"Trial #{trial_id} has no eligible saved development result")
            rows.append(row)
    return campaign, ranked_count, sorted({row["id"]: row for row in rows}.values(), key=lambda row: (-row["cagr"], row["id"]))


def replay_candidates(campaign, rows):
    import numpy as np
    import pandas as pd
    import research
    from costs import CostModel
    from metrics import summarize
    from portfolio_sim import simulate
    from quant_tools import _panel_for_family, _research_stage, _strategy_params, clean
    from report_provenance import frame_version

    eval_start = pd.Timestamp(campaign["start"])
    _research_stage({"wizard": True, "research_stage": "development", "start": campaign["warmup"],
                     "evaluation_start": campaign["start"], "end": campaign["end"], "development_cutoff": campaign["end"]})

    @lru_cache(maxsize=16)
    def prices(tickers):
        panel, _ = _panel_for_family("tsmom", {"wizard": True, "tickers": list(tickers),
                                             "start": campaign["warmup"], "end": campaign["end"]})
        fields = {name: getattr(panel, name) for name in ("open", "close", "high", "low", "volume", "dividends", "masked_returns")
                  if getattr(panel, name, None) is not None}
        return panel, frame_version(fields)

    groups, excluded = {}, []
    for row in rows:
        trial_id = row["id"]
        design, saved = json.loads(row["design"]), json.loads(row["report"])
        try:
            tickers = tuple(sorted(design["tickers"]))
            panel, data_version = prices(tickers)
            if data_version != saved["provenance"]["dataVersion"]:
                raise ValueError("Price-data fingerprint differs from the saved development result")
            history = panel.dates[panel.dates < eval_start]
            if len(history) < research.WARMUP:
                raise ValueError("Incomplete development warm-up")
            strategy = research.make_strategy(design["family"], _strategy_params(design["family"], design["params"]))
            weights = strategy.target_weights(panel)
            weights.loc[:, ~weights.columns.isin(tickers)] = 0
            if design.get("allocations"):
                weights = weights.gt(0).mul(pd.Series(design["allocations"]).reindex(weights.columns).fillna(0), axis=1)
            result = simulate(panel, weights, strategy.stops(panel), sleeve_of=getattr(strategy, "sleeve_of", None), start=history[-1],
                              initial_equity=design["initialEquity"], whole_shares=True, cost_model=CostModel.for_broker("schwab"))
            performance = summarize(result, eval_start)["performance"]
            original = saved["performance"]
            # Compare at the same precision as the backtest CLI that wrote the saved report.
            comparable = clean(performance)
            for field in ("start", "end", "sessions", "cagr", "totalReturn", "maxDrawdown", "sharpe"):
                if comparable.get(field) != original.get(field):
                    raise ValueError(f"Saved and replayed {field} differ")
            fills = result.decisions[result.decisions.status.eq("filled")]
            if len(fills) != saved["fillCount"] or fills.fill_date.isna().any():
                raise ValueError("Saved and replayed fills differ")
            trades = sorted((str(fill.fill_date), fill.ticker, fill.action, round(float(fill.shares), 8),
                             round(float(fill.fill_price), 8), round(float(fill.cost_bps), 8)) for fill in fills.itertuples(index=False))
            equity = [(day.date().isoformat(), round(float(value), 8)) for day, value in result.equity.loc[eval_start:].items()]
            behavior = json_digest([trades, equity])
            if behavior in groups:
                groups[behavior]["equivalentTrials"].append(trial_id)
            else:
                groups[behavior] = {"trial": trial_id, "equivalentTrials": [], "behaviorSha256": behavior, "design": design,
                                    "netCagr": performance["cagr"], "maxDrawdown": performance["maxDrawdown"],
                                    "sharpe": comparable["sharpe"], "fills": len(fills), "dataVersion": data_version,
                                    "savedImplementation": saved["provenance"]["implementationSha256"]}
        except (ValueError, KeyError, RuntimeError) as error:
            excluded.append({"trial": trial_id, "reason": str(error)})
    return list(groups.values()), excluded, {"python": sys.version.split()[0], "numpy": np.__version__, "pandas": pd.__version__}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--data-dir", required=True, type=Path)
    parser.add_argument("--output", required=True, type=Path, help="New manifest path. Existing files are preserved.")
    parser.add_argument("--top", default=100, type=int)
    parser.add_argument("--include", nargs="*", default=[], type=int)
    args = parser.parse_args()
    if not 1 <= args.top <= 1000:
        parser.error("--top must be between 1 and 1000")
    data_dir = args.data_dir.resolve(strict=True)
    os.environ["PRICES_DATA_DIR"] = str(data_dir)
    database = data_dir / "Research" / "experiments" / "strategy-search-v1.sqlite3"
    campaign, ranked_count, rows = read_candidates(database, args.top, args.include)
    groups, excluded, runtime = replay_candidates(campaign, rows)
    if not groups:
        raise SystemExit(f"No candidate reproduced its saved results: {json.dumps(excluded[:5])}")
    manifest = {
        "createdAt": datetime.now(timezone.utc).isoformat(), "stage": "development", "campaign": campaign,
        "source": str(database), "selection": "Top net CAGR, plus standalone momentum and mean-reversion leaders and explicitly included trials",
        "deduplication": "Untruncated executed fills and every development-day equity mark, rounded to eight decimal places",
        "rankedTrials": ranked_count, "sampledTrials": len(rows), "distinctBehaviors": len(groups),
        "duplicateTrials": sum(len(group["equivalentTrials"]) for group in groups), "excluded": excluded,
        "spyReturn": json.loads(rows[0]["report"])["benchmark"]["totalReturn"], "replayRuntime": runtime,
        "shortlist": groups,
    }
    with args.output.open("x", encoding="utf-8") as output:
        json.dump(manifest, output, indent=2, allow_nan=False)
        output.write("\n")
    print(json.dumps({key: manifest[key] for key in ("rankedTrials", "sampledTrials", "distinctBehaviors", "duplicateTrials", "excluded")}))


if __name__ == "__main__":
    main()
