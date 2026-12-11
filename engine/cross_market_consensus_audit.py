"""Measure selection uncertainty from the seven finalized portfolio ledgers on identical dates."""
import argparse
import hashlib
import json
from pathlib import Path
import sqlite3
import zlib

import numpy as np

from cross_market_registry import canonical, digest
from cross_market_snapshot import DEFAULT_OUT, sha, write_json


def intervals(spreads, length, seed, repetitions=20000):
    days, policies=spreads.shape
    rng=np.random.default_rng(seed)
    estimates=np.empty((repetitions,policies))
    # Each bootstrap calendar is shared across portfolios and their comparator.
    offsets=np.arange(length)
    blocks=(days+length-1)//length
    for start in range(0,repetitions,400):
        stop=min(start+400,repetitions)
        anchors=rng.integers(days,size=(stop-start,blocks,1))
        index=((anchors+offsets)%days).reshape(stop-start,-1)[:,:days]
        estimates[start:stop]=spreads[index].mean(axis=1)
    mean=spreads.mean(axis=0)
    se=estimates.std(axis=0,ddof=1)
    z=np.divide(estimates-mean,se,out=np.zeros_like(estimates),where=se>0)
    # Allocate the familywise error across the three block lengths as well as all six rules.
    critical=float(np.quantile(abs(z).max(axis=1),1-.05/3,method="higher"))
    return np.stack((mean-critical*se,mean+critical*se),axis=1)


def run(out):
    source=json.loads((out/"marker-consensus.json").read_text())
    manifest=json.loads((out/"snapshot.json").read_text())
    path=Path(manifest["catalog"]["source"])
    db=sqlite3.connect(path.as_uri()+"?mode=rw",uri=True,timeout=240)
    try:
        results={}
        calendar=None
        for name,result in source["results"].items():
            row=db.execute("select digest,data from research_condition_journals where batch=? and design=?",
                           (source["batch"],"xm.v1.native-consensus."+name)).fetchone()
            if not row or hashlib.sha256(row[1]).hexdigest()!=result["journal"] or row[0]!=result["journal"]:
                raise ValueError(f"Unmatched consensus journal for {name}")
            journal=json.loads(zlib.decompress(row[1]))
            if calendar is None: calendar=journal["dates"]
            if journal["dates"]!=calendar: raise ValueError("Consensus calendars differ")
            cut=calendar.index(source["trainingEnd"])
            equity=np.asarray(journal["equity"][cut:],dtype=float)
            if not np.isfinite(equity).all() or np.min(equity)<=0: raise ValueError("Invalid funded equity path")
            returns=np.diff(np.log(equity))
            if (len(returns)!=result["testSessions"] or
                not np.isclose(np.expm1(returns.sum()),result["testNet"],rtol=0,atol=1e-10)):
                raise ValueError(f"Recorded net return mismatch for {name}")
            results[name]=returns
        names=sorted(set(results)-{"equal"})
        paired=np.stack([results[name]-results["equal"] for name in names],axis=1)
        if len(names)!=6: raise ValueError("Unexpected comparison family")
        bounds={length:intervals(paired,length,43901+length) for length in (5,10,21)}
        rows={name:{"meanDailyLogLift":float(paired[:,i].mean()),
                    "simultaneous95ByBlock":{str(length):values[i].tolist() for length,values in bounds.items()}}
              for i,name in enumerate(names)}
        audit={"batch":digest([source["batch"],sha(Path(__file__))]),"source":source["batch"],
               "dates":len(paired),"firstOutcome":calendar[cut+1],"lastOutcome":calendar[-1],
               "trainingChoice":source["selectedByTrainingReturn"],"results":rows,
               "method":"Paired daily log returns over the subsequent 126 sessions. Circular moving-block bootstrap with 20,000 common calendar resamples at each of 5, 10 and 21 sessions. Max absolute standardized statistic across all six variants and Bonferroni across the three block lengths. Baseline and portfolio journal totals verified before resampling. Inference assumes locally stationary returns and dependence captured by the blocks. Six months contain only six disjoint 21-session windows. No prospective outcomes in this audit."}
        with db:
            db.execute("create table if not exists research_consensus_uncertainty(batch text primary key,source text,report text)")
            db.execute("insert or ignore into research_consensus_uncertainty values(?,?,?)",
                       (audit["batch"],source["batch"],canonical(audit)))
        write_json(out/"consensus-uncertainty.json",audit)
        print("Reconciled seven funded journals across",len(paired),"subsequent sessions")
    finally: db.close()


if __name__=="__main__":
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--out",type=Path,default=DEFAULT_OUT)
    run(parser.parse_args().out.resolve())
