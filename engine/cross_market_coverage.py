"""Inventory the frozen stores and independently tie the dynamic ledger to recorded fills."""
import argparse
from bisect import bisect_left, bisect_right
from collections import Counter
from datetime import datetime, timezone
import json
from pathlib import Path
from zoneinfo import ZoneInfo

from cross_market_snapshot import DEFAULT_OUT, STORES, readonly, write_json


def rows(db, sql):
    return [dict(r) for r in db.execute(sql)]


def coverage(out):
    import exchange_calendars as ec

    report = {}
    folder = out / "snapshot"
    connections = {key: readonly(folder / name) for key, name in STORES.items() if (folder / name).exists()}
    prices = connections["prices"]
    spans = rows(prices, "select min(date) a,max(date) b from daily_long union all select min(date),max(date) from daily_prices")
    cal = ec.get_calendar("XNYS", start=min(r["a"] for r in spans), end=max(r["b"] for r in spans))
    dates = list(cal.sessions.strftime("%Y-%m-%d"))
    sessions = {str(d.date()): (int(cal.session_open(d).timestamp()*1000), int(cal.session_close(d).timestamp()*1000)) for d in cal.sessions}
    for table in ("daily_prices", "daily_long"):
        source = ",source,adjustment" if table == "daily_long" else ""
        result = rows(prices, f"""select ticker{source},min(date) first,max(date) last,count(*) bars,
            count(*)-count(distinct date) repeated_dates,
            sum(case when min(open,close,low)<=0 or high<max(open,close,low) or low>min(open,close) or volume<0
            or open is null or high is null or low is null or close is null or volume is null then 1 else 0 end) bad
            from {table} group by ticker{source}""")
        for r in result:
            r["xnys_sessions_minus_bars"] = bisect_right(dates, r["last"]) - bisect_left(dates, r["first"]) - r["bars"]
        write_json(out / (table + ".json"), result)
        report[table] = {"rows": sum(r["bars"] for r in result), "series": len(result), "first": min(r["first"] for r in result),
                         "last": max(r["last"] for r in result), "bad": sum(r["bad"] for r in result),
                         "duplicates": sum(r["repeated_dates"] for r in result)}
    report["adjustments"] = {t: rows(prices, f"select count(*) n,min({d}) first,max({d}) last from {t}")[0]
                             for t,d in [("backtest_dividends","market_date"),("corporate_splits","execution_date")]}
    report["anomalies"] = rows(prices,"select status,kind,count(*) n from price_anomalies group by 1,2")
    report["overlapGridAssets"] = rows(prices,"""select p.ticker,count(*) n,sum(abs(l.close/p.close-1)>.01) disagreement_over_1pct
        from daily_prices p join daily_long l on p.ticker=l.ticker and p.date=l.date and l.source='schwab'
        where p.ticker in ('SPY','QQQ','AAPL','IEF','GLD','UUP','IWM','MSFT','TLT','USO','UDN') and p.close>0 group by 1""")
    if "intraday" in connections:
        db = connections["intraday"]
        bars = rows(db,"""select symbol,frequency,source,min(session_date) first,max(session_date) last,count(*) bars,
            count(distinct session_date) days,min(minute) earliest_minute,max(minute) latest_minute,
            sum(min(low,open,close)<=0 or high<max(open,close,low) or low>min(open,close) or volume<0) bad
            from intraday_bars group by 1,2,3""")
        write_json(out / "intraday-bars.json",bars)
        et = ZoneInfo("America/New_York")
        clock_errors = 0
        bar_phase = Counter()
        for ts, day, minute, count in db.execute("select ts,session_date,minute,count(*) from intraday_bars group by 1,2,3"):
            local = datetime.fromtimestamp(ts/1000,et)
            clock_errors += count * (str(local.date()) != day or local.hour*60+local.minute != minute)
            times = sessions.get(day)
            bar_phase["regular" if times and times[0] <= ts < times[1] else "outside-regular"] += count
        phases = Counter()
        packets = {}
        for r in db.execute("select * from intraday_quotes"):
            t = r["quote_time"]
            if not isinstance(t,(int,float)) or t<=0:
                phases["no_quote_time"] += 1
                continue
            dt = datetime.fromtimestamp(t/1000,et)
            times = sessions.get(str(dt.date()))
            stamp = datetime.fromisoformat(r["fetched_at"])
            if stamp.tzinfo is None:
                # Workbench serializes UTC with a space. The Python collector uses local ISO with T.
                stamp = stamp.replace(tzinfo=timezone.utc if " " in r["fetched_at"] else et)
            if not (0 <= stamp.timestamp()-t/1000 <= 120 and 0 < (r["bid"] or 0) <= (r["ask"] or 0)):
                phases["stale_future_or_invalid"] += 1
            elif times and times[0] <= t < times[1]:
                phases["regular"] += 1
            elif times and times[0]-150*60000 <= t < times[0]-5*60000:
                phases["pre-market"] += 1
            elif times and times[1]+5*60000 <= t < times[1]+240*60000:
                phases["after-hours"] += 1
            else:
                phases["outside-baseline-window"] += 1
            # Arrivals round up to the next five-minute evaluation. A stale quote
            # never becomes fresh by changing its recorded arrival time.
            bucket = (int(stamp.timestamp()*1000)+299999)//300000*300000
            if (times and times[0]-150*60000<=bucket<times[1]+240*60000 and
                    t<=stamp.timestamp()*1000 and bucket-120000<=t and 0<(r["bid"] or 0)<=(r["ask"] or 0)):
                book = packets.setdefault(bucket,{})
                previous = book.get(r["symbol"])
                if not previous or previous["quoteTime"]<t:
                    book[r["symbol"]]={"bid":r["bid"],"ask":r["ask"],"quoteTime":t}
        packet_days={datetime.fromtimestamp(at/1000,et).date().isoformat() for at in packets}
        write_json(out/"quote-packets.json",{"intervalMs":300000,"packets":packets,"sessions":{
            day:{"date":day,"open":sessions[day][0],"close":sessions[day][1],
                 "previous":dates[bisect_left(dates,day)-1]} for day in sorted(packet_days) if day in sessions}})
        report["intraday"] = {"barSessions":bar_phase,"symbolFrequencySeries":len(bars),"timestampErrors":clock_errors,
            "quotes":rows(db,"select count(*) rows,count(distinct symbol) symbols,min(fetched_at) first,max(fetched_at) last from intraday_quotes")[0],
            "quotePhases":phases}
    if "crypto" in connections:
        report["spot"] = rows(connections["crypto"], "select symbol,min(date) first,max(date) last,count(*) bars from daily_candles group by 1")
    latest = report["daily_prices"]["last"]
    listed = [r[0] for r in prices.execute("""select ticker from daily_prices where date=? and close>0 and volume>0
                order by close*volume desc,ticker""",(latest,))]
    # Membership is dated and refreshed offline. The runtime still requires typed,
    # current two-sided quotes before any observed symbol enters the paper candidate set.
    write_json(out/"forward-universe.json",{"version":1,"asOf":latest,
        "keys":["listed:"+s for s in listed]+["spot:"+r["symbol"] for r in report.get("spot",[])]})
    if "options" in connections:
        report["optionChains"] = rows(connections["options"],"""select underlying,source,min(snapshot_at) first,max(snapshot_at) last,
            count(distinct session_date) days,count(distinct snapshot_at) snapshots,count(*) contracts,
            sum(bid>0 and ask>=bid) twoSided,sum(dte=0) expiryDayRows from chain_quotes group by 1,2""")
    if "macro" in connections:
        macro = rows(connections["macro"],"select series_id,min(date) first,max(date) last,count(*) observations from fred_observations group by 1")
        write_json(out / "macro-series.json",macro)
        report["macro"] = {"series":len(macro),"observations":sum(r["observations"] for r in macro),"vintagesInTable":False}
    if "dynamic" in connections:
        db = connections["dynamic"]
        accounts = rows(db,"""select a.*,coalesce((select sum(shares*fill_price+execution_cost) from fills f where f.account=a.id),0) spend
            from accounts a where id>0""")
        cash_breaks, equity_breaks, position_breaks = [], [], []
        for a in accounts:
            held = json.loads(a["positions"])
            if abs(a["cash"]-(10000-a["spend"]))>.01:
                cash_breaks.append(a["id"])
            if abs(a["cash"]+sum(p["shares"]*p["last"] for p in held.values())-a["equity"])>.01:
                equity_breaks.append(a["id"])
            fills = dict(db.execute("select ticker,sum(shares) from fills where account=? group by ticker",(a["id"],)))
            if any(abs(fills.get(t,0)-held.get(t,{}).get("shares",0))>1e-8 for t in set(fills)|set(held)):
                position_breaks.append(a["id"])
        report["baseline"] = {"positiveIdAccounts":len(accounts),"cashBreaks":cash_breaks,"equityBreaks":equity_breaks,
            "positionBreaks":position_breaks,"fills":rows(db,"select asset_type,count(*) n,min(at) first,max(at) last from fills where account>0 group by 1"),
            "closedSessions":rows(db,"select session,count(*) accounts,avg(equity/base-1) equalAccountReturn from daily where account>0 and final=1 group by 1 order by 1")}
    for db in connections.values():
        db.close()
    write_json(out/"coverage.json",report)
    print("Saved database inventory to",out)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--out", type=Path, default=DEFAULT_OUT)
    coverage(parser.parse_args().out.resolve())
