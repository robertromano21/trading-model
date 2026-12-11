"""Identify worker evidence by store, record type and time without exporting log payloads."""
import argparse
from collections import Counter
import json
from pathlib import Path
import re
from cross_market_snapshot import DEFAULT_OUT, ROOT, STORES, readonly, write_json


def audit(out):
    snap=json.loads((out/"snapshot.json").read_text())
    db=readonly(out/"snapshot"/STORES["catalog"])
    tables={r[0]:[c[1] for c in db.execute('pragma table_info("'+r[0]+'")')]
            for r in db.execute("select name from sqlite_master where type='table'") if re.fullmatch(r"\w+",r[0])}
    report={"workerCountConfigured":12,"tables":tables}
    if "generated_accounts" in tables:
        report["generatedForwardBooks"]=dict(db.execute("""select count(*) accounts,sum(book is not null) withBook,
           sum(case when json_array_length(book,'$.history')>0 then 1 else 0 end) withDatedHistory,
           sum(case when json_array_length(book,'$.fills')>0 then 1 else 0 end) withFills,
           sum(json_array_length(book,'$.history')) marks,sum(json_array_length(book,'$.fills')) fills,
           min(as_of) firstMark,max(as_of) lastMark from generated_accounts""").fetchone())
        first=db.execute("select book from generated_accounts where json_array_length(book,'$.fills')>0 limit 1").fetchone()
        if first:
            book=json.loads(first[0])
            report["bookFields"]=sorted(book)
            report["fillFields"]=sorted(book["fills"][0])
    if "generated_ledger_archive" in tables:
        report["archivedLedgers"]=db.execute("select count(*) from generated_ledger_archive").fetchone()[0]
    report["jobs"]=dict(db.execute("select status,count(*) from trials group by status"))
    report["storedReportFields"]=sorted(json.loads(db.execute("select report from trials where status='complete' limit 1").fetchone()[0]))
    db.close()
    catalog=Path(snap["catalog"]["source"])
    host=catalog.parents[3]
    files={*host.joinpath("logs").rglob("*.log"),*(ROOT/"logs").glob("*worker*.log")}
    files.update(catalog.parent.glob("*.jsonl"))
    signatures={"workerStatus":r"strategy.search|generated.(strategy|backtest)|strategyWorkers|strategy workers",
                "conditions":r'"(?:conditions|entry_signal|exit_signal|decision_date|expected_return|predictedReturn)"\s*:',
                "trialId":r'"(?:trial|trialId|gridId)"\s*:',"fills":r'"(?:fills|fill_date)"\s*:'}
    patterns={k:re.compile(v,re.I) for k,v in signatures.items()}
    counts=Counter()
    details=[]
    for file in sorted(files):
        matches=Counter()
        keys=set()
        with file.open(encoding="utf-8-sig",errors="replace") as stream:
            for line in stream:
                if file.suffix==".jsonl":
                    try:
                        record=json.loads(line)
                        if isinstance(record,dict): keys.update(record)
                    except ValueError: pass
                found={k for k,pat in patterns.items() if pat.search(line)}
                for k in found: matches[k]+=1
                if {"conditions","trialId"}<=found: matches["conditionsWithTrialOnSameLine"]+=1
        counts.update(matches)
        details.append({"name":file.name,"bytes":file.stat().st_size,"matches":dict(matches),"journalKeys":sorted(keys)})
    report["logFiles"]=details
    report["counts"]=dict(counts)
    report["interpretation"]="Generated forward books and their fill reasons are a distinct publication period. Per-fill evidence omits skipped signals. Trial completion and monthly equity alone cannot identify a timestamped prediction."
    write_json(out/"worker-evidence.json",report)
    print("Examined",len(files),"logs/journals",dict(counts),report.get("generatedForwardBooks"))


if __name__=="__main__":
    p=argparse.ArgumentParser(description=__doc__)
    p.add_argument("--out",type=Path,default=DEFAULT_OUT)
    audit(p.parse_args().out.resolve())
