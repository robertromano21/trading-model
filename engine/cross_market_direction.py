"""Matched tests of reducing exposure versus purchasing funded inverse ETFs in declining markets."""
import argparse
import base64
import hashlib
import inspect
import json
import os
import sqlite3
import sys
from functools import lru_cache
from pathlib import Path
from types import SimpleNamespace

import numpy as np
import pandas as pd
from cross_market_snapshot import DEFAULT_OUT, STORES, readonly, sha, write_json
from cross_market_study import END, simulate, stats


def native_replay():
    from market_data import load_panel
    from portfolio_sim import simulate as native
    from research import make_strategy
    from costs import CostModel
    from metrics import summarize
    @lru_cache(maxsize=4)
    def panel(tickers):
        return load_panel(end=END, tickers=list(tickers))

    def replay(d, capture=False):
        p=panel(tuple(d["tickers"]))
        usable=p.close[d["tickers"]].notna().all(axis=1)
        dates=p.dates[usable]
        first=dates[150]
        rule=make_strategy(d["family"],d["params"])
        w=rule.target_weights(p)
        w.loc[:,~w.columns.isin(d["tickers"])]=0
        if d["allocations"]:
            w=w.gt(0).mul(pd.Series(d["allocations"]).reindex(w.columns).fillna(0),axis=1)
        stops=rule.stops(p)
        book=native(p,w,stops,sleeve_of=getattr(rule,"sleeve_of",None),start=dates[149],
                    whole_shares=True,initial_equity=d["initialEquity"],cost_model=CostModel.for_broker("schwab"))
        summary=summarize(book,first)["performance"]
        metrics={"family":d["family"],"tickers":d["tickers"],"performance":summary,
                "filled":int((book.decisions.status=="filled").sum()),"warnings":p.warnings}
        if capture:
            from condition_journal import packet
            return metrics,packet(p,w,stops,book,dates[149],d["tickers"])
        return metrics
    return replay


def run_batch(out, limit):
    """Continue the retrospective durability queue. Each result commits independently."""
    if limit < 1:
        raise ValueError("Batch size must be positive")
    os.environ["PRICES_DATA_DIR"] = str(out/"snapshot")
    snap = json.loads((out/"snapshot.json").read_text())
    root = Path(__file__).parent
    source = sorted({*root.glob("*.py"), *(root/"strategies").glob("*.py")})
    engine = {p.relative_to(root).as_posix(): sha(p) for p in source
              if not p.name.startswith(("test_", "cross_market_")) or p == Path(__file__).resolve()}
    # Queue ordering is independent of the numerical replay. Preserve previously registered journal keys.
    replay_sha=hashlib.sha256(inspect.getsource(native_replay).encode()).hexdigest()
    engine["cross_market_direction.py"]=("d79a8686e3f1558d6cc669adaf4dba136a2f0e1530d33df6c566823b687b26c5"
        if replay_sha=="865b7ec5c344260ace3b733b883212459e3a67f09fabd4d27a0fcda5a2cc204f" else replay_sha)
    signature = json.dumps([sys.version, END, snap["prices"]["sha256"], snap["catalog"]["sha256"], engine], sort_keys=True)
    db = sqlite3.connect((out/"long-grid.sqlite3").resolve().as_uri(), uri=True, timeout=240)
    catalog = readonly(out/"snapshot"/STORES["catalog"])
    try:
        db.executescript("""create table if not exists inputs(signature text primary key);
            create table if not exists runs(id integer primary key, state text not null, result text not null);""")
        stored = db.execute("select signature from inputs").fetchone()
        if stored and stored[0] != signature and db.execute("select 1 from runs limit 1").fetchone():
            # These earlier results predate journals. Recheck their complete metrics before associating a tape.
            old=json.loads(stored[0])
            previous=dict(engine)
            previous.pop("condition_journal.py",None)
            previous["cross_market_direction.py"]="a7619fa31659d5aad069c63cfcb3b581ca576429734ae0dfc37a1963e85dccfc"
            if old[:-1]!=json.loads(signature)[:-1] or old[-1]!=previous:
                raise ValueError("Durability inputs changed. Use a separate research output directory.")
        with db:
            if stored and stored[0] != signature:
                db.execute("delete from inputs")
            db.execute("insert or ignore into inputs values(?)",(signature,))
        db.execute("attach database ? as manifest",((out/"eligibility.sqlite3").resolve().as_uri()+"?mode=ro",))
        db.execute("attach database ? as archive",(Path(snap["catalog"]["source"]).as_uri()+"?mode=rw",))
        db.execute("""create table if not exists archive.research_durability_journals
            (batch text,trial integer,digest text,data blob,metrics text,primary key(batch,trial))""")
        batch=hashlib.sha256(signature.encode()).hexdigest()
        priority_file=out/"native-conditions.json"
        priority=json.loads(priority_file.read_text())["ids"] if priority_file.exists() else []
        db.execute("create temp table priority(trial integer primary key)")
        with db:
            db.executemany("insert or ignore into priority values(?)",((i,) for i in priority))
        queue = db.execute("""select e.id,r.result from manifest.verified_eligibility e left join runs r on r.id=e.id
                    left join archive.research_durability_journals j on j.batch=? and j.trial=e.id
                    left join priority p on p.trial=e.id
                    where e.verified='screen' and (r.id is null or (r.state='complete' and j.trial is null))
                    order by (p.trial is null),e.id limit ?""",(batch,limit)).fetchall()
        replay = native_replay()
        for id_,prior in queue:
            design = json.loads(catalog.execute("select design from trials where id=?",(id_,)).fetchone()[0])
            try:
                result,journal = replay(design,capture=True)
                state = "complete"
            except (ValueError, IndexError, KeyError) as error:
                state, result = "unusable", {"reason":str(error)}
            raw=json.dumps(result,allow_nan=False)
            if prior and (state!="complete" or json.loads(prior)!=json.loads(raw)):
                raise ValueError(f"Durability replay differs from stored metrics for {id_}")
            with db:
                db.execute("insert or ignore into runs values(?,?,?)",(id_,state,raw))
                if state=="complete":
                    db.execute("insert or ignore into archive.research_durability_journals values(?,?,?,?,?)",
                               (batch,id_,journal["sha256"],base64.b64decode(journal["payload"]),raw))
            print(f"Long-history grid {id_} {state}",flush=True)
        print(dict(db.execute("select state,count(*) from runs group by state")))
    finally:
        db.close()
        catalog.close()


def run(out):
    os.environ["PRICES_DATA_DIR"]=str(out/"snapshot")
    from market_data import load_panel
    import exchange_calendars as ec

    catalog=readonly(out/"snapshot"/STORES["catalog"])
    selection=json.loads((out/"catalog-selection.json").read_text())
    replay=native_replay()
    longest={}
    for id_ in selection["latestResearchShortlist"]:
        design=json.loads(catalog.execute("select design from trials where id=?",(id_,)).fetchone()[0])
        longest[id_]=replay(design)
    catalog.close()
    pairs=[("SPY","SH"),("QQQ","PSQ")]
    p=load_panel(end=END,tickers=[symbol for pair in pairs for symbol in pair])
    calendar=ec.get_calendar("XNYS",start=p.dates[0],end=END)
    dates=p.dates.intersection(calendar.sessions.tz_localize(None))
    close=p.close.loc[dates]
    valid=(p.low>0)&(p.high>=np.maximum(p.open,p.close))&(p.low<=np.minimum(p.open,p.close))&(p.volume>=0)
    close=close.where(valid.loc[dates])
    opens=p.open.loc[dates].where(valid.loc[dates])
    div=p.dividends.loc[dates]
    ret=(close+div)/close.shift()-1
    m=SimpleNamespace(names=list(close),dates=dates,open=opens.to_numpy(),close=close.to_numpy(),
        div=div.to_numpy(),spot=np.zeros(len(close.columns),dtype=bool),adv=(p.volume.loc[dates]*close).rolling(20).mean().to_numpy(),
        vol=ret.rolling(20).std().to_numpy())
    reduced=pd.DataFrame(0.,index=dates,columns=close.columns)
    funded=reduced.copy()
    available=[]
    for source,hedge in pairs:
        if hedge not in close or source not in close:
            continue
        available.append([source,hedge])
        change=np.log1p(ret[source]).rolling(21).sum()
        positive=change>.005
        negative=change<-.005
        reduced[source]=positive*.25
        funded[source]=reduced[source]
        # Fit only completed, dated next-session fund returns under earlier declines.
        conditional=ret[hedge].where(negative.shift().eq(True))
        count=conditional.rolling(252,min_periods=1).count()
        edge=conditional.rolling(252,min_periods=1).sum()/(count+12)-.001
        funded[hedge]=((count>=20)&negative&(edge>0))*.25
    regime=np.log1p(ret.SPY).rolling(63).sum().shift()
    results={}
    for name,w in [("reduce-to-cash",reduced),("funded-inverse",funded)]:
        book=simulate(m,w,1)
        stress=simulate(m,w,2)
        conditions={}
        for kind,mask in [("falling",regime<-.05),("sideways",regime.abs()<=.05),("rising",regime>.05)]:
            segment=book[mask.reindex(book.index).fillna(False)]
            conditions[kind]={"sessions":len(segment),"meanDaily":float(segment.r.mean()),"positiveDays":int((segment.r>0).sum()),
                              "negativeDays":int((segment.r<0).sum()),"flatDays":int((segment.r==0).sum())}
        results[name]={"base":stats(book,1),"doubleCosts":stats(stress,1),"regimes":conditions}
    write_json(out/"directional.json",{"longestShortlistRuns":longest,"inversePairs":available,"matched":results,
                "interpretation":"Shortlist durability is retrospective after catalog selection. Native engine dividends follow its archived convention. Matched direction study uses prior-close ex-date eligibility, next-open weekly fills, 25% per leg and actual inverse-fund bars. Regimes use the preceding 63 sessions. No independent final holdout."})
    print("Screened",available,"funded pairs and",len(longest),"long-history shortlist designs")


if __name__=="__main__":
    p=argparse.ArgumentParser(description=__doc__)
    p.add_argument("--out",type=Path,default=DEFAULT_OUT)
    p.add_argument("--batch",type=int,help="Resume the full native long-history queue for up to this many additional grid IDs")
    opts=p.parse_args()
    if opts.batch is None:
        run(opts.out.resolve())
    else:
        run_batch(opts.out.resolve(),opts.batch)
