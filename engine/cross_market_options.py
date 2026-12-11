"""Compare whole-contract structures on successive observed chains. Diagnostic only."""
import argparse
from collections import Counter, defaultdict
from datetime import datetime, timedelta
from pathlib import Path
from zoneinfo import ZoneInfo

import exchange_calendars as ec
from cross_market_snapshot import DEFAULT_OUT, STORES, readonly, write_json
from options_book import OptionsBook, OptionsConfig, RiskRefusal
from options_pricing import Leg, build_strategy

STRUCTURES = ("long_call","long_put","bear_put_spread","bull_call_spread","bear_call_spread","bull_put_spread",
              "protective_put","covered_call","cash_secured_put","collar","iron_condor","straddle","strangle","iron_butterfly")


def package(name, rows, day, maturity, width):
    spot = rows[0]["underlying_price"]
    if not spot or spot<=0:
        return []
    eligible = sorted({r["expiration"] for r in rows if r["expiration"]>str(day+timedelta(days=7))})
    if not eligible:
        return []
    target = day+timedelta(days=maturity)
    exp = min(eligible,key=lambda d:abs((datetime.fromisoformat(d).date()-target).days))
    if abs((datetime.fromisoformat(exp).date()-target).days)>10:
        return []
    keys = {"k":spot, "k1":spot*(1-width), "k2":spot, "put":spot*(1-width), "call":spot*(1+width)}
    if name in ("bull_call_spread","bear_call_spread"):
        keys.update(k1=spot,k2=spot*(1+width))
    if name=="iron_condor":
        keys.update(k1=spot*(1-2*width),k2=spot*(1-width),k3=spot*(1+width),k4=spot*(1+2*width))
    if name=="iron_butterfly":
        keys.update(k1=spot*(1-width),k3=spot*(1+width))
    if name in ("protective_put","cash_secured_put"):
        keys["k"]=keys["put"]
    if name=="covered_call":
        keys["k"]=keys["call"]
    legs=build_strategy(name,spot,exp,strikes=keys)
    snapped=[]
    for l in legs:
        if l.kind=="stock":
            snapped.append(l)
            continue
        strikes = sorted({r["strike"] for r in rows if r["expiration"]==exp and r["kind"]==l.kind
                          and r["bid"] and r["ask"] and 0<r["bid"]<=r["ask"]})
        if not strikes:
            return []
        strike=min(strikes,key=lambda k:abs(k-l.strike))
        if any(a.kind==l.kind and a.strike==strike for a in snapped):
            return []
        snapped.append(Leg(kind=l.kind,qty=l.qty,strike=strike,expiration=exp))
    if name=="iron_condor" and any(a.strike>=b.strike for a,b in zip(snapped,snapped[1:])):
        return []
    if name=="straddle" and snapped[0].strike!=snapped[1].strike:
        return []
    if name=="strangle" and snapped[0].strike<=snapped[1].strike:
        return []
    if name=="iron_butterfly" and not (snapped[0].strike<snapped[1].strike==snapped[2].strike<snapped[3].strike):
        return []
    return snapped


class Chain:
    def __init__(self,rows):
        self.contracts={(r["kind"],r["strike"],r["expiration"]):r for r in rows}

    def quote(self,underlying,leg,asof,spot):
        r=self.contracts.get((leg.kind,leg.strike,leg.expiration))
        if not r or not r["bid"] or not r["ask"] or not 0<r["bid"]<=r["ask"]:
            raise LookupError("missing two-sided leg")
        return {"bid":r["bid"],"ask":r["ask"],"mid":(r["bid"]+r["ask"])/2,
                "pricing":"quoted","iv":r["iv"],"greeks":{k:r[k] or 0 for k in ("delta","gamma","theta","vega","rho")}}


def run(out):
    db=readonly(out/"snapshot"/STORES["options"])
    capture=defaultdict(list)
    for row in db.execute("select snapshot_at,underlying from chain_snapshots order by snapshot_at"):
        capture[row["underlying"]].append(row["snapshot_at"])
    stamps=[v for group in capture.values() for v in group]
    if not stamps:
        write_json(out/"option-comparisons.json",{"captureCount":0,"promotable":False})
        return
    cal=ec.get_calendar("XNYS",start=min(stamps)[:10],end=max(stamps)[:10])
    et=ZoneInfo("America/New_York")
    def regular(stamp):
        dt=datetime.fromisoformat(stamp)
        dt=dt.replace(tzinfo=et) if dt.tzinfo is None else dt.astimezone(et)
        day=dt.date().isoformat()
        return cal.is_session(day) and cal.session_open(day).timestamp()<=dt.timestamp()<cal.session_close(day).timestamp()
    counts=defaultdict(Counter)
    variants=defaultdict(Counter)
    samples=[]
    for symbol,group in capture.items():
        times=[t for t in group if regular(t)]
        for i,anchor in enumerate(times):
            def read(stamp):
                return list(db.execute("select * from chain_quotes where snapshot_at=? and underlying=?",(stamp,symbol)))
            signal=read(anchor)
            if not signal:
                continue
            entry=read(times[i+1]) if i+1<len(times) else []
            exit_=read(times[i+2]) if i+2<len(times) else []
            for name in STRUCTURES:
                for maturity,width in ((21,.025),(45,.05)):
                    stat=variants[f"{name}.{maturity}"]
                    stat["considered"]+=1
                    legs=package(name,signal,datetime.fromisoformat(anchor).date(),maturity,width)
                    if not legs:
                        stat["unlistedShape"]+=1
                        continue
                    if not entry:
                        stat["noNextRegularSnapshot"]+=1
                        continue
                    expiry=min(l.expiration for l in legs if l.kind!="stock")
                    if times[i+1][:10]>=expiry:
                        stat["expiredBeforeEntry"]+=1
                        continue
                    book=OptionsBook(OptionsConfig(enabled=True,account_type="cash"))
                    try:
                        opened=book.open(name,symbol,legs,Chain(entry),times[i+1][:10],entry[0]["underlying_price"])
                    except LookupError:
                        stat["missingEntryLeg"]+=1
                        continue
                    except RiskRefusal as e:
                        stat["capitalOrRiskRefusal"]+=1
                        continue
                    stat["fundedEntries"]+=1
                    if not exit_ or times[i+2][:10]>=expiry:
                        stat["noPreExpiryExit"]+=1
                        continue
                    try:
                        closed=book.close(opened["id"],Chain(exit_),times[i+2][:10],exit_[0]["underlying_price"])
                    except LookupError:
                        stat["missingExitLeg"]+=1
                        continue
                    baseline=sum(l.qty for l in legs if l.kind=="stock")*(exit_[0]["underlying_price"]-entry[0]["underlying_price"])
                    stat["pairedCloses"]+=1
                    samples.append({"structure":name,"underlying":symbol,"decision":anchor,"entry":times[i+1],"exit":times[i+2],
                                    "targetDTE":maturity,"width":width,"legs":[l.as_dict() for l in legs],"pnl":closed["pnl"],
                                    "underlyingOnlyPnl":baseline,"incrementalDollars":closed["pnl"]-baseline,"fees":book.fees_paid})
    db.close()
    for key, counter in variants.items():
        counts[key.rsplit(".",1)[0]].update(counter)
    write_json(out/"option-comparisons.json",{"version":1,"capital":10000,"captureCount":len(stamps),
        "regularCaptures":sum(regular(s) for s in stamps),"counts":counts,"variants":variants,"pairedObservations":samples,"promotable":False,
        "limits":"Default cash account risk checks. Non-independent three-capture diagnostics. Stored leg quotes lack exchange times, size and standard deliverable evidence. A package assumes simultaneous fills. Stock leg uses common underlying mark. Unclosed entries remain counted. No 0DTE or assignment return inferred."})
    print("Saved option diagnostics:",len(samples),"paired observations")


if __name__=="__main__":
    p=argparse.ArgumentParser(description=__doc__)
    p.add_argument("--out",type=Path,default=DEFAULT_OUT)
    run(p.parse_args().out.resolve())
