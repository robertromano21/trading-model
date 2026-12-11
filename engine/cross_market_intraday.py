"""Search the cached five-minute bars for volume shocks outside the original daily grid."""
import argparse
from collections import Counter
from pathlib import Path

import exchange_calendars as ec
import numpy as np
import pandas as pd
from cross_market_snapshot import DEFAULT_OUT, STORES, readonly, write_json

BAR = 300000
ROUND_TRIP = .002


def events(db):
    bars = pd.read_sql_query("""select symbol,ts,session_date,minute,open,close,volume from intraday_bars
        where frequency=5 and open>0 and close>0 and volume>=0 order by symbol,ts""",db)
    cal = ec.get_calendar("XNYS",start=bars.session_date.min(),end=bars.session_date.max())
    opening = {str(d.date()):int(cal.session_open(d).timestamp()*1000) for d in cal.sessions}
    closing = {str(d.date()):int(cal.session_close(d).timestamp()*1000) for d in cal.sessions}
    bars=bars[(bars.ts>=bars.session_date.map(opening))&(bars.ts+BAR<=bars.session_date.map(closing))].copy()
    bars["move"]=bars.close/bars.open-1
    spy=bars[bars.symbol=="SPY"].set_index("ts").move
    bars["residual"]=bars.move-bars.ts.map(spy)
    rows=[]
    inverse={name:b.set_index("ts").open for name,b in bars.groupby("symbol") if name in ("SH","PSQ")}
    for symbol,b in bars.groupby("symbol",sort=True):
        # Keep SPY as a candidate with its absolute shock; other names use SPY-relative movement.
        delta=b.move if symbol=="SPY" else b.residual
        vol=delta.shift().rolling(78,min_periods=39).std()
        typical=b.groupby("minute").volume.transform(lambda s:s.shift().rolling(20,min_periods=8).median())
        shock=(delta.abs()>=2*vol)&(vol>0)&(b.volume>=1.5*typical)&(typical>0)&(b.close*b.volume>=100000)
        # Signal on completed close, one entire bar of latency, then 15 minutes at risk.
        valid=b.ts+5*BAR < b.session_date.map(closing)
        quotes=b.set_index("ts").open
        ret=(b.ts+5*BAR).map(quotes)/(b.ts+2*BAR).map(quotes)-1
        frame=pd.DataFrame({"symbol":symbol,"ts":b.ts,"day":b.session_date,"up":delta>0,"strength":delta.abs()/vol,
                            "entry":b.ts+2*BAR,"exit":b.ts+5*BAR,"r":ret})
        frame=frame[shock & valid].copy()
        hedge={"SPY":"SH","QQQ":"PSQ"}.get(symbol)
        frame["inverseReturn"]=np.nan
        frame["canHedge"]=False
        if hedge in inverse:
            frame["inverseReturn"]=frame.exit.map(inverse[hedge])/frame.entry.map(inverse[hedge])-1
            frame["canHedge"]=frame.ts.isin(inverse[hedge].index)
        rows.append(frame)
    return pd.concat(rows,ignore_index=True).sort_values(["ts","symbol"]), {
        "regularBars":len(bars),"symbols":int(bars.symbol.nunique()),"first":bars.session_date.min(),"last":bars.session_date.max(),
        "sessions":int(bars.session_date.nunique()),"inverseSeries":sorted(inverse)}


def scan(out):
    db=readonly(out/"snapshot"/STORES["intraday"])
    e,coverage=events(db)
    db.close()
    e["month"]=e.day.str[:7]
    folds=[]
    executed=[]
    sale_evidence=[]
    skipped=Counter()
    for month in sorted(e.month.unique()):
        train=e[e.month<month]
        test=e[e.month==month]
        train=train[train.exit<test.ts.min()-3*BAR]
        if train.day.nunique()<20:
            skipped["trainingMonths"]+=1
            continue
        scores={}
        for up,g in train.groupby("up"):
            for action,r in (("buy",g.r),("sell-held", -g.r),("buy-inverse",g.inverseReturn.dropna())):
                r=r.dropna()
                if len(r)>=40:
                    scores[(bool(up),action)]=float((r.sum()-len(r)*ROUND_TRIP)/(len(r)+30))
        periods=[]
        busy=0
        for t,g in test.groupby("ts"):
            candidates=[]
            for row in g.itertuples():
                for action in ("buy","sell-held","buy-inverse"):
                    score=scores.get((row.up,action),0)
                    if score<=.0005:
                        continue
                    if action=="sell-held":
                        if np.isfinite(row.r):
                            sale_evidence.append({"day":row.day,"avoidedReturn":-row.r-ROUND_TRIP})
                        continue
                    if action=="buy-inverse" and not row.canHedge:
                        continue
                    candidates.append((score,row.strength,row.symbol,action,row))
            if t<busy or not candidates:
                continue
            _,_,symbol,action,row=max(candidates,key=lambda x:x[:4])
            gross=row.r if action=="buy" else row.inverseReturn
            if not np.isfinite(gross):
                skipped["selectedMissingFillOrExit"]+=1
                busy=row.exit
                continue
            periods.append({"day":row.day,"symbol":symbol,"action":action,"entry":int(row.entry),"exit":int(row.exit),
                            "gross":float(gross)})
            busy=row.exit
        folds.append({"month":month,"trainFirst":train.day.min(),"trainLast":train.day.max(),"testFirst":test.day.min(),
                      "testLast":test.day.max(),"testEvents":len(test),"fits":{str(k):v for k,v in scores.items()},"trades":len(periods)})
        executed+=periods
    outcomes=[]
    for up,g in e.groupby("up"):
        daily=g.groupby("day").r.mean()
        outcomes.append({"shock":"up" if up else "down","events":len(g),"days":len(daily),
                         "meanNext15m":float(g.r.mean()),"meanBuyNet":float(g.r.mean()-ROUND_TRIP),
                         "meanSellAvoidedNet":float(-g.r.mean()-ROUND_TRIP),"positiveMoveFrequency":float((g.r>0).mean()),
                         "matchedInverseOutcomes":int(g.inverseReturn.notna().sum())})
    def portfolio(scale):
        # Reconstruct whole shares from each actual opening bar for a funded portfolio.
        prices=readonly(out/"snapshot"/STORES["intraday"])
        cash=10000.
        peak=cash
        dd=0.
        days=Counter()
        for trade in executed:
            symbol=trade["symbol"] if trade["action"]=="buy" else {"SPY":"SH","QQQ":"PSQ"}[trade["symbol"]]
            open_px=prices.execute("select open from intraday_bars where frequency=5 and symbol=? and ts=?",(symbol,trade["entry"])).fetchone()[0]
            qty=int(cash*.25/(open_px*(1+scale*ROUND_TRIP/2)))
            pnl=qty*open_px*((1+trade["gross"])*(1-scale*ROUND_TRIP/2)-(1+scale*ROUND_TRIP/2))
            cash+=pnl
            peak=max(peak,cash)
            dd=min(dd,cash/peak-1)
            days[trade["day"]]+=pnl
        prices.close()
        return {"return":cash/10000-1,"drawdownOnClosedTrades":dd,"profitableDays":sum(v>0 for v in days.values()),
                "losingDays":sum(v<0 for v in days.values()),"daysWithOrders":len(days)}
    write_json(out/"intraday-discovery.json",{"coverage":coverage,"signalEvents":len(e),"outcomes":outcomes,"walkForward":folds,
        "skipped":skipped,"executed":executed,"base":portfolio(1),"doubleCosts":portfolio(2),"sellObservations":len(sale_evidence),
        "meanAvoidedAfterCosts":float(np.mean([x["avoidedReturn"] for x in sale_evidence])) if sale_evidence else None,
        "promotion":False,"limits":"Twenty-basis-point modeled round trip. Event outcomes overlap. Sell-held observations measure exposure reduction, not short profits. Test periods use prior months only. Volume and intraday depth do not establish executable bid/ask prices."})
    print("Intraday events",len(e),"walk-forward orders",len(executed))


if __name__=="__main__":
    p=argparse.ArgumentParser(description=__doc__)
    p.add_argument("--out",type=Path,default=DEFAULT_OUT)
    scan(p.parse_args().out.resolve())
