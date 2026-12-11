"""Publish compact, dated reference scores and grade the entire modeled options family on matched quarters."""
import argparse
from datetime import datetime, timezone
import json
from pathlib import Path
import sqlite3

import numpy as np
from scipy.stats import t
from cross_market_registry import canonical, digest
from cross_market_snapshot import DEFAULT_OUT,readonly,sha,write_json


def calendar_quarter(date):
    return int(date[:4])*4+(int(date[5:7])-1)//3


def run(out):
    snap=json.loads((out/"snapshot.json").read_text())
    marker=json.loads((out/"marker-audit.json").read_text())
    option=json.loads((out/"option-grid-summary.json").read_text())
    source=readonly(out/"option-grid-funded.sqlite3")
    target=Path(snap["catalog"]["source"]).resolve()
    db=sqlite3.connect(target.as_uri()+"?mode=rw",uri=True,timeout=240)
    info={"options":option["signature"],"markers":marker["batch"],"code":sha(Path(__file__)),"through":"2026-12-09"}
    batch=digest(info)
    try:
        db.execute("""create table if not exists research_signal_benchmarks(batch text primary key,
                     published text,through_day text,marker_batch text,reference text)""")
        db.execute("""create table if not exists research_option_scores(batch text,design text,n integer,
                     quarters_traded integer,mean_lift real,stress_lift real,low real,high real,primary key(batch,design))""")
        db.commit()
        # These are completed quarters after 2012; a quarter without a funded package earns the cash comparator.
        start=calendar_quarter("2013-01"); stop=calendar_quarter("2026-07")
        n=stop-start
        critical=t.ppf(1-.05/(2*option["total"]),n//4-1)
        positive=passing=0
        leaders=[]
        cursor=source.execute("select id,result from runs order by id")
        while block:=cursor.fetchmany(128):
            records=[]
            for id_,r in block:
                result=json.loads(r)
                pnl=np.zeros(n); stress=np.zeros(n); used=set()
                for f in result["trades"]:
                    k=calendar_quarter(f["exit"])-start
                    if k<0 or k>=n: continue
                    pnl[k]+=(f["pnl"]-f["matchedUnderlyingPnl"])/10000
                    stress[k]+=f["extraFriction"]/10000
                    used.add(k)
                mean=pnl.mean()
                center=pnl-mean
                var=np.dot(center,center)/n
                for lag in range(1,5):
                    var+=2*(1-lag/5)*np.dot(center[lag:],center[:-lag])/n
                radius=float(critical*np.sqrt(max(0,var)/n))
                stressed=float((pnl-stress).mean())
                lower=float(mean-radius)
                positive+=int(mean>0)
                passing+=int(len(used)>=20 and lower>0 and stressed>0)
                if len(used)>=20: leaders.append((lower,id_,float(mean),stressed,len(used)))
                records.append((batch,id_,n,len(used),float(mean),stressed,lower,float(mean+radius)))
            with db: db.executemany("insert or ignore into research_option_scores values(?,?,?,?,?,?,?,?)",records)
        count=db.execute("select count(*) from research_option_scores where batch=?",(batch,)).fetchone()[0]
        if count!=option["total"]: raise ValueError("Option benchmark import incomplete")
        reference={"method":"Archived regular-session filled buys vs cash and reductions vs continuing to hold. SPY prior completed 21-session price return sets up/down context. One observation per market date. Research baseline only.",
                   "horizons":marker["horizons"],"groups":marker["groups"],"source":marker["batch"]}
        published=datetime.now(timezone.utc).isoformat()
        with db: db.execute("insert or ignore into research_signal_benchmarks values(?,?,?,?,?)",
                            (batch,published,info["through"],marker["batch"],canonical(reference)))
        published=db.execute("select published from research_signal_benchmarks where batch=?",(batch,)).fetchone()[0]
        write_json(out/"benchmark-review.json",{"batch":batch,"published":published,"optionDesigns":count,"completeQuarters":n,
            "positiveMatchedLift":positive,"positiveAdjustedLowerAndStress":passing,"leadersByAdjustedLowerBound":sorted(leaders,reverse=True)[:5],
            "optionMethod":"Quarterly incremental realized P&L versus the same funded stock leg or cash divided by original $10,000. Includes zero-position quarters. Four-lag Bartlett HAC; t critical with complete years minus one degrees of freedom, Bonferroni across all 14,112 configurations. At least 20 invested quarters required for a positive screen. Model prices and quarterly marks preclude real executable confidence.",
            "markerCoverageThrough":info["through"]})
        print("Verified",count,"option scores;",passing,"passed the modeled statistical screen")
    finally: source.close(); db.close()


if __name__=="__main__":
    p=argparse.ArgumentParser(description=__doc__)
    p.add_argument("--out",type=Path,default=DEFAULT_OUT)
    run(p.parse_args().out.resolve())
