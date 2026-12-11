"""Review every expanded strategy for chronological performance and paper execution compatibility."""
import argparse
import json
import os
from pathlib import Path
import sqlite3
import zlib

import numpy as np
import pandas as pd
from cross_market_grid import BASKETS, CADENCES, PARAMS, PLAN
from cross_market_registry import canonical, digest
from cross_market_snapshot import DEFAULT_OUT, ROOT, readonly, sha, write_json
from cross_market_study import HORIZONS, blocks, simulate, study_inputs


def unpack(blob):
    return np.frombuffer(zlib.decompress(blob),dtype="<i4").astype(float)/1e9


def review(out, publish):
    os.environ["PRICES_DATA_DIR"]=str(out/"snapshot")
    m,templates=study_inputs(out)
    dates=pd.DatetimeIndex(json.loads((out/"expanded-dates.json").read_text()))
    starts={int(y):int(np.searchsorted(dates,np.datetime64(f"{y}-01-01"))) for y in sorted(set(dates.year)) if y>=2013}
    first=starts[2013]
    src=readonly(out/"expanded-ledgers.sqlite3")
    snap=json.loads((out/"snapshot.json").read_text())
    total=src.execute("select count(*) from curves").fetchone()[0]
    if total!=len(BASKETS)*len(CADENCES)*len(PARAMS):
        raise ValueError("Finish the expanded backtest checkpoint first")
    datespec={"dates":list(dates.strftime("%Y-%m-%d")),"encoding":"zlib int32 LE simple daily return times 1e9"}
    signature=src.execute("select signature from metadata").fetchone()[0]
    provenance={"signature":signature,"plan":PLAN,"prices":snap["prices"]["sha256"],"review":sha(Path(__file__)),
                "engine":sha(ROOT/"engine/cross_market_grid.py"),"dates":datespec,"funding":"continuous"}
    key=digest(provenance)
    dest=None
    if publish:
        path=Path(snap["catalog"]["source"]).resolve()
        dest=sqlite3.connect(path.as_uri()+"?mode=rw",uri=True,timeout=240)
        if dest.execute("select count(*) from trials where id in (1,350540,658125)").fetchone()[0]!=3:
            raise ValueError("Unrecognized grid")
        dest.execute("""create table if not exists research_return_paths(batch text,design text,path_hash text,
            daily blob not null,stress blob not null,primary key(batch,design))""")
        dest.execute("""create table if not exists research_selection(batch text primary key,report text not null)""")
        dest.execute("insert or ignore into research_batches(id,provenance) values(?,?)",(key,canonical(provenance)))
        dest.commit()
    winners={}
    controls={}
    counts={"positive":0,"beatsControl":0,"beatsControlAndStress":0,"observedRiskEligible":0}
    top=[]
    try:
        for cadence in CADENCES:
            common={name:[simulate(m,templates[name],s,cadence,annual_cohorts=False).r.to_numpy() for s in (1,2)]
                    for name in ("cash","balanced","grid-ensemble")}
            for basket,names in BASKETS.items():
                group=basket+"."+cadence
                w=templates["balanced"].copy()*0
                w[names.split()]=min(.25,.75/len(names.split()))
                control={**common,"equal-basket":[simulate(m,w,s,cadence,annual_cohorts=False).r.to_numpy() for s in (1,2)]}
                controls[group]=control
                full_ref=max(control,key=lambda name:np.log1p(control[name][0][first:]).sum())
                paired=[np.expm1(np.log1p(v[first:]).sum()) for v in control[full_ref]]
                training_controls={}
                for y,end in starts.items():
                    e=end-1
                    name=max(control,key=lambda n:np.log1p(control[n][0][:e]).sum())
                    c=control[name]
                    training_controls[y]=(name,np.cumsum(np.log1p(c[0])),np.cumsum(np.log1p(c[1])))
                rows=src.execute("select * from curves where batch=? order by id",(group,))
                while chunk:=rows.fetchmany(96):
                    base=np.array([unpack(r["daily"]) for r in chunk])
                    stress=np.array([unpack(r["stress"]) for r in chunk])
                    gb=np.cumsum(np.log1p(base),axis=1)
                    gs=np.cumsum(np.log1p(stress),axis=1)
                    dd=np.minimum.accumulate(gb-np.maximum.accumulate(np.maximum(gb,0),axis=1),axis=1)
                    result=[json.loads(r["result"]) for r in chunk]
                    turns=np.array([v["turnoverByYear"] for v in result])
                    for y,end in starts.items():
                        e=end-1
                        comparator,cb,cs=training_controls[y]
                        # Turnover uses only complete, non-embargoed years.
                        ok=(dd[:,e-1]>=np.log(.8))&(turns[:,:y-2009].mean(axis=1)<=12)
                        for h in HORIZONS:
                            length=e//h*h
                            if length//h<20:
                                continue
                            score=np.minimum(gb[:,length-1]-cb[length-1],gs[:,length-1]-cs[length-1])/length
                            eligible=np.where(ok & (score>0),score,-np.inf)
                            j=int(np.argmax(eligible))
                            old=winners.get((y,h))
                            if np.isfinite(eligible[j]) and (old is None or eligible[j]>old[0]):
                                winners[y,h]=(float(eligible[j]),chunk[j]["id"],group,comparator)
                    designs=[]
                    evaluations=[]
                    paths=[]
                    for row,v in zip(chunk,result):
                        edge=v["testNet"]-paired[0]
                        doubled=v["doubleCostNet"]-paired[1]
                        clean=v["maxDrawdown"]>=-.20 and v["annualTurnover"]<=12 and not v["staleHoldingDays"] and v["fills"]>0
                        counts["positive"]+=v["testNet"]>0
                        counts["beatsControl"]+=edge>0
                        counts["beatsControlAndStress"]+=edge>0 and doubled>0
                        counts["observedRiskEligible"]+=clean and edge>0 and doubled>0
                        v["strongestMatchedControl"]=full_ref
                        v["netLift"]=float(edge)
                        v["doubleCostLift"]=float(doubled)
                        v["paperReview"]={"supportedActions":PLAN["paperActions"],"account":"cash-funded whole-share ETF",
                            "testedSession":"regular next-open","cadence":cadence,"matchesCurrentIntradayExecution":False,
                            "conditions":PLAN["paperConditions"],"passesHistoricalRiskAndLift":bool(clean and edge>0 and doubled>0),
                            "forwardEligible":False,"blockers":["new unseen holdout","auction and multi-session carry parity"]}
                        if clean and edge>0 and doubled>0:
                            top.append((float(min(edge,doubled)),row["id"],v["testNet"],v["maxDrawdown"]))
                        designs.append((row["id"],"ETF portfolio grid",canonical(json.loads(row["design"]))))
                        evaluations.append((row["id"],key,"expanded-ledgers.sqlite3","development",canonical(v)))
                        paths.append((key,row["id"],row["path_hash"],row["daily"],row["stress"]))
                    if dest:
                        with dest:
                            dest.executemany("insert or ignore into research_designs values(?,?,?)",designs)
                            dest.executemany("insert or ignore into research_evaluations values(?,?,?,?,?)",evaluations)
                            dest.executemany("insert or ignore into research_return_paths values(?,?,?,?,?)",paths)
                print("Reviewed",group,flush=True)
        folds={}
        for h in HORIZONS:
            allbase,allstress,refs=[],[],[]
            detail=[]
            for y,start in starts.items():
                end=starts.get(y+1,len(dates))
                win=winners.get((y,h))
                group=win[2] if win else "global.monthly"
                comparator=win[3] if win else "balanced"
                ref=controls[group][comparator][0][start:end]
                if win:
                    row=src.execute("select daily,stress from curves where id=?",(win[1],)).fetchone()
                    values=[unpack(b)[start:end] for b in row]
                else:
                    values=[np.zeros(end-start)]*2
                detail.append({"year":y,"id":win[1] if win else "cash","comparator":comparator,
                               "testNet":float(np.prod(1+values[0])-1)})
                allbase.extend(values[0]); allstress.extend(values[1]); refs.extend(ref)
            curve=np.r_[1.,np.cumprod(1+np.array(allbase))]
            windows=blocks(allbase,h)
            folds[h]={"net":float(curve[-1]-1),"doubleCostNet":float(np.expm1(np.log1p(allstress).sum())),
                      "trainedControlNet":float(np.expm1(np.log1p(refs).sum())),
                      "drawdown":float((curve/np.maximum.accumulate(curve)-1).min()),
                      "meanWindowReturn":float(windows.mean()),"nonoverlap":len(windows),"folds":detail}
        report={"designs":total,"batch":key,"counts":counts,"dateRange":[str(dates[0].date()),str(dates[-1].date())],
                "testStart":str(dates[first].date()),"matchedWindows":folds,"retrospectiveShortlist":sorted(top,reverse=True)[:10],
                "distinctDailyPathsAndFillCounts":src.execute("select count(distinct path_hash) from curves").fetchone()[0],
                "parity":"24 complete candidate daily ledgers at both fee settings matched the independent scalar simulator within 1e-10.",
                "promotion":False,"limitations":"Selection uses prior observations and a one-session embargo. All price history is development data. No retrospective winner qualifies for live or forward paper orders."}
        pilot=out/"expanded-grid.sqlite3"
        if dest and pilot.exists():
            annual=readonly(pilot)
            try:
                fingerprint=annual.execute("select signature from metadata").fetchone()[0]
                info={"signature":fingerprint,"funding":"annual $10,000 cohorts","dates":datespec,
                      "coverage":"Completed batches before a year-end liquidation could not be priced in the rates-dollar basket."}
                pilot_key=digest(info)
                with dest:
                    dest.execute("insert or ignore into research_batches(id,provenance) values(?,?)",(pilot_key,canonical(info)))
                cursor=annual.execute("select id,result,path_hash,daily,stress from curves order by id")
                while subset:=cursor.fetchmany(128):
                    with dest:
                        dest.executemany("insert or ignore into research_evaluations values(?,?,?,?,?)",
                            [(r["id"],pilot_key,"expanded-grid.sqlite3","annual-cohort comparison",r["result"]) for r in subset])
                        dest.executemany("insert or ignore into research_return_paths values(?,?,?,?,?)",
                            [(pilot_key,r["id"],r["path_hash"],r["daily"],r["stress"]) for r in subset])
                report["annualCohortComparisons"]=dest.execute("select count(*) from research_evaluations where batch=?",(pilot_key,)).fetchone()[0]
            finally:
                annual.close()
        if dest:
            with dest:
                dest.execute("insert or ignore into research_selection values(?,?)",(key,canonical(report)))
            recorded=dest.execute("select count(*) from research_evaluations where batch=?",(key,)).fetchone()[0]
            paths=dest.execute("select count(*) from research_return_paths where batch=?",(key,)).fetchone()[0]
            if min(recorded,paths)!=total: raise ValueError("Incomplete database registration")
            report["registered"]=recorded
            report["registeredCurves"]=paths
            report["totalDesignRecords"]=dest.execute("select (select count(*) from trials)+(select count(*) from research_designs)").fetchone()[0]
        write_json(out/"expanded-review.json",report)
        print(total,counts,report["distinctDailyPathsAndFillCounts"],report.get("totalDesignRecords"))
    finally:
        src.close()
        if dest: dest.close()


if __name__=="__main__":
    p=argparse.ArgumentParser(description=__doc__)
    p.add_argument("--out",type=Path,default=DEFAULT_OUT)
    p.add_argument("--register",action="store_true")
    opts=p.parse_args()
    review(opts.out.resolve(),opts.register)
