"""Chronologically score the original designs' reconstructed exposure transitions at every requested horizon."""
import argparse
import hashlib
import json
from pathlib import Path
import sqlite3
import zlib
import numpy as np
from cross_market_markers import HORIZONS
from cross_market_registry import canonical,digest
from cross_market_snapshot import DEFAULT_OUT,readonly,sha,write_json


def scored_events(call, outcomes, h):
    count=call.sum(axis=1)
    days=np.flatnonzero(count)
    if not len(days): return {"signalDates":0,"dates":0,"observations":0,"unresolvedDates":0,"issuedForecastDates":0},[]
    # Issue the call for its entire cross-section. Its label is unavailable if any called leg has no eligible mark.
    full=np.all(~call | np.isfinite(outcomes),axis=1)[days]
    net=np.where(call,outcomes,0).sum(axis=1)[days]/count[days]
    resolved=net[full]
    # A horizon matures at the close h sessions after a target. Reserve an additional close before updating the prior.
    mature=np.searchsorted(days[full]+h,days,side="left")
    ups=np.r_[0,np.cumsum(resolved>0)]
    cumulative=np.r_[0,np.cumsum(resolved)]
    probability=(ups[mature]+4)/(mature+8)
    expected=cumulative[mature]/(mature+8)
    issued=mature>=4
    keep=issued & full
    tape=[[int(d),int(count[d]),float(v) if known else None,float(p) if k else None,float(e) if k else None]
          for d,v,known,p,e,k in zip(days,net,full,probability,expected,issued)]
    return {"signalDates":len(days),"dates":int(full.sum()),"observations":int(count[days[full]].sum()),
            "unresolvedDates":int((~full).sum()),"issuedForecastDates":int(issued.sum()),
            "meanUnitNet":float(resolved.mean()) if len(resolved) else None,"positive":int(ups[-1]),
            "calibratedDates":int(keep.sum()),"brier":float(np.mean((probability[keep]-(net[keep]>0))**2)) if keep.any() else None,
            "neutralBrier":.25 if keep.any() else None,
            "meanAbsoluteError":float(np.mean(abs(expected[keep]-net[keep]))) if keep.any() else None,
            "zeroError":float(np.mean(abs(net[keep]))) if keep.any() else None},tape


def run(out):
    grid=json.loads((out/"grid-signals.json").read_text()); marks=json.loads((out/"marker-audit.json").read_text())
    info=json.loads((out/"snapshot.json").read_text())
    inputs=readonly(out/"grid-signals.sqlite3"); observations=readonly(out/"marker-history.sqlite3")
    db=sqlite3.connect(Path(info["catalog"]["source"]).as_uri()+"?mode=rw",uri=True,timeout=240)
    batch=digest([grid["batch"],marks["batch"],sha(Path(__file__))])
    seen=set()
    try:
        db.execute("create table if not exists grid_marker_score_profiles(batch text,profile text,scores text,tape blob,primary key(batch,profile))")
        db.execute("create table if not exists grid_marker_score_designs(batch text,trial integer,profile text,primary key(batch,trial))")
        db.execute("create table if not exists grid_marker_score_methods(batch text primary key,method text)")
        db.commit()
        seen.update(x[0] for x in db.execute("select profile from grid_marker_score_profiles where batch=?",(batch,)))
        for basket,cal,symbols in inputs.execute("select basket,dates,tickers from grid_signal_calendars where batch=?",(grid["batch"],)):
            names=json.loads(symbols); dates=json.loads(cal); ix={d:i for i,d in enumerate(dates)}
            length=len(dates); n=len(names)
            values=np.full((2,len(HORIZONS),length,n),np.nan)
            for j,symbol in enumerate(names):
                for d,h,end,op,cl,dv in observations.execute("""select day,horizon,end_day,opening,terminal,dividends from marker_marks
                    where batch=? and symbol=? and day>? and end_day<=?""",(marks["batch"],symbol,dates[0],dates[-1])):
                    if d not in ix or end not in ix or ix[end]-ix[d]!=h-1: continue
                    idx=ix[d]-1; band=HORIZONS.index(h); half=.0005
                    values[0,band,idx,j]=(cl*(1-half)+dv)/(op*(1+half))-1
                    values[1,band,idx,j]=(op*(1-half)-cl-dv)/op
            profiles={}; rows=[]
            for path,data in inputs.execute("""select hash,data from grid_signal_paths where hash in
                (select path from grid_signal_designs where batch=? and basket=?)""",(grid["batch"],basket)):
                bits=zlib.decompress(data)[2*length*n:]
                key=hashlib.sha256(symbols.encode()+cal.encode()+bits).hexdigest()
                profiles[path]=key
                if key in seen: continue
                long=np.unpackbits(np.frombuffer(bits,dtype="u1"),count=n*length).reshape(length,n).astype(bool)
                before=np.vstack((long[:1],long[:-1]))
                detail={}; tape={}
                for side,trigger,base in (("enter",long & ~before,values[0]),("exit",before & ~long,values[1])):
                    for h,returns in zip(HORIZONS,base):
                        label=f"{h}/{side}"; detail[label],tape[label]=scored_events(trigger,returns,h)
                rows.append((batch,key,canonical(detail),zlib.compress(canonical(tape).encode(),1)))
                seen.add(key)
            mappings=[(batch,i,profiles.get(p)) for i,p in inputs.execute("select trial,path from grid_signal_designs where batch=? and basket=?",(grid["batch"],basket))]
            with db:
                db.executemany("insert or ignore into grid_marker_score_profiles values(?,?,?,?)",rows)
                db.executemany("insert or ignore into grid_marker_score_designs values(?,?,?)",mappings)
        total,with_profile=db.execute("select count(*),count(profile) from grid_marker_score_designs where batch=?",(batch,)).fetchone()
        if total!=sum(grid["grades"].values()) or with_profile!=grid["grades"]["reconstructed native targets"]: raise ValueError("Incomplete rule score coverage")
        summary={f"{h}/{side}":{"withOutcomes":0,"withForecasts":0,"beatNeutralBrier":0,"brierSum":0.0}
                 for h in HORIZONS for side in ("enter","exit")}
        for (raw,) in db.execute("select scores from grid_marker_score_profiles where batch=?",(batch,)):
            for label,score in json.loads(raw).items():
                group=summary[label]
                group["withOutcomes"]+=int(score["dates"]>0)
                brier=score.get("brier")
                if brier is not None:
                    group["withForecasts"]+=1
                    group["beatNeutralBrier"]+=int(brier<.25)
                    group["brierSum"]+=brier
        for group in summary.values():
            numerator=group.pop("brierSum")
            group["meanProfileBrier"]=numerator/group["withForecasts"] if group["withForecasts"] else None
        method={"batch":batch,"grid":grid["batch"],"marks":marks["batch"],"designs":total,"scoredHistories":with_profile,"profiles":len(seen),"profileSummary":summary,
                "clock":"Decision close, next regular open to the horizon close. All marker dates are retained. A label requires eligible marks inside the original development period for every called instrument. Missing or unfinished labels remain null. Entry compares a unit vs cash and exit compares sale vs retaining it. Five basis points modeled per side when trading. Positive-to-positive resizing and stops require funded ledger evidence.",
                "forecast":"After at least four earlier matured marker dates, estimate sign frequency and mean return with eight neutral pseudo-observations. An additional decision close separates fitting and the next label. This is an analyst-created baseline. Zero matured observations remain explicit.",
                "tapeColumns":["decisionIndexInGridCalendar","numberOfInstruments","meanUnitNet","priorPPositive","priorExpectedNet"]}
        with db: db.execute("insert or ignore into grid_marker_score_methods values(?,?)",(batch,canonical(method)))
        write_json(out/"rule-scores.json",method)
        print("Verified",with_profile,"reconstructed rule score histories across",len(seen),"distinct profiles")
    finally: db.close(); inputs.close(); observations.close()


if __name__=="__main__":
    p=argparse.ArgumentParser(description=__doc__); p.add_argument("--out",type=Path,default=DEFAULT_OUT)
    run(p.parse_args().out.resolve())
