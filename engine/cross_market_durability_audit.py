"""Measure the archived native portfolios in market conditions known at the previous close."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import sqlite3
import zlib

import numpy as np
import pandas as pd
from scipy.stats import t

from cross_market_registry import canonical, digest
from cross_market_snapshot import DEFAULT_OUT, STORES, readonly, sha, write_json


def period(returns):
    if returns.empty: return None
    wealth=np.exp(np.log1p(returns).cumsum())
    peak=np.maximum(1.,wealth.cummax())
    return {"sessions":len(returns),"net":float(wealth.iloc[-1]-1),"maxDrawdown":float((wealth/peak-1).min())}


def regime_intervals(returns,states):
    quarters=returns.index.to_period("Q")
    groups={}; result={}
    for name in ("falling","sideways","rising","other"):
        mask=states.isin(["sideways","rising"]) if name=="other" else states.eq(name)
        sums=returns.where(mask,0.).groupby(quarters).sum().to_numpy()
        count=mask.groupby(quarters).sum().to_numpy()
        if not count.sum(): continue
        mean=sums.sum()/count.sum()
        # The ratio of sums weights days equally even when a quarter contains few days of this regime.
        groups[name]=(mean,(sums-count*mean)/count.mean(),int(np.count_nonzero(count)))
    if "falling" in groups and "other" in groups:
        a,b=groups["falling"],groups["other"]
        groups["fallingMinusOther"]=(a[0]-b[0],a[1]-b[1],min(a[2],b[2]))
    for name,(mean,score,active) in groups.items():
        if name=="other": continue
        n=len(score)
        bounds=None
        if n>=20 and active>=20:
            variance=score@score/n+sum(2*(1-lag/3)*np.dot(score[lag:],score[:-lag])/n for lag in (1,2))
            width=t.ppf(1-.05/8,n-1)*np.sqrt(max(0.,variance)/(n-1))
            bounds=[float(mean-width),float(mean+width)]
        result[name]={"meanDaily":float(mean),"calendarQuarters":n,"exposedQuarters":active,"simultaneous95":bounds}
    return result


def archive_scores(out):
    import cross_market_forecast_journal as journal
    import cross_market_rule_scores as rules
    snapshot=json.loads((out/"snapshot.json").read_text())
    long=readonly(out/"long-grid.sqlite3")
    try: batch=hashlib.sha256(long.execute("select signature from inputs").fetchone()[0].encode()).hexdigest()
    finally: long.close()
    version=hashlib.sha256(Path(journal.__file__).read_bytes()+Path(rules.__file__).read_bytes()).hexdigest()
    db=sqlite3.connect(Path(snapshot["catalog"]["source"]).as_uri()+"?mode=rw",uri=True,timeout=240)
    try:
        db.execute("""create table if not exists research_durability_scores
            (batch text,trial integer,source text,implementation text,summary text,data blob,
             primary key(batch,trial,source,implementation))""")
        pending=db.execute("""select j.trial,j.digest from research_durability_journals j
            left join research_durability_scores s on s.batch=j.batch and s.trial=j.trial and s.source=j.digest
            and s.implementation=? where j.batch=? and s.trial is null order by j.trial""",(version,batch)).fetchall()
        for trial,source in pending:
            blob=db.execute("select data from research_durability_journals where batch=? and trial=? and digest=?",
                            (batch,trial,source)).fetchone()[0]
            if hashlib.sha256(blob).hexdigest()!=source: raise ValueError(f"Damaged journal for {trial}")
            scored=journal.forecast_record(json.loads(zlib.decompress(blob)))
            if scored["implementation"]!=version: raise ValueError("Forecast implementation changed during replay")
            with db:
                db.execute("insert or ignore into research_durability_scores values(?,?,?,?,?,?)",
                           (batch,trial,source,version,canonical(scored["scores"]),zlib.compress(canonical(scored).encode(),1)))
        aggregate={}; n=0
        for (raw,) in db.execute("select summary from research_durability_scores where batch=? and implementation=?",(batch,version)):
            n+=1
            for label,rec in json.loads(raw).items():
                accum=aggregate.setdefault(label,{"signals":0,"resolved":0,"calibrated":0,"designsWithScoredForecasts":0})
                accum["signals"]+=rec["signalDates"]; accum["resolved"]+=rec["dates"]
                accum["calibrated"]+=rec.get("calibratedDates",0)
                accum["designsWithScoredForecasts"]+=int(rec.get("calibratedDates",0)>0)
        expected=db.execute("select count(*) from research_durability_journals where batch=?",(batch,)).fetchone()[0]
        if n!=expected: raise ValueError("Incomplete funded long-history score coverage")
        write_json(out/"durability-scores.json",{"journalBatch":batch,"forecastImplementation":version,"designs":n,
                   "horizons":aggregate,"method":"Sum of archived design/decision dates. Several designs can share a market date. A full 252-session outcome and four earlier matured calls are required for a scored annual probability."})
        print("Verified long-history forecast archives for",n,"original designs")
    finally: db.close()


def run(out):
    os.environ["PRICES_DATA_DIR"]=str(out/"snapshot")
    from market_data import load_panel
    snap=json.loads((out/"snapshot.json").read_text())
    selected=json.loads((out/"catalog-selection.json").read_text())["latestResearchShortlist"]
    audited=json.loads((out/"native-conditions.json").read_text())["ids"]
    long=readonly(out/"long-grid.sqlite3")
    eligibility=readonly(out/"eligibility.sqlite3")
    try:
        batch=hashlib.sha256(long.execute("select signature from inputs").fetchone()[0].encode()).hexdigest()
        ids=[i for i in sorted(set(audited)|set(selected)) if eligibility.execute(
            "select verified from verified_eligibility where id=?",(i,)).fetchone()[0]=="screen"]
    finally: long.close(); eligibility.close()
    db=sqlite3.connect(Path(snap["catalog"]["source"]).as_uri()+"?mode=rw",uri=True,timeout=240)
    try:
        spy=load_panel(end="2026-07-08",tickers=["SPY"],min_avg_price=0,min_avg_dollar_volume=0,
                       database=out/"snapshot"/STORES["prices"]).total_return()["SPY"]
        trend=np.expm1(np.log1p(spy).rolling(63,min_periods=63).sum().shift(1))
        regimes=pd.Series(np.select([trend.lt(-.05),trend.gt(.05)],["falling","rising"],default="sideways"),index=spy.index).where(trend.notna())
        all_dates={}; details={}
        for i in ids:
            row=db.execute("select digest,data from research_durability_journals where batch=? and trial=?",(batch,i)).fetchone()
            if not row: raise ValueError(f"Awaiting the archived durability journal for {i}")
            if hashlib.sha256(row[1]).hexdigest()!=row[0]: raise ValueError(f"Damaged journal for {i}")
            record=json.loads(zlib.decompress(row[1]))
            equity=pd.Series(record["equity"],index=pd.DatetimeIndex(record["dates"]),dtype=float)
            if equity.isna().any() or (equity<=0).any() or not equity.index.is_unique: raise ValueError(f"Invalid equity history for {i}")
            returns=equity.pct_change(fill_method=None).dropna()
            pre=returns.loc[returns.index<"2025-07-08"]
            states=regimes.reindex(pre.index)
            by_regime={}
            for name in ("falling","sideways","rising"):
                values=pre.loc[states.eq(name)]
                by_regime[name]={"days":len(values),"meanNet":float(values.mean()) if len(values) else None,
                                 "positiveDays":int((values>0).sum())}
            path=hashlib.sha256(pre.index.asi8.tobytes()+pre.to_numpy().astype("<f8").tobytes()).hexdigest()
            all_dates[path]=pre
            details[i]={"journal":row[0],"priorPath":path,"first":str(equity.index[0].date()),"last":str(equity.index[-1].date()),
                        "preCampaign":period(pre),"campaign":period(returns.loc["2025-07-08":]),"priorRegimes":by_regime}
        frame=pd.concat(all_dates,axis=1,join="inner")
        if frame.empty: raise ValueError("No common pre-campaign calendar")
        avg=frame.mean(axis=1)
        states=regimes.reindex(frame.index)
        totals={}
        for name in ("falling","sideways","rising"):
            dates=avg.loc[states.eq(name)]
            totals[name]={"days":len(dates),"meanNet":float(dates.mean()) if len(dates) else None,
                          "positiveDates":int((dates>0).sum())}
        report={"batch":digest([batch,ids,sha(Path(__file__))]),"journalBatch":batch,"trials":len(ids),"distinctPriorPaths":len(all_dates),
                "shortlist":selected,"commonPriorStart":str(frame.index[0].date()),"commonPriorEnd":str(frame.index[-1].date()),
                "commonPriorSessions":len(frame),"priorRegimes":totals,"designs":details,
                "regimeUncertainty":regime_intervals(avg,states),
                "intervalMethod":"Quarter-cluster ratio-of-sums estimates, Bartlett HAC with two quarterly lags, minimum 20 exposed quarters. Approximate simultaneous 95% t intervals across the three regimes and falling minus the other two regimes. Both endpoint quarters are included. Conditional on the retrospectively selected cohort.",
                "method":"Native funded daily equity after modeled costs. The sample is the earlier stratified audit, including the final three research IDs. Each distinct prior equity return path receives equal weight on dates common to every path. A falling or rising regime uses the preceding 63 completed SPY total returns below -5% or above +5%. Other valid dates are sideways. Cash earns zero. Per-design regime results use each design's available calendar. Design selection is retrospective. Native ex-date and universe limitations apply."}
        with db:
            db.execute("create table if not exists research_durability_audits(batch text primary key,report text)")
            db.execute("insert or ignore into research_durability_audits values(?,?)",(report["batch"],canonical(report)))
        write_json(out/"durability-audit.json",report)
        print("Reconciled",len(ids),"stratified long-history portfolios and",len(frame),"shared prior sessions")
    finally: db.close()


if __name__=="__main__":
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--out",type=Path,default=DEFAULT_OUT)
    parser.add_argument("--scores",action="store_true")
    args=parser.parse_args()
    if args.scores: archive_scores(args.out.resolve())
    else: run(args.out.resolve())
