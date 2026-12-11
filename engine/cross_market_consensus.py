"""Test whether recurring, distinct original buy and sell markers can guide a funded portfolio."""
import argparse
from collections import defaultdict
from itertools import product
import base64
import json
import os
from pathlib import Path
import sqlite3
import zlib

import numpy as np
import pandas as pd
from scipy.stats import t
from cross_market_registry import canonical, digest
from cross_market_snapshot import DEFAULT_OUT, ROOT, STORES, readonly, sha, write_json
from condition_journal import packet


PLAN={"entry":[.05,.15,.30],"exit":[.05,.15],"capital":10000,"gross":.75,"perName":.25,
      "clock":"At each original campaign close, one vote per distinct long/flat history through that date for each symbol. Count transitions. Enter when entry share crosses the threshold and exceeds exit share. Close on the exit threshold. Rank eligible holdings by current net entry share, retain at most three. Orders use the next regular open.",
      "comparison":"Equal weights across original assets at 75% gross, and cash. Fixed first 126 evaluation sessions for discovery, remaining sessions for retrospective evaluation. Whole shares, native Schwab cost model. No parameter changes on evaluation data.",
      "horizons":[1,5,21,63,252]}


def votes(histories):
    # A rule that only separates from another in the future cannot receive an extra vote today.
    states=np.asarray(histories,dtype=bool)
    groups=states[:,0].astype(int)
    result=np.zeros((states.shape[1],3))
    for i in range(1,states.shape[1]):
        _,first,groups=np.unique(groups*2+states[:,i],return_index=True,return_inverse=True)
        before=states[first,i-1]; after=states[first,i]
        result[i]=(np.mean(after & ~before),np.mean(before & ~after),np.mean(after))
    return result


def run(out,register):
    os.environ["PRICES_DATA_DIR"]=str(out/"snapshot")
    from market_data import load_panel
    from portfolio_sim import simulate
    from costs import CostModel
    class DoubleCosts(CostModel):
        def cost_bps(self,*args,**kwargs):
            return 2*super().cost_bps(*args,**kwargs)
    manifest=json.loads((out/"snapshot.json").read_text())
    info=json.loads((out/"grid-signals.json").read_text())
    source=readonly(out/"grid-signals.sqlite3")
    batch=info["batch"]
    source.execute("attach database ? as eligibility",((out/"eligibility.sqlite3").resolve().as_uri()+"?mode=ro",))
    by_symbol=defaultdict(set)
    common_dates=None
    for basket,encoded_dates,encoded_names in source.execute("select basket,dates,tickers from grid_signal_calendars where batch=?",(batch,)):
        dates=json.loads(encoded_dates); names=json.loads(encoded_names)
        if common_dates is not None and common_dates!=dates: raise ValueError("Grid clocks differ")
        common_dates=dates
        paths=source.execute("""select p.data from grid_signal_paths p where p.hash in
          (select distinct d.path from grid_signal_designs d join eligibility.verified_eligibility e on e.id=d.trial
           where d.batch=? and d.basket=? and e.verified='screen')""",(batch,basket))
        n=len(names)*len(dates)
        for (blob,) in paths:
            raw=zlib.decompress(blob)
            long=np.unpackbits(np.frombuffer(raw[2*n:],dtype=np.uint8),count=n).reshape(len(dates),len(names))
            for j,name in enumerate(names): by_symbol[name].add(np.packbits(long[:,j]).tobytes())
    source.close()
    dates=pd.DatetimeIndex(common_dates); names=sorted(by_symbol)
    # Longer warm-up supplies the native execution cost estimator with trailing volume and volatility.
    panel=load_panel(start="2024-11-26",end=str(dates[-1].date()),tickers=names,min_avg_price=0,min_avg_dollar_volume=0,
                     database=out/"snapshot"/STORES["prices"])
    if not dates.equals(panel.dates[panel.dates>=dates[0]]): raise ValueError("Execution calendar differs")
    cube=np.stack([votes([np.unpackbits(np.frombuffer(b,dtype="u1"),count=len(dates)) for b in sorted(by_symbol[s])])
                   for s in names],axis=1)
    controls={"equal":np.full(cube.shape[:2],.75/len(names))}
    cut=dates[126]
    curves={}; designs={}; journals={}
    for entry,exit_ in product(PLAN["entry"],PLAN["exit"]):
        active=np.zeros(len(names),bool)
        weights=np.zeros(cube.shape[:2])
        for i,(buys,sells,_) in enumerate(cube.transpose(0,2,1)):
            active=(active | ((buys>=entry)&(buys>sells))) & (sells<exit_)
            order=np.flatnonzero(active)
            order=order[np.argsort(-(buys-sells)[order],kind="stable")[:3]]
            weights[i,order]=.25
        controls[f"e{int(entry*100)}-x{int(exit_*100)}"]=weights
    for name,w in controls.items():
        targets=pd.DataFrame(w,index=dates,columns=names).reindex(index=panel.dates,columns=panel.close.columns).fillna(0)
        book=simulate(panel,targets,cost_model=CostModel.for_broker("schwab"),initial_equity=10000,whole_shares=True,
                      start=dates[0],record_cash_events=True)
        stress=simulate(panel,targets,cost_model=DoubleCosts.for_broker("schwab"),initial_equity=10000,
                        whole_shares=True,start=dates[0])
        returns=book.equity.pct_change().dropna()
        evals=returns.loc[returns.index>cut]
        curves[name]=evals
        journal=packet(panel,targets,None,book,dates[0],names)
        journals[name]=base64.b64decode(journal["payload"])
        fills=book.decisions.loc[book.decisions.status.eq("filled")].copy()
        income_bias=sum(f.shares*panel.dividends.at[pd.Timestamp(f.fill_date),f.ticker] for f in fills.itertuples())
        designs[name]={"trainNet":float((1+returns.loc[:cut]).prod()-1),"testNet":float((1+evals).prod()-1),
                       "testNetDoubleCosts":float(stress.equity.iloc[-1]/stress.equity.at[cut]-1),
                       "testDrawdown":float((book.equity.loc[cut:]/book.equity.loc[cut:].cummax()-1).min()),
                       "fills":len(fills),"testSessions":len(evals),"journal":journal["sha256"],"exDateEntitlementSensitivityDollars":float(income_bias),
                       "horizons":{},"forwardEligible":False}
    for name,v in designs.items():
        series=curves[name]
        for h in PLAN["horizons"]:
            n=len(series)//h
            def groups(x): return np.expm1(np.log1p(x[:n*h]).reshape(n,h).sum(axis=1))
            lifts=groups(series.to_numpy())-groups(curves["equal"].to_numpy()) if n else np.array([])
            ci=None
            if n>=20:
                # Use separated blocks for short-horizon dependence. Adjust for all six portfolios and five horizons.
                width=max(h,5)
                xs=[float(lifts[i:i+width//h].mean()) for i in range(0,n-width//h+1,2*(width//h))]
                if len(xs)>=20:
                    delta=t.ppf(1-.05/60,len(xs)-1)*np.std(xs,ddof=1)/np.sqrt(len(xs))
                    ci=[float(np.mean(xs)-delta),float(np.mean(xs)+delta)]
            v["horizons"][h]={"disjointWindows":n,"meanLiftVsEqual":float(lifts.mean()) if n else None,"simultaneous95":ci}
    spec={"gridBatch":batch,"prices":manifest["prices"]["sha256"],"plan":PLAN,"code":sha(Path(__file__)),
          "native":{p:sha(ROOT/"engine"/p) for p in ("condition_journal.py","portfolio_sim.py","costs.py","market_data.py")}}
    key=digest(spec)
    train_choice=max((v for v in designs if v!="equal"),key=lambda v:designs[v]["trainNet"])
    report={"batch":key,"plan":PLAN,"firstDecision":common_dates[0],"trainingEnd":str(cut.date()),"last":common_dates[-1],
            "selectedByTrainingReturn":train_choice,
            "distinctSymbolPaths":{s:len(x) for s,x in by_symbol.items()},"results":designs,"status":"retrospective discovery",
            "limitation":"Repeated original market dates, dependence between tickers, and the native ex-date convention limit the inference. These rules have no independent prospective evaluation."}
    if register:
        path=Path(manifest["catalog"]["source"])
        db=sqlite3.connect(path.as_uri()+"?mode=rw",uri=True,timeout=240)
        try:
            with db:
                db.execute("create table if not exists research_condition_journals(batch text,design text,digest text,data blob,primary key(batch,design))")
                db.execute("insert or ignore into research_batches(id,provenance) values(?,?)",(key,canonical(spec)))
                for name,result in designs.items():
                    id_="xm.v1.native-consensus."+name
                    db.execute("insert or ignore into research_designs values(?,?,?)",(id_,"original marker combinations",canonical({"rule":name,"plan":PLAN})))
                    db.execute("insert or ignore into research_evaluations values(?,?,?,?,?)",(id_,key,"marker-consensus.json","control" if name=="equal" else "development",canonical(result)))
                    db.execute("insert or ignore into research_condition_journals values(?,?,?,?)",(key,id_,result["journal"],journals[name]))
                if db.execute("select count(*) from research_condition_journals where batch=?",(key,)).fetchone()[0]!=len(designs): raise ValueError("Incomplete consensus registration")
        finally: db.close()
    write_json(out/"marker-consensus.json",report)
    print("Evaluated",len(designs),"marker portfolios",flush=True)


if __name__=="__main__":
    p=argparse.ArgumentParser(description=__doc__)
    p.add_argument("--out",type=Path,default=DEFAULT_OUT)
    p.add_argument("--register",action="store_true")
    a=p.parse_args()
    run(a.out.resolve(),a.register)
