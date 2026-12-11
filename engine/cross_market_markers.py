"""Link archived fills to their designs and subsequent marks, grading repeated market dates together."""
import argparse
from collections import defaultdict
import hashlib
import json
import math
import os
from pathlib import Path
import sqlite3
import zlib

import numpy as np
from scipy.stats import t as student
from cross_market_snapshot import DEFAULT_OUT, STORES, readonly, sha, write_json


HORIZONS = (1, 5, 21, 63, 252)
SYMBOLS = ("QQQ", "AAPL", "IEF", "GLD", "UUP", "IWM", "MSFT", "TLT", "USO", "UDN", "SPY")
TABLES = {
    "marker_calendar": "batch text, day text, session integer, regime text, primary key(batch,day)",
    "marker_marks": "batch text, symbol text, day text, horizon integer, end_day text, opening real, terminal real, dividends real, primary key(batch,symbol,day,horizon)",
    "marker_fills": """batch text, trial integer, edition text, sequence integer, decision_day text, fill_day text,
        symbol text, action text, reason text, sleeve text, target real, previous real, shares real, price real,
        cost_bps real, status text, primary key(batch,trial,edition,sequence)""",
    "marker_monthly_baselines": """batch text, trial integer, grade text, dates integer, positive integer, brier real,
        neutral_brier real, mean_absolute_error real, zero_error real, history blob, primary key(batch,trial)""",
    "marker_audits": "batch text primary key, report text",
}
VIEW = """CREATE VIEW IF NOT EXISTS marker_outcomes AS SELECT f.*, m.horizon,m.end_day,c.regime,
    CASE f.action WHEN 'buy' THEN (m.terminal*(1-max(f.cost_bps,0)/10000.0)+m.dividends)/f.price-1
        WHEN 'sell' THEN (f.price-m.terminal-m.dividends)/m.opening END AS net_vs_cash_or_hold
    FROM marker_fills f JOIN marker_marks m ON m.batch=f.batch AND m.symbol=f.symbol AND m.day=f.fill_day
    JOIN marker_calendar c ON c.batch=f.batch AND c.day=f.decision_day
    WHERE f.status='filled' AND f.price>0 AND f.fill_day>f.decision_day"""


def install(db):
    for table, columns in TABLES.items():
        db.execute(f"create table if not exists {table} ({columns})")
    db.execute(VIEW)


def score_months(report):
    curve = report.get("monthlyEquity") or {}
    dates = sorted(curve)
    if len(dates) != 13 or min(curve.values(), default=0) <= 0:
        return ("insufficient months", 0, 0, None, None, None, None, None)
    values = [curve[d] for d in dates]
    returns = [v/u-1 for u,v in zip(values[:-2],values[1:-1])]
    tape = []
    for i in range(4,len(returns)):
        p = (sum(x>0 for x in returns[:i])+4)/(i+8)
        mu = sum(returns[:i])/(i+8)
        tape.append([dates[i], dates[i+1], p, mu, returns[i]])
    n = len(tape)
    return ("portfolio-month reconstruction",n,sum(r>0 for _,_,_,_,r in tape),
            sum((p-int(r>0))**2 for _,_,p,_,r in tape)/n,.25,
            sum(abs(mu-r) for _,_,_,mu,r in tape)/n,sum(abs(r) for *_,r in tape)/n,
            zlib.compress(json.dumps(tape,separators=(",",":")).encode()))


def load_months(src, db, batch):
    cursor = db.execute("select max(trial) from marker_monthly_baselines where batch=?", (batch,)).fetchone()[0] or 0
    rows = src.execute("select id,status,report from trials where id>? order by id", (cursor,))
    while block := rows.fetchmany(3000):
        records = []
        for trial,status,report in block:
            fields = score_months(json.loads(report)) if status=="complete" else (status,0,0,None,None,None,None,None)
            records.append((batch,trial,*fields))
        with db:
            db.executemany("insert into marker_monthly_baselines values(?,?,?,?,?,?,?,?,?,?)",records)


def load_marks(out, db, batch):
    from market_data import load_panel
    panel = load_panel(start="2024-11-26",end="2026-12-09",tickers=list(SYMBOLS),min_avg_price=0,min_avg_dollar_volume=0,
                       database=out/"snapshot"/STORES["prices"])
    dates = list(panel.dates.strftime("%Y-%m-%d"))
    trend = panel.close.SPY.pct_change(21, fill_method=None)
    db.executemany("insert or ignore into marker_calendar values(?,?,?,?)",
                   [(batch,d,i,"unknown" if not math.isfinite(x) else "up" if x>0 else "down") for i,(d,x) in enumerate(zip(dates,trend))])
    for ticker in panel.close:
        op,cl = (f[ticker].to_numpy() for f in (panel.open,panel.close))
        dv = np.r_[0, np.cumsum(panel.dividends[ticker].fillna(0).to_numpy())]
        bad = panel.masked_returns[ticker].fillna(False).to_numpy() if panel.masked_returns is not None else np.zeros(len(dates),bool)
        bad = np.r_[0,np.cumsum(bad | ~np.isfinite(cl) | (cl<=0))]
        rows = []
        for h in HORIZONS:
            for i in range(len(dates)-h+1):
                j=i+h-1
                if math.isfinite(op[i]) and op[i]>0 and bad[j+1]==bad[i]:
                    rows.append((batch,ticker,dates[i],h,dates[j],op[i],cl[j],dv[j+1]-dv[i+1]))
        db.executemany("insert or ignore into marker_marks values(?,?,?,?,?,?,?,?)",rows)
    db.commit()


def load_fills(src, db, batch):
    for edition,query in (
        ("current","select trial,'current',book from generated_accounts where book is not null order by trial"),
        ("archived","select trial,version,json_extract(ledger,'$.book') from generated_ledger_archive order by trial,version")):
        for block in iter(lambda c=src.execute(query): c.fetchmany(400), []):
            data=[]
            for trial,version,book in block:
                if not book: continue
                for i,f in enumerate(json.loads(book).get("fills",[])):
                    data.append((batch,trial,version,i,(f.get("decision_date") or "")[:10],(f.get("fill_date") or "")[:10],
                                 *(f.get(k) for k in ("ticker","action","reason","sleeve","target_weight","current_weight",
                                                       "shares","fill_price","cost_bps","status"))))
            with db: db.executemany("insert or ignore into marker_fills values("+",".join(["?"]*16)+")",data)
        print("Indexed",edition,"generated ledgers",flush=True)


def estimate(rows, horizon, tests):
    # Keep a single equally weighted cross-section per execution date. Disjoint calendar blocks include all observed signals.
    # Leave an entire horizon between retained blocks so overlapping outcome windows never connect adjacent observations.
    width=max(5,horizon)
    blocks=defaultdict(list)
    for session,value in rows:
        if (session//width)%2==0: blocks[session//width].append(value)
    means=np.array([np.mean(g) for g in blocks.values()])
    result={"observedDates":len(rows),"nonoverlappingBlocks":len(means),"blockSessions":width,
            "allDateMean":float(np.mean([v for _,v in rows])) if rows else None,
            "mean":float(means.mean()) if len(means) else None,"simultaneous95":None,"eligible":False}
    if len(means)>=20:
        half=student.ppf(1-.05/(2*tests),len(means)-1)*means.std(ddof=1)/math.sqrt(len(means))
        result["simultaneous95"]=[float(means.mean()-half),float(means.mean()+half)]
        result["eligible"]=bool(means.mean()-half>0)
    return result


def audit(db,batch):
    # Current account editions only. A stop is conditional execution, not a discretionary bearish forecast.
    query="""with cells as (select o.fill_day,o.horizon,o.action,o.regime,o.symbol,
      avg(o.net_vs_cash_or_hold) as edge from marker_outcomes o where o.batch=? and o.edition='current'
      and o.reason in ('rebalance','entry','exit','resize') and o.net_vs_cash_or_hold is not null
      group by o.fill_day,o.horizon,o.action,o.regime,o.symbol)
      select c.session,horizon,action,x.regime,avg(edge) from cells x join marker_calendar c on c.day=x.fill_day and c.batch=?
      group by c.session,horizon,action,x.regime order by c.session"""
    cells=defaultdict(list)
    for session,h,side,regime,value in db.execute(query,(batch,batch)):
        cells[(h,side,regime)].append((session,value))
    groups={f"{h}/{side}/{regime}":estimate(cells[(h,side,regime)],h,20) for h in HORIZONS
            for side in ("buy","sell") for regime in ("up","down")}
    counts=dict(db.execute("select reason,count(*) from marker_fills where batch=? and edition='current' group by reason",(batch,)))
    months=[list(row) for row in db.execute("""select grade,count(*),sum(dates),avg(brier),avg(neutral_brier),avg(mean_absolute_error),avg(zero_error)
                                                from marker_monthly_baselines where batch=? group by grade""",(batch,))]
    return {"batch":batch,"horizons":HORIZONS,"groups":groups,"currentFillReasons":counts,"portfolioMonthlyScores":months,
            "archivedEditionFills":db.execute("select count(*) from marker_fills where batch=? and edition!='current'",(batch,)).fetchone()[0],
            "method":"Actual filled unit vs cash on buys or retaining the same unit on sales. Buys include modeled terminal liquidation using the recorded cost rate. Same-symbol executions collapse within date. Regime uses SPY trailing 21 sessions at decision close. Twenty predeclared comparisons, two-sided Bonferroni t intervals on separated calendar blocks, minimum 20 blocks. Retrospective, conditional on execution; prospective replication required.",
            "monthlyMeaning":"Earlier complete portfolio months predict the next complete portfolio month. Eight neutral pseudo-observations, Brier against 0.25 and absolute return error against zero. This is separate from the action-level marker journal."}


def publish(out, db, batch, snap):
    path=Path(snap["catalog"]["source"]).resolve()
    sink=sqlite3.connect(path.as_uri()+"?mode=rw",uri=True,timeout=240)
    try:
        if sink.execute("select count(*) from trials where id in (1,350540,658125)").fetchone()[0]!=3: raise ValueError("Unexpected destination grid")
        install(sink)
        sink.commit()
        for table in TABLES:
            cursor=db.execute(f"select * from {table} where batch=?",(batch,))
            while block := cursor.fetchmany(4000):
                with sink: sink.executemany(f"insert or ignore into {table} values("+",".join("?"*len(block[0]))+")",block)
            n=sink.execute(f"select count(*) from {table} where batch=?",(batch,)).fetchone()[0]
            if n!=db.execute(f"select count(*) from {table} where batch=?",(batch,)).fetchone()[0]: raise ValueError(table)
            print("Verified",table,n,flush=True)
    finally: sink.close()


def main(out, register):
    os.environ["PRICES_DATA_DIR"]=str(out/"snapshot")
    snap=json.loads((out/"snapshot.json").read_text())
    batch=hashlib.sha256((snap["catalog"]["sha256"]+snap["prices"]["sha256"]+sha(Path(__file__))).encode()).hexdigest()
    src=readonly(out/"snapshot"/STORES["catalog"])
    db=sqlite3.connect(out/"marker-history.sqlite3")
    try:
        install(db)
        saved=db.execute("select report from marker_audits where batch=?",(batch,)).fetchone()
        if not saved:
            load_marks(out,db,batch)
            load_fills(src,db,batch)
            load_months(src,db,batch)
            result=audit(db,batch)
            with db: db.execute("insert into marker_audits values(?,?)",(batch,json.dumps(result,allow_nan=False)))
        else: result=json.loads(saved[0])
        write_json(out/"marker-audit.json",result)
        if register: publish(out,db,batch,snap)
        print("Marker analysis",batch,flush=True)
    finally: db.close(); src.close()


if __name__=="__main__":
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--out",type=Path,default=DEFAULT_OUT)
    parser.add_argument("--register",action="store_true")
    args=parser.parse_args()
    main(args.out.resolve(),args.register)
