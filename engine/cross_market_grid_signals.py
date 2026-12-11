"""Recover the dated native long/flat targets for every original design, sharing sleeve work within each basket."""
import argparse
from functools import lru_cache
import hashlib
import itertools
import json
import math
import os
from pathlib import Path
import sqlite3
import zlib

import numpy as np
import pandas as pd
from cross_market_snapshot import DEFAULT_OUT, ROOT, STORES, readonly, sha, write_json


TABLES={
    "grid_signal_calendars":"batch text,basket text,dates text,tickers text,primary key(batch,basket)",
    "grid_signal_paths":"hash text primary key, data blob not null",
    "grid_signal_designs":"batch text,trial integer,basket text,grade text,path text,primary key(batch,trial)",
    "grid_signal_checks":"batch text,basket text,designs integer,parity_checks integer,primary key(batch,basket)",
}


def cap(weights, top, gross):
    w=np.clip(weights,0,top)
    exposure=w.sum(axis=1,keepdims=True)
    return w*np.divide(gross,exposure,out=np.ones_like(exposure),where=exposure>gross)


def budget(weights,returns):
    # Same rolling budget as CombinedStrategy.target_weights; the native sleeve is calculated once per unique parameter set.
    pnl=(weights.shift().fillna(0)*returns).sum(axis=1)
    exposure=weights.abs().sum(axis=1)
    unit=(pnl/exposure.shift().replace(0,np.nan)).rolling(60,min_periods=20).std().ffill()*math.sqrt(252)
    factor=(.10/math.sqrt(2)/(unit*exposure)).replace([np.inf,-np.inf],np.nan).clip(upper=3).fillna(1/math.sqrt(2))
    return weights.mul(factor,axis=0).to_numpy()


def recover(panel, designs, start):
    from research import make_strategy
    from regime_hmm import regime_policy
    columns=list(panel.close.columns)
    symbols=designs[0][2]["tickers"]
    indices=[columns.index(t) for t in symbols]
    day0=max(0,panel.dates.searchsorted(start)-1)
    returns=panel.total_return().fillna(0)
    @lru_cache(None)
    def policy():
        return regime_policy(panel,model="hmm",overrides=make_strategy("combined")._regime_overrides())
    @lru_cache(None)
    def sleeve(family,parameters,hmm=False,scaled=False):
        strategy=make_strategy(family,json.loads(parameters))
        if hmm: strategy.set_regime_gate(policy()["meanrev_on"])
        weights=strategy.target_weights(panel).reindex(columns=columns,fill_value=0)
        return budget(weights,returns) if scaled else weights.to_numpy()
    def key(x): return json.dumps(x,sort_keys=True)
    @lru_cache(None)
    def combined(trend,reverse,model,top,gross):
        a=sleeve("tsmom",trend,False,True)
        b=sleeve("meanrev",reverse,model=="hmm",True)
        total=a+b
        if model=="hmm":
            p=policy()
            total=(total-a)+a*p.tsmom_scale.fillna(1).to_numpy()[:,None]
            overlay=np.zeros_like(total)
            for name in ("IEF","TLT"):
                if name in columns: overlay[:,columns.index(name)]=p[name.lower()+"_weight"].fillna(0)
            room=np.maximum(gross-overlay.sum(axis=1,keepdims=True),0)
            exposure=np.abs(total).sum(axis=1,keepdims=True)
            total=total*np.divide(room,exposure,out=np.ones_like(exposure),where=exposure>room)+overlay
            exposure=np.abs(total).sum(axis=1,keepdims=True)
            total*=np.divide(gross,exposure,out=np.ones_like(exposure),where=exposure>gross)
        return cap(total,top,gross)
    seen=set()
    paths={}
    mappings=[]
    for trial,grade,spec in designs:
        fam,p=spec["family"],spec["params"]
        if grade!="complete":
            mappings.append((trial,grade,None))
            continue
        if p["max_positions"]<len(columns): raise ValueError("Grid ranking limits changed")
        if fam=="combined":
            t=key({k[6:]:v for k,v in p.items() if k.startswith("tsmom.")})
            r=key({k[8:]:v for k,v in p.items() if k.startswith("meanrev.")})
            total=combined(t,r,p["regime_model"],p["per_name_cap"],p["gross_cap"])
        else: total=sleeve(fam,key(p))
        w=total[day0:,indices]
        fixed=spec["allocations"]
        if fixed: w=(w>0)*np.array([fixed[s] for s in symbols])
        stratum=(fam,p.get("regime_model"),bool(fixed))
        if stratum not in seen:
            direct=make_strategy(fam,p).target_weights(panel).loc[:,symbols].to_numpy()[day0:]
            if fixed: direct=(direct>0)*np.array([fixed[s] for s in symbols])
            if not np.allclose(w,direct,rtol=1e-12,atol=1e-13) or not np.array_equal(w>0,direct>0):
                raise ValueError(f"Native target parity failed for {trial}")
            seen.add(stratum)
        # A positive target smaller than half a basis point still has its own exposure bit.
        raw=np.rint(w*10000).astype("<u2").tobytes()+np.packbits(w>0).tobytes()
        digest=hashlib.sha256(raw).hexdigest()
        if digest not in paths: paths[digest]=zlib.compress(raw,1)
        mappings.append((trial,"reconstructed native targets",digest))
    return list(panel.dates[day0:].strftime("%Y-%m-%d")),symbols,paths,mappings,len(seen)


def run(out,register):
    os.environ["PRICES_DATA_DIR"]=str(out/"snapshot")
    from market_data import load_panel
    from quant_tools import _AUTONOMOUS_FILES
    manifest=json.loads((out/"snapshot.json").read_text())
    batch=hashlib.sha256(("".join(sha(ROOT/"engine"/f) for f in _AUTONOMOUS_FILES)+sha(Path(__file__))+
                           manifest["prices"]["sha256"]+manifest["catalog"]["sha256"]+pd.__version__+np.__version__).encode()).hexdigest()
    src=readonly(out/"snapshot"/STORES["catalog"])
    db=sqlite3.connect(out/"grid-signals.sqlite3")
    sink=None
    if register:
        path=Path(manifest["catalog"]["source"]).resolve()
        sink=sqlite3.connect(path.as_uri()+"?mode=rw",uri=True,timeout=240)
        anchor="select id,design from trials where id in (1,350540,658125) order by id"
        if sink.execute(anchor).fetchall()!=[tuple(r) for r in src.execute(anchor)]: raise ValueError("Unexpected grid")
    try:
        for dest in (db,sink):
            if dest:
                for name,cols in TABLES.items(): dest.execute(f"create table if not exists {name} ({cols})")
                dest.commit()
        camp=src.execute("select warmup,start,end from campaign").fetchone()
        rows=src.execute("select json_extract(design,'$.tickers') basket,id,status,design from trials order by basket,id")
        for basket,block in itertools.groupby(rows,key=lambda r:r[0]):
            check=db.execute("select designs,parity_checks from grid_signal_checks where batch=? and basket=?",(batch,basket)).fetchone()
            if check:
                if not sink or sink.execute("select 1 from grid_signal_checks where batch=? and basket=?",(batch,basket)).fetchone(): continue
            else:
                designs=[(r[1],r[2],json.loads(r[3])) for r in block]
                panel=load_panel(start=camp[0],end=camp[2],tickers=sorted(set(json.loads(basket))|{"SPY"}),
                                 min_avg_price=0,min_avg_dollar_volume=0,database=out/"snapshot"/STORES["prices"])
                dates,symbols,paths,maps,n=recover(panel,designs,camp[1])
                with db:
                    db.execute("insert into grid_signal_calendars values(?,?,?,?)",(batch,basket,json.dumps(dates),json.dumps(symbols)))
                    db.executemany("insert or ignore into grid_signal_paths values(?,?)",paths.items())
                    db.executemany("insert into grid_signal_designs values(?,?,?,?,?)",((batch,i,basket,g,p) for i,g,p in maps))
                    db.execute("insert into grid_signal_checks values(?,?,?,?)",(batch,basket,len(maps),n))
            if sink:
                with sink:
                    for table in ("grid_signal_calendars","grid_signal_paths","grid_signal_designs","grid_signal_checks"):
                        query=(f"select * from {table} where hash in (select path from grid_signal_designs where batch=? and basket=?)"
                               if table=="grid_signal_paths" else f"select * from {table} where batch=? and basket=?")
                        records=db.execute(query,(batch,basket))
                        sink.executemany(f"insert or ignore into {table} values("+",".join("?"*len(records.description))+")",records)
            print("Target history verified",basket,flush=True)
        dest=sink or db
        rows,checked=dest.execute("select sum(designs),sum(parity_checks) from grid_signal_checks where batch=?",(batch,)).fetchone()
        results=dict(dest.execute("select grade,count(*) from grid_signal_designs where batch=? group by grade",(batch,)))
        if rows!=sum(results.values()) or rows!=src.execute("select count(*) from trials").fetchone()[0]: raise ValueError("Incomplete grid targets")
        write_json(out/"grid-signals.json",{"batch":batch,"grades":results,"nativeParityChecks":checked,"stored":str(path) if sink else str(out/"grid-signals.sqlite3"),
                   "encoding":"Row-major dates x symbols uint16 little-endian weights in basis points followed by big-bit-order packed exact long/flat exposure. zlib. First date is the close preceding the first execution. Only increases from flat imply a new long target; exits to zero imply cash. Actual execution depends on holdings, stops, liquidity and costs."})
    finally:
        src.close(); db.close()
        if sink: sink.close()


if __name__=="__main__":
    p=argparse.ArgumentParser(description=__doc__)
    p.add_argument("--out",type=Path,default=DEFAULT_OUT)
    p.add_argument("--register",action="store_true")
    a=p.parse_args()
    run(a.out.resolve(),a.register)
