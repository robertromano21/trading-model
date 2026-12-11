"""Screen cash-funded ETF portfolio designs in resumable, deterministic batches."""
import argparse
from itertools import product
import json
import os
from pathlib import Path
import sqlite3
import time
import zlib
import hashlib

import numpy as np
import pandas as pd

from costs import CostModel
from cross_market_snapshot import DEFAULT_OUT, ROOT, readonly, sha, write_json
from cross_market_study import study_inputs, simulate, END


BASKETS = {
    "global": "SPY EFA EEM IEF TLT GLD USO UUP",
    "domestic": "SPY IWM QQQ DIA IEF GLD",
    "sectors": "XLB XLE XLF XLI XLK XLP XLU XLV XLY",
    "cyclicals": "XLB XLE XLF XLI XLY IEF GLD",
    "defensives": "XLP XLU XLV IEF TLT GLD",
    "rates-dollar": "SPY IEF TLT GLD UUP UDN",
    "real-assets": "GLD USO XLE XLB IEF UUP",
    "global-stocks": "SPY IWM QQQ DIA EFA EEM",
    "growth-defense": "QQQ XLK XLV XLP IEF GLD",
    "international-defense": "EFA EEM SPY UUP GLD IEF",
    "inflation-growth": "IWM XLI XLE XLB USO GLD TLT",
    "liquid-core": "SPY QQQ IWM TLT GLD USO UUP",
}
SCORES = ("trend21","trend63","trend126","trend252","multi-trend","skip-month","risk-trend63",
          "risk-trend126","pullback5","pullback10","pullback21","breakout21","breakout63",
          "min-volatility","downside-risk","trend-acceleration")
FILTERS = ("none","sma63","sma126","sma200")
SIZES = ("equal","inverse-volatility","volatility-target")
REGIMES = ("unconditional","halve-below-spy-200")
CADENCES = ("weekly","monthly")
PARAMS = np.array(list(product(range(len(SCORES)), range(len(FILTERS)), (1,2,3),
                               range(len(SIZES)), range(len(REGIMES)))),dtype=np.int16)
PLAN = {"version":1, "end":END,"baskets":BASKETS,"ranks":SCORES,"filters":FILTERS,"sizes":SIZES,
        "maxPositions":[1,2,3],"regimes":REGIMES,"cadences":CADENCES,"initialContinuousCapital":10000,
        "maxName":.25,"maxGrossTarget":.75,"minAverageDollarVolume":2e6,"maxParticipation":.001,
        "development":"2008-2012 initial training; 2013 through July 8 2026 successive test years",
        "promotion":"Offline discovery only. Require comparable executable policy, independently positive risk-adjusted after-cost evidence and new holdout.",
        "paperActions":["buy funded shares","sell or close held shares","rotate","reduce to cash"],
        "paperConditions":["listed ETF and current eligible session","fresh two-sided quote and depth","reproducible prior close features",
                           "whole-share buying power and risk limits","weekly/monthly next-open adapter and carry parity"],
        "unsupportedActions":["uncovered short","derivative order"],"forwardEligible":False}


def pack(a):
    return zlib.compress(np.ascontiguousarray(a).tobytes(),1)


def features(m, names):
    ix=[m.names.index(s) for s in names]
    def frame(a):
        return pd.DataFrame(a[:,ix],index=m.dates,columns=names)
    close=frame(m.close)
    r=(close+frame(m.div))/close.shift()-1
    gains={n:np.expm1(np.log1p(r).rolling(n).sum()) for n in (5,10,21,63,126,252)}
    vol=r.rolling(20).std()
    signals=[gains[n] for n in (21,63,126,252)] + [
        (gains[21]+gains[63]+gains[252])/3,(1+gains[252])/(1+gains[21])-1,
        gains[63]/vol,gains[126]/vol,*[-gains[n] for n in (5,10,21)],
        close/close.rolling(21).max(),close/close.rolling(63).max(),-vol,
        -r.clip(upper=0).pow(2).rolling(63).mean(),gains[21]-gains[126]/6]
    valid=(frame(m.adv)>=2e6)&(vol>0)&(close>0)
    ranks=np.stack([s.where(valid).rank(axis=1,ascending=False,method="first").fillna(99).to_numpy(np.int8)
                    for s in signals],axis=1)
    gates=np.stack([valid, *[valid & (close>close.rolling(n).mean()) for n in (63,126,200)]],axis=1)
    spy=pd.Series(m.close[:,m.names.index("SPY")],index=m.dates)
    return ix,ranks,gates,vol.to_numpy(),(spy<spy.rolling(200).mean()).to_numpy()


def targets(i, arrays, params=PARAMS):
    _,ranks,gates,vol,defensive=arrays
    score,gate,k,size,regime=params.T
    eligible=(ranks[i,score]<=k[:,None]) & gates[i,gate]
    risk=np.divide(1.,vol[i],out=np.zeros_like(vol[i]),where=vol[i]>0)
    inverse=eligible*risk
    denom=inverse.sum(axis=1,keepdims=True)
    inverse=np.divide(inverse,denom,out=np.zeros_like(inverse),where=denom>0)
    weights=np.where(size[:,None]==0,.25,np.where(size[:,None]==1,
                     np.minimum(.25,inverse*k[:,None]*.25),np.minimum(.25,risk*.04/np.sqrt(252))))
    return weights*eligible*np.where((regime==1)&defensive[i],.5,1.)[:,None]


def run_books(m, arrays, cadence, params=PARAMS, observe=None):
    ix=arrays[0]
    opens,closes,div,adv,vol=(v[:,ix] for v in (m.open,m.close,m.div,m.adv,m.vol))
    dates=m.dates
    live=np.flatnonzero(dates.year>=2008)
    n,assets=len(params),len(ix)
    qty=np.zeros((2,n,assets))
    cash=np.full((2,n),10000.)
    nav=cash.copy()
    last=np.zeros(assets)
    daily=np.empty((2,n,len(live)),dtype=np.float64)
    fills=np.zeros((n,len(live)),dtype=np.int16)
    traded=np.zeros((n,len(live)),dtype=np.float32)
    exposure=np.zeros_like(traded)
    stale=np.zeros(n,dtype=np.int32)
    broker=CostModel.for_broker("schwab")
    scales=np.array([[1.],[2.]])
    for idx,i in enumerate(live):
        d=dates[i]
        first=idx==0
        final=i==len(dates)-1
        if first:
            if qty.any():
                raise ValueError("Missing year-end liquidation")
            cash.fill(10000.)
            nav.fill(10000.)
        previous=nav
        income=(qty*np.nan_to_num(div[i])).sum(axis=2)
        change=(d.month!=dates[i-1].month if cadence=="monthly" else
                d.isocalendar()[:2]!=dates[i-1].isocalendar()[:2])
        if first or change or final:
            w=targets(i-1,arrays,params)
            ref=closes[i-1]
            desired=np.floor(np.divide(w[None,:,:]*nav[:,:,None],ref,out=np.zeros_like(qty),where=ref>0))
            if final:
                desired.fill(0)
            ok=(ref>0)&(opens[i]>0)&(adv[i-1]>0)
            delta=np.where(ok & ((desired<=qty)|(adv[i-1]>=2e6)),desired-qty,0)
            if observe is not None:
                before=qty[0].copy()
                asset_cost=np.zeros_like(before)
            for direction in (-1,1):
                for j in np.argsort(ix):
                    if not ok[j] or not np.any(delta[:,:,j]*direction>0):
                        continue
                    price=opens[i,j]
                    liquidity=adv[i-1,j]
                    sigma=vol[i-1,j]
                    if not np.isfinite(sigma) or sigma<=0:
                        sigma=broker.default_daily_vol
                    units=np.clip(delta[:,:,j]*direction,0,.001*liquidity/price)
                    value=units*price
                    rate=broker.half_spread_bps(liquidity)/10000+broker.impact_coef*sigma*np.sqrt(value/liquidity)
                    if direction<0:
                        reg=np.minimum(broker.taf_per_share*units,broker.taf_max)
                        rate+=broker.sec_fee_per_million/1e6+np.divide(reg,value,out=np.zeros_like(reg),where=value>0)
                    rate*=scales
                    if direction>0:
                        units=np.minimum(units,np.maximum(0,cash/(price*(1+rate))))
                    units=np.floor(units)
                    value=units*price
                    cash-=value*(direction+rate)
                    qty[:,:,j]+=direction*units
                    if observe is not None:
                        asset_cost[:,j]+=value[0]*rate[0]
                    fills[:,idx]+=units[0]>0
                    traded[:,idx]+=value[0]/previous[0]
            if observe is not None:
                observe(i,np.zeros_like(w) if final else w,before,desired[0],qty[0],asset_cost)
        cash+=income
        stale+=np.any((qty[0]>0)&~np.isfinite(closes[i]),axis=1)
        last=np.where(np.isfinite(closes[i]),closes[i],last)
        held=(qty*last).sum(axis=2)
        nav=cash+held
        if np.any(cash<-.000001) or not np.isfinite(nav).all():
            raise ValueError("Noncash-funded or unpriced book")
        daily[:,:,idx]=nav/previous-1
        exposure[:,idx]=held[0]/nav[0]
    return dates[live],daily,fills,traded,exposure,stale


def describe(basket,cadence,row):
    signal,gate,k,size,regime=map(int,row)
    return {"basket":basket,"symbols":BASKETS[basket].split(),"cadence":cadence,"signal":SCORES[signal],
            "filter":FILTERS[gate],"maxPositions":k,"sizing":SIZES[size],"regime":REGIMES[regime]}


def simulation_signature(out,source_hash):
    snap=json.loads((out/"snapshot.json").read_text())
    return hashlib.sha256(json.dumps([PLAN,snap["prices"]["sha256"],source_hash,
        sha(ROOT/"engine/cross_market_study.py"),sha(ROOT/"engine/costs.py")],sort_keys=True).encode()).hexdigest()


def run(out):
    os.environ["PRICES_DATA_DIR"]=str(out/"snapshot")
    write_json(out/"expanded-plan.json",PLAN)
    signature=simulation_signature(out,sha(Path(__file__)))
    db=sqlite3.connect(out/"expanded-ledgers.sqlite3")
    db.executescript("""create table if not exists metadata(signature text primary key);
        create table if not exists curves(id text primary key, batch text, design text, result text, path_hash text, daily blob, stress blob);
        create index if not exists batch_curves on curves(batch);""")
    previous=db.execute("select signature from metadata").fetchone()
    if previous and previous[0]!=signature:
        preceding=simulation_signature(out,"ebf2a97fba04fdc0f741c84e1b34690dfb0ed6eb41ebfa90dc3461ec20b9ff83")
        if previous[0]!=preceding or db.execute("select count(*) from curves").fetchone()[0]!=len(BASKETS)*len(CADENCES)*len(PARAMS):
            raise ValueError("Expanded search inputs changed. Use a new output directory.")
        signature=previous[0]
    with db:
        db.execute("insert or ignore into metadata values(?)",(signature,))
    m,_=study_inputs(out)
    started=time.perf_counter()
    for basket,names in BASKETS.items():
        arrays=features(m,names.split())
        for cadence in CADENCES:
            batch=basket+"."+cadence
            if db.execute("select count(*) from curves where batch=?",(batch,)).fetchone()[0]==len(PARAMS):
                continue
            dates,daily,fills,turn,exp,stale=run_books(m,arrays,cadence)
            # Independently compare a complete candidate ledger with the existing
            # scalar simulator on both fee scales before accepting each batch.
            j=(sum(map(ord,batch))*47)%len(PARAMS)
            weights=pd.DataFrame(0.,index=m.dates,columns=m.names)
            sample=np.concatenate([targets(i,arrays,PARAMS[j:j+1]) for i in range(len(m.dates))])
            weights.loc[:,names.split()]=sample
            for scale in (1,2):
                check=simulate(m,weights,scale,cadence,annual_cohorts=False)
                if not np.allclose(check.r.to_numpy(),daily[scale-1,j],rtol=0,atol=1e-10):
                    gap=np.abs(check.r.to_numpy()-daily[scale-1,j])
                    first=np.flatnonzero(gap>1e-10)[0]
                    raise ValueError(f"Native daily ledger parity failed for {batch} scale {scale} at {dates[first]}: {gap[first]}")
            if not np.array_equal(check.index,dates):
                raise ValueError("Mismatched accounting dates")
            years=sorted(map(int,set(dates.year)))
            test=np.flatnonzero(dates.year>=2013)[0]
            testret=daily[:,:,test:]
            cumulative=np.cumprod(1+testret,axis=2)
            peak=np.maximum.accumulate(np.maximum(cumulative,1.),axis=2)
            dd=np.min(cumulative/peak-1,axis=2)
            periods=np.stack([np.prod(1+daily[:,:,dates.year==y],axis=2)-1 for y in years],axis=2)
            annual_turn=np.stack([turn[:,dates.year==y].mean(axis=1)*252 for y in years],axis=1)
            annual_fills=np.stack([fills[:,dates.year==y].sum(axis=1) for y in years],axis=1)
            rows=[]
            for j,p in enumerate(PARAMS):
                design=describe(basket,cadence,p)
                key=f"xm.grid1.{basket}.{cadence}.{j+1:04}"
                base_curve=np.rint(daily[0,j]*1e9).astype("<i4")
                stress_curve=np.rint(daily[1,j]*1e9).astype("<i4")
                path=hashlib.sha256(base_curve.tobytes()+fills[j].astype("<i2").tobytes()).hexdigest()
                result={"testNet":float(cumulative[0,j,-1]-1),"doubleCostNet":float(cumulative[1,j,-1]-1),
                        "maxDrawdown":float(dd[0,j]),"fills":int(fills[j,test:].sum()),
                        "annualTurnover":float(turn[j,test:].mean()*252),"exposure":float(exp[j,test:].mean()),
                        "staleHoldingDays":int(stale[j]),"gainDays":int((testret[0,j]>0).sum()),
                        "lossDays":int((testret[0,j]<0).sum()),"cashOrFlatDays":int((testret[0,j]==0).sum()),
                        "years":years,"annualNet":periods[0,j].tolist(),"annualNetDoubleCost":periods[1,j].tolist(),
                        "turnoverByYear":annual_turn[j].tolist(),"fillsByYear":annual_fills[j].tolist(),
                        "testStart":str(dates[test].date()),"testEnd":END,"afterCost":True,"forwardEligible":False}
                rows.append((key,batch,json.dumps(design),json.dumps(result),path,pack(base_curve),pack(stress_curve)))
            with db:
                db.executemany("insert into curves values(?,?,?,?,?,?,?)",rows)
            write_json(out/"expanded-dates.json",list(dates.strftime("%Y-%m-%d")))
            print(batch,len(rows),"registered locally, parity passed",round(time.perf_counter()-started,1),"s",flush=True)
    db.close()
    from cross_market_grid_tapes import archive
    archive(out,False)


if __name__=="__main__":
    p=argparse.ArgumentParser(description=__doc__)
    p.add_argument("--out",type=Path,default=DEFAULT_OUT)
    run(p.parse_args().out.resolve())
