"""Attach condition and whole-share execution histories to every completed ETF portfolio after curve parity."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import sqlite3
import zlib
import numpy as np
from cross_market_grid import BASKETS,CADENCES,PARAMS,features,run_books
from cross_market_registry import canonical,digest
from cross_market_snapshot import DEFAULT_OUT,ROOT,readonly,sha,write_json
from cross_market_study import study_inputs


FIELDS=np.dtype([("weight","<f4"),("held","<i4"),("desired","<i4"),("filled","<i4"),("cost","<f4")])


def archive(out,register):
    os.environ["PRICES_DATA_DIR"]=str(out/"snapshot")
    source=readonly(out/"expanded-ledgers.sqlite3")
    info=json.loads((out/"snapshot.json").read_text())
    path=Path(info["catalog"]["source"]) if register else out/"expanded-conditions.sqlite3"
    db=sqlite3.connect(path,timeout=240)
    try:
        batch=digest([source.execute("select signature from metadata").fetchone()[0],sha(Path(__file__)),sha(ROOT/"engine/cross_market_grid.py")])
        if register and db.execute("select count(*) from trials where id in (1,350540,658125)").fetchone()[0]!=3:
            raise ValueError("Unexpected registry")
        db.execute("create table if not exists research_etf_conditions(batch text,design text,basket_cadence text,data blob,primary key(batch,design))")
        db.execute("create table if not exists research_etf_condition_calendars(batch text,basket_cadence text,metadata text,primary key(batch,basket_cadence))")
        db.commit()
        m,_=study_inputs(out)
        for basket,listing in BASKETS.items():
            symbols=listing.split()
            arrays=features(m,symbols)
            for cadence in CADENCES:
                group=basket+"."+cadence
                if db.execute("select 1 from research_etf_condition_calendars where batch=? and basket_cadence=?",(batch,group)).fetchone(): continue
                events=[]; dates=[]
                def capture(i,weights,before,desired,after,cost):
                    frame=np.empty(weights.shape,dtype=FIELDS)
                    frame["weight"]=weights; frame["held"]=before; frame["desired"]=desired; frame["filled"]=after-before; frame["cost"]=cost
                    events.append(frame)
                    dates.append([str(m.dates[i-1].date()),str(m.dates[i].date())])
                _,curves,fills,*_=run_books(m,arrays,cadence,observe=capture)
                tape=np.stack(events,axis=1)
                records=[]
                for j,row in enumerate(source.execute("select id,path_hash,stress from curves where batch=? order by id",(group,))):
                    curve=np.rint(curves[0,j]*1e9).astype("<i4").tobytes()
                    stressed=np.rint(curves[1,j]*1e9).astype("<i4").tobytes()
                    if (hashlib.sha256(curve+fills[j].astype("<i2").tobytes()).hexdigest()!=row["path_hash"]
                        or stressed!=zlib.decompress(row["stress"])
                        or np.count_nonzero(tape[j]["filled"])!=int(fills[j].sum())): raise ValueError(f"ETF ledger parity failed for {row['id']}")
                    records.append((batch,row["id"],group,zlib.compress(tape[j].tobytes(),1)))
                if len(records)!=len(PARAMS): raise ValueError("Missing prior designs")
                meta={"symbols":symbols,"decisionAndExecutionDates":dates,"recordType":FIELDS.descr,"shape":["executionDate","symbol"],
                      "encoding":"zlib row-major; signed filled shares and USD cost; desired shares before execution constraints, held shares immediately before fill"}
                with db:
                    db.executemany("insert into research_etf_conditions values(?,?,?,?)",records)
                    db.execute("insert into research_etf_condition_calendars values(?,?,?)",(batch,group,canonical(meta)))
                print("ETF journals verified",group,flush=True)
        total=db.execute("select count(*) from research_etf_conditions where batch=?",(batch,)).fetchone()[0]
        if total!=len(BASKETS)*len(CADENCES)*len(PARAMS): raise ValueError("Incomplete execution journal")
        write_json(out/("etf-conditions.json" if register else "etf-conditions-local.json"),{"batch":batch,"designs":total,"store":str(path),"parity":"Every base daily return, fill count and doubled-cost daily return."})
    finally: db.close(); source.close()


if __name__=="__main__":
    p=argparse.ArgumentParser(description=__doc__)
    p.add_argument("--out",type=Path,default=DEFAULT_OUT)
    p.add_argument("--register",action="store_true")
    a=p.parse_args()
    archive(a.out.resolve(),a.register)
