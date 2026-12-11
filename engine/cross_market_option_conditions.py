"""Index scheduled option opportunities, verified signal inputs and observed modeled package outcomes."""
import argparse
import json
import os
from pathlib import Path
import sqlite3
import zlib
import numpy as np
import pandas as pd
from cross_market_option_grid import SYMBOLS
from cross_market_registry import canonical,digest
from cross_market_snapshot import DEFAULT_OUT,readonly,sha,write_json
from cross_market_study import study_inputs


def run(out):
    os.environ["PRICES_DATA_DIR"]=str(out/"snapshot")
    info=json.loads((out/"snapshot.json").read_text())
    summary=json.loads((out/"option-grid-summary.json").read_text())
    m,_=study_inputs(out)
    starts=[i for i in range(1,len(m.dates)-10) if m.dates[i].year>=2008 and m.dates[i].quarter!=m.dates[i-1].quarter]
    src=readonly(out/"option-grid-funded.sqlite3")
    db=sqlite3.connect(Path(info["catalog"]["source"]).as_uri()+"?mode=rw",uri=True,timeout=240)
    key=digest([summary["signature"],sha(Path(__file__)),info["prices"]["sha256"]])
    try:
        db.execute("create table if not exists research_option_condition_dates(batch text,symbol text,observations text,primary key(batch,symbol))")
        db.execute("create table if not exists research_option_condition_history(batch text,design text,symbol text,states blob,primary key(batch,design))")
        db.commit()
        for sym in SYMBOLS:
            j=m.names.index(sym); p=m.close[:,j]
            vol=pd.Series((p+m.div[:,j])/np.roll(p,1)-1).rolling(20).std()*np.sqrt(252)
            longvol=vol.rolling(63).mean(); trend=pd.Series(p).rolling(100).mean()
            clock=[]
            for i in starts:
                prior=i-1
                def finite(x): return float(x) if np.isfinite(x) else None
                ok=np.isfinite(p[prior]) and np.isfinite(vol.iloc[prior]) and vol.iloc[prior]>0
                flags={"all":bool(ok),"above-trend":bool(ok and p[prior]>trend.iloc[prior]),
                       "below-trend":bool(ok and p[prior]<trend.iloc[prior]),
                       "volatility-expansion":bool(ok and vol.iloc[prior]>1.25*longvol.iloc[prior])}
                clock.append({"decision":str(m.dates[prior].date()),"session":str(m.dates[i].date()),"close":finite(p[prior]),
                              "sma100":finite(trend.iloc[prior]),"vol20":finite(vol.iloc[prior]),"volBaseline":finite(longvol.iloc[prior]),
                              "flags":flags})
            with db: db.execute("insert or ignore into research_option_condition_dates values(?,?,?)",(key,sym,canonical(clock)))
            for chunk in iter(lambda cursor=src.execute("select id,design,result from runs where symbol=?",(sym,)):cursor.fetchmany(100),[]):
                records=[]
                for id_,spec,raw in chunk:
                    d=json.loads(spec); r=json.loads(raw)
                    trades={v["entry"]:k for k,v in enumerate(r["trades"])}
                    reasons=[name for name,n in r["refusals"].items() if n>0]
                    states=[]
                    for c in clock:
                        if c["session"] in trades:
                            if not c["flags"][d["signal"]]: raise ValueError(f"Stored fill outside signal: {id_}")
                            states.append(trades[c["session"]])
                        elif not c["flags"][d["signal"]]: states.append("no trigger")
                        else: states.append(reasons[0] if len(reasons)==1 else "triggered, no package; individual refusal unresolved")
                    if sum(isinstance(x,int) for x in states)!=r["closedPackages"]: raise ValueError("Option ledger mismatch")
                    records.append((key,id_,sym,zlib.compress(canonical(states).encode())))
                with db: db.executemany("insert or ignore into research_option_condition_history values(?,?,?,?)",records)
        n=db.execute("select count(*) from research_option_condition_history where batch=?",(key,)).fetchone()[0]
        if n!=summary["total"]: raise ValueError("Missing option conditions")
        write_json(out/"option-conditions.json",{"batch":key,"designs":n,"quarterlyDecisionsPerDesign":len(starts),
            "meaning":"States index the existing modeled trade array or record the unactioned condition. Multiple aggregate refusal reasons cannot be attributed to individual historical dates. No-trade cases stay in the population."})
        print(n,"option condition histories verified")
    finally: db.close(); src.close()


if __name__=="__main__":
    p=argparse.ArgumentParser(description=__doc__); p.add_argument("--out",type=Path,default=DEFAULT_OUT)
    run(p.parse_args().out.resolve())
