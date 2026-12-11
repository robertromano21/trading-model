"""Replay pinned grid designs at the worker's normal Python entry point, recording independent ledger checks."""
import argparse
from collections import defaultdict
from functools import lru_cache
import json
import os
from pathlib import Path
import sys
import time
from unittest.mock import patch

from cross_market_snapshot import DEFAULT_OUT, STORES, readonly, sha, write_json


def sample(manifest):
    picks = defaultdict(list)
    for family in ("tsmom","meanrev","combined"):
        where = "from eligibility where family=? and grade='screen'"
        n = manifest.execute("select count(*) "+where,(family,)).fetchone()[0]
        if not n:
            continue
        for label,order,offset in [("leader","cagr desc,id",0),("median","cagr,id",n//2),("loser","cagr,id",0),
                                   ("fewest fills","fills,id",0)]:
            row = manifest.execute("select id "+where+" order by "+order+" limit 1 offset ?",(family,offset)).fetchone()
            picks[row[0]].append(label)
    for row in manifest.execute("select min(id),engine from eligibility where grade='screen' group by engine"):
        picks[row[0]].append("engine")
    for row in manifest.execute("select min(id),grade from eligibility where grade in ('invalid','failed') group by grade"):
        picks[row[0]].append(row[1])
    return picks


def replay(out, extra=()):
    os.environ["PRICES_DATA_DIR"] = str(out/"snapshot")
    os.environ["PRICES_INTRADAY_DB"] = str(out/"snapshot"/STORES["intraday"])
    import numpy as np
    import pandas as pd
    import market_data
    import portfolio_sim
    import quant_tools

    catalog = readonly(out/"snapshot"/STORES["catalog"])
    manifest = readonly(out/"eligibility.sqlite3")
    picks = sample(manifest)
    selection = out/"catalog-selection.json"
    if selection.exists():
        for id_ in json.loads(selection.read_text())["contributingIds"]:
            picks[id_].append("full catalog selection")
    for id_ in extra:
        picks[id_].append("requested replay")
    campaign = catalog.execute("select * from campaign").fetchone()
    runtime = sys.version.split()[0]
    dest = out/("replays-"+runtime)
    dest.mkdir(exist_ok=True)
    source = json.loads((out/"snapshot.json").read_text())
    stage = dict(wizard=True,research_stage="development",start=campaign["warmup"],evaluation_start=campaign["start"],
                 end=campaign["end"],development_cutoff=campaign["end"])
    _, origin = quant_tools._research_stage(stage)
    signature = [source["catalog"]["sha256"],source["prices"]["sha256"],origin["implementationSha256"],sha(Path(__file__))]
    load = market_data.load_panel

    @lru_cache(maxsize=12)
    def panel(start,end,tickers):
        return load(start,end,tickers=list(tickers),min_avg_dollar_volume=0,min_avg_price=0)

    def cached(start,end,tickers,**kwargs):
        return panel(start,end,tuple(tickers))

    for id_,strata in picks.items():
        path = dest/f"{id_}.json"
        if path.exists() and json.loads(path.read_text()).get("signature")==signature:
            continue
        row = catalog.execute("select * from trials where id=?",(id_,)).fetchone()
        if not row:
            raise ValueError(f"Unknown grid ID {id_}")
        design = json.loads(row["design"])
        saved = json.loads(row["report"] or "{}")
        captured = []
        native_sim = portfolio_sim.simulate

        def capture(panel, *args, **kwargs):
            result = native_sim(panel,*args,**{**kwargs,"record_cash_events":True})
            if not captured:
                captured.append((panel,result))
            return result

        start = time.perf_counter()
        record = {"id":id_,"strata":strata,"design":design,"signature":signature,"storedStatus":row["status"]}
        try:
            with patch.object(market_data,"load_panel",cached), patch.object(portfolio_sim,"simulate",capture):
                result = quant_tools.op_backtest({**stage,"family":design["family"],"params":design["params"],"tickers":design["tickers"],
                    "initial_equity":design["initialEquity"],"allocations":design["allocations"]})
            prices, sim = captured[0]
            decisions = sim.decisions
            fills = decisions[decisions.status=="filled"]
            cash = design["initialEquity"] - (fills.shares*fills.fill_price).sum() + decisions.loc[decisions.status=="booked","notional"].sum()
            quantities = fills.groupby("ticker").shares.sum()
            marked = sum(q*prices.close[t].dropna().iloc[-1] for t,q in quantities.items() if q)
            daily = sim.equity.loc[campaign["start"]:]
            growth = daily.iloc[-1]/design["initialEquity"]
            mdd = (daily/daily.cummax()-1).min()
            gaps = dict(cash=float(cash-sim.final_cash),equity=float(cash+marked-daily.iloc[-1]),
                        maxQuantity=float(max((abs(q-sim.final_positions.get(t,0)) for t,q in quantities.items()),default=0)))
            p = result["performance"]
            recorded = saved.get("performance",{})
            diffs = {k:(p[k]-recorded[k] if recorded.get(k) is not None else None) for k in ("cagr","totalReturn","maxDrawdown")}
            same = saved.get("provenance",{})
            equal_metrics = all(v is not None and abs(v)<1e-5 for v in diffs.values()) and len(fills)==row["fills"]
            correct_clock = bool((pd.to_datetime(fills.fill_date)>pd.to_datetime(fills.decision_date)).all())
            independent = abs(gaps["cash"])<.01 and abs(gaps["equity"])<.01 and gaps["maxQuantity"]<1e-9
            # Quantify ex-date eligibility bias in the recorded simulator without rewriting historical accounts.
            changes = fills.pivot_table(index="fill_date",columns="ticker",values="shares",aggfunc="sum").reindex(
                index=prices.dates,columns=prices.close.columns).fillna(0)
            ex_date_effect = float((changes * prices.dividends).sum().sum())
            record.update(fills=len(fills),perf=p,netDeltaFromStored=diffs,sameMetrics=equal_metrics,
                sameInput=same.get("dataVersion")==result["provenance"]["dataVersion"],
                sameEngine=same.get("implementationSha256")==result["provenance"]["implementationSha256"],
                independentGaps=gaps,independentLedger=independent,nextSessionTiming=correct_clock,
                reconstructedReturn=float(growth-1),reconstructedCagr=float(growth**(252/len(daily))-1),
                reconstructedDrawdown=float(mdd),exDateCashBias=ex_date_effect,
                trace=json.loads(fills.head(3).to_json(orient="records",date_format="iso")))
        except Exception as error:
            record["error"] = f"{type(error).__name__}: {error}"
        record["seconds"] = time.perf_counter()-start
        write_json(path,record)
        print(id_,record.get("sameMetrics"),record.get("independentLedger"),record.get("error",""),flush=True)
    catalog.close()
    manifest.close()


if __name__ == "__main__":
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--out",type=Path,default=DEFAULT_OUT)
    parser.add_argument("--id",type=int,action="append",default=[])
    opts=parser.parse_args()
    replay(opts.out.resolve(),opts.id)
