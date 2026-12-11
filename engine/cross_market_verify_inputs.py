"""Verify each catalog row against the pinned price panel, grouping duplicate monthly paths."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import sqlite3

from cross_market_snapshot import DEFAULT_OUT, STORES, readonly, write_json


def verify(out):
    os.environ["PRICES_DATA_DIR"] = str(out/"snapshot")
    from market_data import load_panel
    from report_provenance import frame_version

    catalog = readonly(out/"snapshot"/STORES["catalog"])
    manifest = sqlite3.connect(out/"eligibility.sqlite3")
    campaign = catalog.execute("select warmup,end from campaign").fetchone()
    assets = ["SPY","QQQ","AAPL","IEF","GLD","UUP","IWM","MSFT","TLT","USO","UDN"]
    panel = load_panel(*campaign,tickers=assets)
    if panel.close.SPY.isna().any():
        raise ValueError("Basket-specific session alignment required")
    fields = ("open","close","high","low","volume","dividends","masked_returns")
    manifest.executescript("""create table if not exists input_checks(id integer primary key, basket text, matches integer, curve text);
        create view if not exists verified_eligibility as select e.*,
        case when e.grade='screen' and c.matches=1 then 'screen' when e.grade='screen' then 'provisional' else e.grade end verified
        from eligibility e left join input_checks c on c.id=e.id;""")
    cursor=manifest.execute("select coalesce(max(id),0) from input_checks").fetchone()[0]
    expected={}
    while True:
        rows=catalog.execute("""select id,json_extract(design,'$.tickers') basket,json_extract(report,'$.provenance.dataVersion') fingerprint,
            json_extract(report,'$.monthlyEquity') equity,fills from trials where status='complete' and id>? order by id limit 2500""",(cursor,)).fetchall()
        if not rows:
            break
        chunk=[]
        for row in rows:
            basket=row["basket"]
            if basket not in expected:
                cols=sorted(set(json.loads(basket))|{"SPY"})
                expected[basket]=frame_version({f:getattr(panel,f)[cols] for f in fields})
            path = hashlib.sha256(f"{row['equity']}|{row['fills']}".encode()).hexdigest()
            chunk.append((row["id"],basket,int(expected[basket]==row["fingerprint"]),path))
        with manifest:
            manifest.executemany("insert into input_checks values(?,?,?,?)",chunk)
        cursor=rows[-1]["id"]
    report={"inputMatches":dict(manifest.execute("select matches,count(*) from input_checks group by 1")),
            "grades":dict(manifest.execute("select verified,count(*) from verified_eligibility group by 1")),
            "baskets":manifest.execute("select count(distinct basket) from input_checks").fetchone()[0],
            "distinctMonthlyPathsAndFillCounts":manifest.execute("select count(distinct curve) from input_checks").fetchone()[0],
            "limitations":"Path grouping uses the reported precision and fill count. Daily trades can differ within each group.",
            "failedReasons":dict(catalog.execute("select error,count(*) from trials where status='failed' group by 1"))}
    write_json(out/"verified-inputs.json",report)
    print({k:v for k,v in report.items() if k!="failedReasons"})
    catalog.close()
    manifest.close()


if __name__=="__main__":
    p=argparse.ArgumentParser(description=__doc__)
    p.add_argument("--out",type=Path,default=DEFAULT_OUT)
    verify(p.parse_args().out.resolve())
