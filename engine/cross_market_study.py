"""Offline walk-forward comparison of daily, cash-funded portfolios. No quote or order API."""
import argparse
import json
import math
import os
from pathlib import Path
from types import SimpleNamespace

import numpy as np
import pandas as pd

from cross_market_snapshot import DEFAULT_OUT, STORES, readonly, sha, write_json

HORIZONS = (1, 5, 21, 63, 252)
GRID_REFERENCES = (1, 2, 3)  # Preassigned enumeration slots, independent of campaign returns.
FIRST_YEAR, FIRST_TEST = 2008, 2013
END = "2026-07-08"  # Never open the project's sealed research holdout for selection.
CAPITAL = 10000.
PLAN = {"version":1,"capital":CAPITAL,"firstCohort":FIRST_YEAR,"firstTest":FIRST_TEST,"end":END,
        "maxWeight":.25,"grossTarget":.75,"minADV":2e6,"participation":.001,"maxTrainingDrawdown":.20,
        "maxAnnualTurnover":12,"minTrainingSessions":750,"embargoSessions":1,"horizons":HORIZONS,
        "selection":"largest mean log growth per nonoverlapping horizon after training risk gates",
        "promotion":"positive simultaneous lower paired bound versus best matched comparator, positive doubled-cost lift, verified execution parity, unseen holdout and at least 20 nonoverlapping outcomes",
        "gridIds":GRID_REFERENCES}


def study_inputs(out):
    from market_data import load_panel
    from research import make_strategy
    from universe import CORE_ETFS
    from dataclasses import replace

    db = readonly(out/"snapshot"/STORES["catalog"])
    eligible = readonly(out/"eligibility.sqlite3")
    designs = []
    for id_ in GRID_REFERENCES:
        row = eligible.execute("select verified from verified_eligibility where id=?",(id_,)).fetchone()
        if not row or row[0] != "screen":
            raise ValueError(f"Reference {id_} requires audit before comparison")
        designs.append(json.loads(db.execute("select design from trials where id=?",(id_,)).fetchone()[0]))
    db.close()
    eligible.close()
    names = sorted(set(CORE_ETFS) | {"AAPL","MSFT","UUP","USO","UDN"} | {s for d in designs for s in d["tickers"]})
    panel = load_panel(end=END,tickers=names,database=out/"snapshot"/STORES["prices"])
    # Apply the same per-bar checks at every date. Invalid bars cannot trigger a trade.
    bad = ((panel.low<=0)|(panel.low>np.minimum(panel.close,panel.open))|
           (panel.high<np.maximum(panel.close,panel.open))|(panel.volume<0))
    panel = replace(panel, **{f:getattr(panel,f).mask(bad) for f in ("open","close","high","low","volume")})
    import exchange_calendars as ec
    cal = ec.get_calendar("XNYS",start=panel.dates[0],end=END)
    dates = panel.dates.intersection(cal.sessions.tz_localize(None))
    close, opens = panel.close.loc[dates].copy(), panel.open.loc[dates].copy()
    adv = (panel.volume*panel.close).rolling(20).mean().loc[dates]
    div = panel.dividends.loc[dates].copy()
    # Crypto targets use only completed UTC candles. Fills deliberately wait until
    # the next XNYS date at 00:00 UTC, before that day's stock opening auction.
    crypto = readonly(out/"snapshot"/STORES["crypto"])
    coins = pd.read_sql_query("select * from daily_candles where date<=? order by date",crypto,params=[END],parse_dates=["date"])
    crypto.close()
    for symbol,frame in coins.groupby("symbol"):
        f = frame.set_index("date").asfreq("D")
        valid = (f.low>0)&(f.low<=np.minimum(f.open,f.close))&(f.high>=np.maximum(f.open,f.close))&(f.volume>=0)
        f = f.where(valid)
        name = "spot:"+symbol
        opens[name] = f.open.reindex(dates)
        close[name] = f.close.shift(1).reindex(dates)
        adv[name] = (f.volume*f.close).rolling(20).mean().shift(1).reindex(dates)
        div[name] = 0.
    # An observed gap prevents a signal until the full lookback is available.
    returns = (close+div)/close.shift()-1
    vol = returns.rolling(20).std()
    templates = {}
    targets = []
    for d in designs:
        scoped = sorted(set(d["tickers"])|{"SPY"})
        sub = replace(panel,**{f:getattr(panel,f)[scoped] for f in ("open","high","low","close","volume","dividends","masked_returns")},
                      classes=panel.classes.reindex(scoped))
        strategy = make_strategy(d["family"],d["params"])
        w = strategy.target_weights(sub)[d["tickers"]]
        if d["allocations"]:
            w = w.gt(0).mul(pd.Series(d["allocations"]),axis=1)
        targets.append(w.reindex(index=dates,columns=close.columns,fill_value=0).fillna(0))
    # Signal ensemble uses native target rules. Its portfolio has its own capped sizing and weekly exits.
    templates["grid-ensemble"] = sum(targets)/len(targets)
    templates["cash"] = close*0
    benchmark = pd.DataFrame(0.,index=dates,columns=close.columns)
    benchmark[["SPY","IEF","GLD"]] = .25
    templates["balanced"] = benchmark
    for lookback in (21,63,126):
        gain = np.expm1(np.log1p(returns).rolling(lookback).sum())
        daily_edge = gain/ lookback
        # Require enough projected movement to pay round-trip costs over a five-session hold.
        friction = pd.Series({s:.016 if s.startswith("spot:") else .001 for s in close.columns})
        score = (daily_edge-friction/5).div(vol).where((adv>=2e6)&(daily_edge>friction/5)&(vol>0))
        for universe in ("listed","mixed","spot"):
            subset = [s for s in close if universe=="mixed" or (universe=="spot")==s.startswith("spot:")]
            ranking = score[subset].rank(axis=1,ascending=False,method="first")
            weights = (.08/(vol[subset]*np.sqrt(252))).clip(upper=.25).where(ranking<=3,0)
            if universe=="mixed":
                # Count all coins as one risk group. Aggregate spot target <= one name's allocation.
                spot = [s for s in subset if s.startswith("spot:")]
                weights[spot] = weights[spot].div((weights[spot].sum(axis=1)/.25).clip(lower=1),axis=0)
            templates[f"{universe}-rotation-{lookback}"] = weights.reindex(columns=close.columns,fill_value=0)
    gated = templates["mixed-rotation-63"].copy()
    gated.loc[close.SPY < close.SPY.rolling(100).mean()] *= .5
    templates["mixed-regime-63"] = gated
    return SimpleNamespace(dates=dates,names=list(close),close=close.to_numpy(),open=opens.to_numpy(),
                           div=div.to_numpy(),adv=adv.to_numpy(),vol=vol.to_numpy(),
                           spot=np.array([s.startswith("spot:") for s in close])),templates


def simulate(m, weights, cost_scale, rebalance="weekly", annual_cohorts=True):
    if rebalance not in ("weekly", "monthly"):
        raise ValueError("Unsupported auction cadence")
    from costs import CostModel
    broker = CostModel.for_broker("schwab")
    targets = weights.fillna(0).clip(0,.25).to_numpy()
    qty = np.zeros(len(m.names))
    last = np.zeros_like(qty)
    result = []
    venues = [np.flatnonzero(m.spot),np.flatnonzero(~m.spot)]
    cash = nav = CAPITAL
    for i,d in enumerate(m.dates):
        if d.year<FIRST_YEAR:
            continue
        first = not result or (annual_cohorts and d.year!=m.dates[i-1].year)
        last_day = i==len(m.dates)-1 or (annual_cohorts and m.dates[i+1].year!=d.year)
        if first:
            residual = np.flatnonzero(np.abs(qty)>1e-8)
            if len(residual):
                raise ValueError(f"Open inventory at {d.date()}: {[(m.names[j],qty[j]) for j in residual]}")
            qty.fill(0)
            cash = nav = CAPITAL
        prev = nav
        # Ex-date income accrues to the prior close's holdings.
        income = np.nan_to_num(m.div[i]) @ qty
        # Accrued at the close and unavailable to fund opening purchases.
        previous_day = m.dates[i-1]
        rebalance_due = (d.month != previous_day.month if rebalance == "monthly"
                         else d.isocalendar()[:2] != previous_day.isocalendar()[:2])
        traded = fees = fills = 0
        if first or rebalance_due or last_day:
            ref = m.close[i-1]
            good = (ref>0)&np.isfinite(m.open[i])&(m.open[i]>0)&(m.adv[i-1]>0)
            target = np.divide(targets[i-1]*nav,ref,out=np.zeros_like(qty),where=ref>0)
            target[~m.spot] = np.floor(target[~m.spot])
            if last_day:
                target.fill(0)
            delta = np.where(good & ((target<=qty)|(m.adv[i-1]>=2e6)),target-qty,0)
            for venue in venues:
                for j in sorted(venue[delta[venue]!=0],key=lambda j:delta[j]>0):
                    price = m.open[i,j]
                    order = math.copysign(min(abs(delta[j]),.001*m.adv[i-1,j]/price),delta[j])
                    rate = .008 if m.spot[j] else broker.cost_bps(abs(order)*price,m.adv[i-1,j],m.vol[i-1,j],
                                                                  "buy" if order>0 else "sell",price)/10000
                    rate *= cost_scale
                    if order>0:
                        order = min(order,cash/(price*(1+rate)))
                    if not m.spot[j]:
                        order = math.trunc(order)
                    if abs(order)<1e-10:
                        continue
                    cost = abs(order)*price*rate
                    cash -= order*price+cost
                    qty[j] += order
                    fees += cost
                    traded += abs(order)*price
                    fills += 1
        cash += income
        # Coinbase mark at 00:00 UTC, equity mark at its regular close.
        observed = np.where(m.spot,m.open[i],m.close[i])
        stale = int(((qty>1e-9)&~np.isfinite(observed)).sum())
        last = np.where(np.isfinite(observed),observed,last)
        held = qty@last
        nav = cash+held
        if min(cash,*qty)<-1e-6 or not np.isfinite(nav):
            raise ValueError("Invalid cash-funded ledger")
        result.append((d,nav/prev-1,traded/prev,held/nav,fees,fills,stale))
    return pd.DataFrame(result,columns=["date","r","turn","exposure","cost","fills","stale"]).set_index("date")


def blocks(r,h):
    x=np.asarray(r)
    n=len(x)//h
    return np.expm1(np.log1p(x[:n*h]).reshape(n,h).sum(axis=1))


def stats(book,h):
    r=book.r.to_numpy()
    curve=np.r_[1.,np.cumprod(1+r)]
    vals=blocks(r,h)
    return {"periodReturn":float(curve[-1]-1),"drawdown":float((curve/np.maximum.accumulate(curve)-1).min()),
            "meanHorizonReturn":float(vals.mean()) if len(vals) else None,"p05":float(np.quantile(vals,.05)) if len(vals) else None,
            "sessions":len(r),"nonoverlap":len(vals),"annualTurnover":float(book.turn.mean()*252),"exposure":float(book.exposure.mean()),
            "fills":int(book.fills.sum()),"staleHoldingDays":int(book.stale.sum())}


def run(out):
    os.environ["PRICES_DATA_DIR"]=str(out/"snapshot")
    plan = out/"walk-forward-plan.json"
    write_json(plan,PLAN)
    m,templates=study_inputs(out)
    books={name:{scale:simulate(m,w,scale) for scale in (1,2)} for name,w in templates.items()}
    result={}
    comparators=["cash","balanced","grid-ensemble"]
    for h in HORIZONS:
        chosen,stress,shared,folds=[],[],[],[]
        for year in range(FIRST_TEST,m.dates[-1].year+1):
            rank={}
            pooled={}
            for name,b in books.items():
                train=b[1][b[1].index.year<year].iloc[:-1]  # one-session embargo; all outcome endpoints before it
                s=stats(train,h)
                if s["drawdown"]<-.20 or s["annualTurnover"]>12 or s["sessions"]<750 or s["staleHoldingDays"]:
                    continue
                vals=blocks(train.r,h)
                if len(vals):
                    rank[name]=float(np.log1p(vals).mean()/h)
                    pooled[name]=float(np.log1p(train.r).mean())
            pick=max(rank,key=rank.get)
            joint=max(pooled,key=pooled.get)
            test=books[pick][1][books[pick][1].index.year==year]
            chosen.append(test)
            stress.append(books[pick][2].loc[test.index])
            shared.append(books[joint][1].loc[test.index])
            folds.append({"trainFirst":str(train.index[0].date()),"trainLast":str(train.index[-1].date()),
                          "testFirst":str(test.index[0].date()),"testLast":str(test.index[-1].date()),"choice":pick,
                          "sharedChoice":joint,"eligible":len(rank),"net":stats(test,h)["periodReturn"]})
        oos=pd.concat(chosen)
        metrics=stats(oos,h)
        comparisons={name:stats(books[name][1].loc[oos.index],h) for name in comparators}
        best=max(comparisons,key=lambda name:comparisons[name]["periodReturn"])
        ref=books[best][1].loc[oos.index]
        # Paired circular moving-block bootstrap of daily log excess. Bonferroni across
        # all templates, comparators and reported horizons; conditional on fitted folds.
        diff=(np.log1p(oos.r)-np.log1p(ref.r)).to_numpy()
        rng=np.random.default_rng(12345)
        length=max(h,21)
        sums=np.convolve(np.r_[diff,diff[:length-1]],np.ones(length),mode="valid")[:len(diff)]
        boot=sums[rng.integers(len(sums),size=(20000,math.ceil(len(diff)/length)))].mean(axis=1)/length
        doubled=stats(pd.concat(stress),h)
        doubled_ref=stats(books[best][2].loc[oos.index],h)
        result[h]={**metrics,"strongestComparator":best,"comparators":comparisons,"folds":folds,
                   "lift":metrics["periodReturn"]-comparisons[best]["periodReturn"],
                   "doubleCost":doubled,"doubleCostComparator":doubled_ref,
                   "doubleCostLift":doubled["periodReturn"]-doubled_ref["periodReturn"],"shared":stats(pd.concat(shared),h),
                   "lowerDailyLogLift":float(np.quantile(boot,.05/(len(HORIZONS)*len(templates)*len(comparators)))),
                   "selection":"retain existing dynamic baseline","promotion":False}
    full={name:stats(b[1],1) for name,b in books.items()}
    write_json(out/"walk-forward.json",{"plan":PLAN,"symbols":m.names,"allHistory":full,"results":result,
               "firstInput":str(m.dates[0].date()),"lastInput":str(m.dates[-1].date()),
               "initialCashPerAnnualCohort":CAPITAL,"unseenHoldout":None,"researchSha256":sha(Path(__file__))})
    print("Saved daily walk-forward comparisons to",out,flush=True)


if __name__=="__main__":
    p=argparse.ArgumentParser(description=__doc__)
    p.add_argument("--out",type=Path,default=DEFAULT_OUT)
    run(p.parse_args().out.resolve())
