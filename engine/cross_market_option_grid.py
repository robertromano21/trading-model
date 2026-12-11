"""Run funded whole-contract option strategies on actual ETF histories using modeled premiums."""
import argparse
from collections import Counter
from dataclasses import replace
from datetime import timedelta
from itertools import product
import json
import os
from pathlib import Path
import sqlite3

import numpy as np
import pandas as pd
from cross_market_options import STRUCTURES
from cross_market_snapshot import DEFAULT_OUT, ROOT, sha, write_json
from cross_market_registry import canonical, digest
from cross_market_study import study_inputs, END
from options_book import OptionsBook, OptionsConfig, ModelPricer, RiskRefusal
from options_pricing import build_strategy


SYMBOLS=("SPY","IWM","GLD","XLF","XLU","IEF")
SIGNALS=("all","above-trend","below-trend","volatility-expansion")
VARIANTS=(("unit",2),("unit",5),("unit",10),("growth",2),("growth",5),("growth",10),("bracket",10))
PLAN={"symbols":SYMBOLS,"structures":STRUCTURES,"calendarDaysToExpiry":[21,35,63],"strikeWidths":[.025,.05],
      "signals":SIGNALS,"sizingAndMaximumHoldingSessions":VARIANTS,"rebalance":"first equity session of each calendar quarter",
      "growthSizing":"Choose 0 through 4 packages by shrunk mean log growth from up to 24 earlier closed one-package observations under doubled modeled friction. At least 8 matured observations. Eight extra adverse outcomes of minus 1% each penalize sparse histories. Recheck native buying power, delta, vega and risk caps.",
      "capital":10000,"pricing":"native ModelPricer, ETF spreads and option fees, volatility from 20 preceding closes",
      "risk":"native cash OptionsBook defaults, one package at a time, whole contracts",
      "comparison":"same admitted stock leg held over the same interval or cash for standalone structures",
      "stress":"same admitted fills, an additional modeled spread crossing and per-leg fees on entry and exit",
      "limits":"Synthetic series, strikes and expiries. Early-assignment and gap-to-expiry events are excluded from forward eligibility. Stock-leg spreads and dividends are modeled. No reconstructed historical implied-volatility surface."}


def run(out):
    os.environ["PRICES_DATA_DIR"]=str(out/"snapshot")
    snap=json.loads((out/"snapshot.json").read_text())
    m,_=study_inputs(out)
    db=sqlite3.connect(out/"option-grid-funded.sqlite3")
    db.executescript("""create table if not exists meta(signature text primary key);
        create table if not exists runs(id text primary key,symbol text,design text,result text);""")
    code={p:sha(ROOT/"engine"/p) for p in ("cross_market_option_grid.py","options_book.py","options_pricing.py","cross_market_options.py")}
    sig=digest([PLAN,snap["prices"]["sha256"],code,END])
    old=db.execute("select signature from meta").fetchone()
    if old and old[0]!=sig: raise ValueError("Option model inputs changed. Use a new output directory.")
    with db: db.execute("insert or ignore into meta values(?)",(sig,))
    write_json(out/"option-grid-plan.json",{"plan":PLAN,"signature":sig,"code":code})
    dates=m.dates
    stamps=dates.strftime("%Y-%m-%d").tolist()
    years=dates.year.to_numpy()
    starts=[i for i in range(1,len(dates)-10) if years[i]>=2008 and dates[i].quarter!=dates[i-1].quarter]
    mark_days=np.flatnonzero(years>=2013)
    for sym in SYMBOLS:
        if db.execute("select count(*) from runs where symbol=?",(sym,)).fetchone()[0]==len(STRUCTURES)*24*len(VARIANTS): continue
        j=m.names.index(sym)
        spots,opens,div=m.close[:,j],m.open[:,j],m.div[:,j]
        vol=pd.Series((spots+div)/np.roll(spots,1)-1).rolling(20).std()*np.sqrt(252)
        longvol=vol.rolling(63).mean()
        trend=pd.Series(spots).rolling(100).mean()
        vol_by_day=dict(zip(stamps,vol.shift(1)))
        pricer=ModelPricer(lambda day,_:vol_by_day[str(day)[:10]])
        from functools import lru_cache
        original_quote=pricer.quote
        @lru_cache(maxsize=16384)
        def quoted(kind,strike,expiration,day,spot):
            from options_pricing import Leg
            return original_quote(sym,Leg(kind,1,strike,expiration),day,spot)
        pricer.quote=lambda u,l,d,s: quoted(l.kind,l.strike,l.expiration,d,s)
        for shape in STRUCTURES:
            shadow={}
            for (mode,holding),target,wing,signal in product(VARIANTS,PLAN["calendarDaysToExpiry"],PLAN["strikeWidths"],SIGNALS):
                label=f"xm.opt1.{sym}.{shape}.{target}.{round(wing*1000)}.{signal}.{mode}-{holding}"
                design={"symbol":sym,"shape":shape,"dte":target,"wing":wing,"signal":signal,"sizing":mode,"maxHoldingSessions":holding}
                existing=db.execute("select result from runs where id=?",(label,)).fetchone()
                if existing:
                    if mode=="unit": shadow[holding,target,wing,signal]=json.loads(existing[0])["trades"]
                    continue
                book=OptionsBook(OptionsConfig(enabled=True,account_type="cash"))
                marks=np.full(len(dates),np.nan)
                friction=np.zeros(len(dates))
                comparator=np.zeros(len(dates))
                reasons=Counter()
                trades=[]
                for i in starts:
                    if not np.isfinite(vol.iloc[i-1]) or vol.iloc[i-1]<=0 or not np.isfinite(spots[i-1]): continue
                    triggered={"all":True,"above-trend":spots[i-1]>trend.iloc[i-1],"below-trend":spots[i-1]<trend.iloc[i-1],
                               "volatility-expansion":vol.iloc[i-1]>1.25*longvol.iloc[i-1]}
                    if not triggered[signal]: continue
                    if not np.isfinite(opens[i]) or opens[i]<=0:
                        reasons["missing entry"]+=1
                        continue
                    base=spots[i-1]
                    atm=max(.5,round(base*2)/2)
                    width=max(.5,round(base*wing*2)/2)
                    k=atm
                    if shape in ("long_call","covered_call"): k=atm+width
                    elif shape in ("long_put","protective_put","cash_secured_put"): k=max(.5,atm-width)
                    elif shape=="straddle" and wing==.05: k=atm+width
                    expiration=(dates[i]+timedelta(days=target)).date().isoformat()
                    legs=build_strategy(shape,base,expiration,strikes={"k":k},width=width)
                    day=stamps[i]
                    before=book.cash
                    fees=book.fees_paid
                    contracts=1
                    if mode=="growth":
                        prior=[t for t in shadow[holding,target,wing,signal] if t["exit"]<day][-24:]
                        if len(prior)<8:
                            reasons["fewer than eight prior closed reference packages"]+=1
                            continue
                        sample=np.array([(t["pnl"]-t["extraFriction"])/max(book.cash,1.) for t in prior]+[-.01]*8)
                        scores=[np.log1p(k*sample).mean() if np.all(1+k*sample>0) else -np.inf for k in range(5)]
                        contracts=int(np.argmax(scores))
                        if not contracts:
                            reasons["cash maximized estimated log growth"]+=1
                            continue
                    unit_legs=legs
                    while contracts:
                        legs=[replace(l,qty=l.qty*contracts) for l in unit_legs]
                        stock_units=sum(l.qty for l in legs if l.kind=="stock")
                        try:
                            opening_fees=0.
                            for leg in legs:
                                if leg.kind!="stock":
                                    q=pricer.quote(sym,leg,day,opens[i])
                                    opening_fees+=book.fees.fee(abs(leg.qty),q["ask"] if leg.qty>0 else q["bid"],
                                                               "buy_to_open" if leg.qty>0 else "sell_to_open")
                            book.cash_budget=-abs(stock_units)*opens[i]*.0005-opening_fees-.01
                            position=book.open(shape,sym,legs,pricer,day,opens[i])
                            break
                        except RiskRefusal as err:
                            if contracts==1: reasons[str(err).split(":")[-1].strip().split("$")[0].strip() or "capital or exposure limit"]+=1
                            contracts-=1
                        finally: book.cash_budget=None
                    if not contracts: continue
                    stock=sum(l.qty for l in legs if l.kind=="stock")
                    stock_cost=abs(stock)*opens[i]*.0005
                    book.cash-=stock_cost
                    if book.cash-book.reserved({sym:opens[i]}) < -.011:
                        raise ValueError(f"Unfunded modeled package {label} at {day}")
                    spread_cost=stock_cost
                    for leg in legs:
                        if leg.kind!="stock":
                            q=pricer.quote(sym,leg,day,opens[i])
                            spread_cost+=abs(leg.qty)*leg.multiplier*abs(q["mid"]-(q["ask"] if leg.qty>0 else q["bid"]))
                    exit_i=i+holding
                    for t in range(i,exit_i):
                        if not np.isfinite(spots[t]): raise ValueError(f"Missing held mark {sym} {stamps[t]}")
                        if t>i and stock: book.cash+=stock*div[t]
                        marks[t]=book.equity(pricer,stamps[t],{sym:spots[t]})
                        if mode=="bracket" and (marks[t]>=before*1.01 or marks[t]<=before*.995):
                            exit_i=t+1
                            break
                    if not np.isfinite(opens[exit_i]): raise ValueError(f"Missing planned exit {sym} {stamps[exit_i]}")
                    if stock: book.cash+=stock*div[exit_i]
                    closed=book.close(position["id"],pricer,stamps[exit_i],opens[exit_i])
                    stock_cost_exit=abs(stock)*opens[exit_i]*.0005
                    book.cash-=stock_cost_exit
                    spread_cost+=stock_cost_exit
                    for leg in legs:
                        if leg.kind!="stock":
                            q=pricer.quote(sym,leg,stamps[exit_i],opens[exit_i])
                            spread_cost+=abs(leg.qty)*leg.multiplier*abs(q["mid"]-(q["bid"] if leg.qty>0 else q["ask"]))
                    fees_paid=book.fees_paid-fees
                    friction[exit_i]=spread_cost+fees_paid
                    comparator[exit_i]=stock*(opens[exit_i]-opens[i]+div[i+1:exit_i+1].sum())-stock_cost-stock_cost_exit
                    marks[exit_i]=book.cash
                    trades.append({"placedAfter":stamps[i-1],"entry":day,"exit":stamps[exit_i],"pnl":round(book.cash-before,4),
                                  "fees":round(fees_paid,4),"extraFriction":round(spread_cost+fees_paid,4),"packages":contracts,
                                  "stockShares":stock,"matchedUnderlyingPnl":float(comparator[exit_i]),
                                  "legCount":len(legs),"legs":position["legs"],"nativeClosedPnl":closed["pnl"]})
                nav=pd.Series(marks).ffill().fillna(10000.).to_numpy()
                first=mark_days[0]
                wealth=nav[first:]/nav[first-1]
                ref=10000+np.cumsum(comparator)
                stressed=nav-np.cumsum(friction)
                metrics={"source":"modeled","forwardEligible":False,"matchedStart":stamps[first],"last":stamps[-1],
                         "fullNet":float(nav[-1]/10000-1),"testNet":float(wealth[-1]-1),
                         "doubleCostSameFillNet":float(stressed[-1]/stressed[first-1]-1) if stressed[first-1]>0 else None,
                         "matchedControlNet":float(ref[-1]/ref[first-1]-1) if ref[first-1]>0 else None,
                         "drawdown":float((wealth/np.maximum.accumulate(np.maximum(wealth,1))-1).min()),
                         "closedPackages":len(trades),"testClosedPackages":sum(t["entry"]>=stamps[first] for t in trades),
                         "fees":book.fees_paid,"refusals":dict(reasons),"trades":trades,
                         "paperReview":{"requires":"dated executable package quotes, contract terms and independent holdout",
                                        "mandate":"whole-contract cash options ledger","enabledForDynamicAccounts":False}}
                with db:
                    db.execute("insert or ignore into runs values(?,?,?,?)",(label,sym,canonical(design),canonical(metrics)))
                if mode=="unit": shadow[holding,target,wing,signal]=trades
            print(sym,shape,"checkpointed",flush=True)
    summary=dict(db.execute("""select 'total',count(*) from runs union all select 'withTrades',count(*) from runs
        where json_extract(result,'$.closedPackages')>0 union all select 'withTestTrades',count(*) from runs
        where json_extract(result,'$.testClosedPackages')>0 union all select 'closedPackages',sum(json_extract(result,'$.closedPackages')) from runs"""))
    write_json(out/"option-grid-summary.json",{"signature":sig,**summary,"plan":PLAN})
    print(summary)
    db.close()


if __name__=="__main__":
    p=argparse.ArgumentParser(description=__doc__)
    p.add_argument("--out",type=Path,default=DEFAULT_OUT)
    run(p.parse_args().out.resolve())
