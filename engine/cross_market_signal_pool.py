"""Prepare independent basket reconstructions concurrently and serialize the verified checkpoint writes."""
import argparse
from concurrent.futures import FIRST_COMPLETED,ProcessPoolExecutor,wait
import hashlib
from itertools import groupby
import json
import os
from pathlib import Path
import sqlite3

from cross_market_snapshot import DEFAULT_OUT,ROOT,STORES,readonly,sha


def calculate(out,basket,rows,campaign):
    from market_data import load_panel
    from cross_market_grid_signals import recover
    names=sorted(set(json.loads(basket))|{"SPY"})
    panel=load_panel(start=campaign[0],end=campaign[2],tickers=names,min_avg_price=0,min_avg_dollar_volume=0,
                     database=out/"snapshot"/STORES["prices"])
    return basket,recover(panel,[(i,state,json.loads(d)) for i,state,d in rows],campaign[1])


def run(out,workers,register):
    os.environ["PRICES_DATA_DIR"]=str(out/"snapshot")
    for k in ("OPENBLAS_NUM_THREADS","MKL_NUM_THREADS","OMP_NUM_THREADS","NUMEXPR_NUM_THREADS"): os.environ[k]="1"
    import numpy as np
    import pandas as pd
    from quant_tools import _AUTONOMOUS_FILES
    import cross_market_grid_signals as native
    manifest=json.loads((out/"snapshot.json").read_text())
    batch=hashlib.sha256(("".join(sha(ROOT/"engine"/p) for p in _AUTONOMOUS_FILES)+sha(Path(native.__file__))+
                         manifest["prices"]["sha256"]+manifest["catalog"]["sha256"]+pd.__version__+np.__version__).encode()).hexdigest()
    src=readonly(out/"snapshot"/STORES["catalog"])
    db=sqlite3.connect(out/"grid-signals.sqlite3",timeout=240)
    try:
        for table,columns in native.TABLES.items(): db.execute(f"create table if not exists {table} ({columns})")
        db.commit()
        campaign=tuple(src.execute("select warmup,start,end from campaign").fetchone())
        def store(result):
            basket,(dates,names,paths,records,n)=result
            with db:
                db.execute("begin immediate")
                if db.execute("select 1 from grid_signal_checks where batch=? and basket=?",(batch,basket)).fetchone(): return
                db.execute("insert into grid_signal_calendars values(?,?,?,?)",(batch,basket,json.dumps(dates),json.dumps(names)))
                db.executemany("insert or ignore into grid_signal_paths values(?,?)",paths.items())
                db.executemany("insert into grid_signal_designs values(?,?,?,?,?)",((batch,i,basket,g,p) for i,g,p in records))
                db.execute("insert into grid_signal_checks values(?,?,?,?)",(batch,basket,len(records),n))
            print("Verified native targets",basket,flush=True)
        with ProcessPoolExecutor(max_workers=workers) as pool:
            futures=set()
            rows=src.execute("select json_extract(design,'$.tickers') basket,id,status,design from trials order by basket desc,id")
            for basket,group in groupby(rows,key=lambda r:r[0]):
                if db.execute("select 1 from grid_signal_checks where batch=? and basket=?",(batch,basket)).fetchone(): continue
                futures.add(pool.submit(calculate,out,basket,[tuple(r)[1:] for r in group],campaign))
                if len(futures)>=workers:
                    ready,futures=wait(futures,return_when=FIRST_COMPLETED)
                    for f in ready: store(f.result())
            for f in futures: store(f.result())
    finally: db.close(); src.close()
    native.run(out,register)


if __name__=="__main__":
    p=argparse.ArgumentParser(description=__doc__)
    p.add_argument("--out",type=Path,default=DEFAULT_OUT)
    p.add_argument("--workers",type=int,choices=range(1,9),default=3)
    p.add_argument("--register",action="store_true")
    a=p.parse_args(); run(a.out.resolve(),a.workers,a.register)
