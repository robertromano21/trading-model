"""Estimate paired uncertainty for the walk-forward selector using its actual, dated control in each year."""
import argparse
import json
import os
from pathlib import Path
import sqlite3
import numpy as np
from scipy.stats import t
from cross_market_grid import BASKETS
from cross_market_grid_review import unpack
from cross_market_registry import canonical,digest
from cross_market_snapshot import DEFAULT_OUT,readonly,sha,write_json
from cross_market_study import simulate,study_inputs


def run(out):
    os.environ["PRICES_DATA_DIR"]=str(out/"snapshot")
    review=json.loads((out/"expanded-review.json").read_text())
    snap=json.loads((out/"snapshot.json").read_text())
    src=readonly(out/"expanded-ledgers.sqlite3")
    m,templates=study_inputs(out)
    dates=np.array(json.loads((out/"expanded-dates.json").read_text()))
    control={}
    horizons={}
    for h,fold in review["matchedWindows"].items():
        parts=[]; gross_delta=[]; annual=[]
        for year in fold["folds"]:
            chosen=year["id"]; ref=year["comparator"]; y=year["year"]
            sample=np.char.startswith(dates,str(y))
            if chosen=="cash":
                r=np.zeros(sum(sample)); basket="global"; cadence="monthly"
            else:
                row=src.execute("select batch,daily from curves where id=?",(chosen,)).fetchone()
                basket,cadence=row[0].split("."); r=unpack(row[1])[sample]
            k=(ref,cadence,basket if ref=="equal-basket" else None)
            if k not in control:
                if ref=="equal-basket":
                    w=templates["balanced"].copy()*0
                    names=BASKETS[basket].split()
                    w[names]=min(.25,.75/len(names))
                else: w=templates[ref]
                control[k]=simulate(m,w,1,cadence,annual_cohorts=False).r.to_numpy()
            b=control[k][sample]
            delta=np.log1p(r)-np.log1p(b)
            parts.extend(delta); gross_delta.extend(b)
            annual.append({"year":y,"relativeWealthChange":float(np.expm1(delta.sum()))})
        if not np.isclose(np.expm1(np.log1p(gross_delta).sum()),fold["trainedControlNet"],atol=1e-9):
            raise ValueError("Control path mismatch")
        hnum=int(h); size=max(21,hnum); n=len(parts)//size
        values=np.reshape(parts[:n*size],(n,size)).mean(axis=1)
        x=values-values.mean(); lag=min(2,n-1)
        variance=x@x/n+sum(2*(1-i/(lag+1))*np.dot(x[i:],x[:-i])/n for i in range(1,lag+1))
        ci=None
        if n>=20:
            margin=t.ppf(1-.05/(2*len(review["matchedWindows"])),n-1)*np.sqrt(max(0,variance)/n)
            ci=[float(values.mean()-margin),float(values.mean()+margin)]
        horizons[h]={"net":fold["net"],"matched":fold["trainedControlNet"],"doubleCostNet":fold["doubleCostNet"],
                     "drawdown":fold["drawdown"],"blockSessions":size,"completeBlocks":n,
                     "pairedMeanDailyLogLift":float(values.mean()),"simultaneous95":ci,
                     "positiveYears":sum(v["relativeWealthChange"]>0 for v in annual),"annual":annual}
    src.close()
    summary={"method":"Paired, nonoverlapping blocks of max(21,horizon) sessions. Bartlett HAC with up to two block lags. Simultaneous two-sided 95% t intervals across five walk-forward horizons, conditional on the development experiment. Minimum 20 complete blocks. Last partial year included in reported annual counts.",
             "input":review["batch"],"horizons":horizons}
    db=sqlite3.connect(Path(snap["catalog"]["source"]).as_uri()+"?mode=rw",uri=True,timeout=240)
    try:
        with db:
            db.execute("create table if not exists research_selector_uncertainty(batch text primary key,source text,report text)")
            db.execute("insert or ignore into research_selector_uncertainty values(?,?,?)",
                       (digest([review["batch"],sha(Path(__file__))]),review["batch"],canonical(summary)))
    finally: db.close()
    write_json(out/"selector-uncertainty.json",summary)
    print("Verified all five paired selector and control paths")


if __name__=="__main__":
    p=argparse.ArgumentParser(description=__doc__); p.add_argument("--out",type=Path,default=DEFAULT_OUT)
    run(p.parse_args().out.resolve())
