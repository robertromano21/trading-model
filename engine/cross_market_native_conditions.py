"""Independently replay the stratified native sample and archive its complete decision journals."""
import argparse
import base64
import json
import os
from pathlib import Path
import sqlite3
from cross_market_snapshot import DEFAULT_OUT,STORES,readonly,write_json


def run(out,register):
    os.environ["PRICES_DATA_DIR"]=str(out/"snapshot")
    from condition_journal import recorded_backtest
    from cross_market_replay import sample
    src=readonly(out/"snapshot"/STORES["catalog"])
    manifest=readonly(out/"eligibility.sqlite3")
    ids=set(sample(manifest))|set(json.loads((out/"catalog-selection.json").read_text())["contributingIds"])|{2,3}
    manifest.close()
    snapshot=json.loads((out/"snapshot.json").read_text())
    path=Path(snapshot["catalog"]["source"]) if register else out/"native-journals.sqlite3"
    db=sqlite3.connect(path,timeout=240)
    try:
        if register and db.execute("select count(*) from trials where id in (1,350540,658125)").fetchone()[0]!=3:
            raise ValueError("Different generated strategy store")
        db.execute("""create table if not exists reconstructed_condition_history
            (trial integer,digest text,source text,implementation text,original_implementation text,grade text,
             metadata text,data blob,primary key(trial,digest,source,implementation))""")
        db.commit()
        warmup,start,end=src.execute("select warmup,start,end from campaign").fetchone()
        counts={}
        for i in sorted(ids):
            spec,old,old_fills=src.execute("select design,report,fills from trials where id=?",(i,)).fetchone()
            spec=json.loads(spec)
            old=json.loads(old or "{}")
            args=dict(wizard=True,research_stage="development",start=warmup,evaluation_start=start,end=end,development_cutoff=end,
                      family=spec["family"],params=spec["params"],tickers=spec["tickers"],allocations=spec["allocations"],initial_equity=spec["initialEquity"])
            result=recorded_backtest(args)
            journal=result["conditionHistory"]
            provenance=result["provenance"]
            recorded=old.get("provenance",{})
            actual=old.get("performance",{})
            same=old_fills==result["fillCount"] and all(k in actual and abs(actual[k]-result["performance"][k])<1e-5
                                                        for k in ("totalReturn","cagr","maxDrawdown"))
            same_input=provenance["dataVersion"]==recorded.get("dataVersion")
            grade=("native replay matches saved metrics and inputs" if same and same_input else "replay differs or no saved comparison")
            info={k:v for k,v in journal.items() if k!="payload"}
            info.update(fillCount=result["fillCount"],sameInput=same_input,sameResults=same)
            with db:
                db.execute("insert or ignore into reconstructed_condition_history values(?,?,?,?,?,?,?,?)",
                           (i,journal["sha256"],snapshot["catalog"]["sha256"],provenance["implementationSha256"],
                            recorded.get("implementationSha256"),grade,json.dumps(info),base64.b64decode(journal["payload"])))
            counts[grade]=counts.get(grade,0)+1
        write_json(out/"native-conditions.json",{"samples":len(ids),"grades":counts,"ids":sorted(ids),"store":str(path)})
        print(counts,flush=True)
    finally: db.close(); src.close()


def verify_marker_scores(out):
    import zlib
    import numpy as np
    from cross_market_forecast_journal import forecast_record
    from cross_market_registry import digest
    from cross_market_snapshot import sha
    import cross_market_rule_scores
    method=json.loads((out/"rule-scores.json").read_text())
    if method["batch"]!=digest([method["grid"],method["marks"],sha(Path(cross_market_rule_scores.__file__))]):
        raise ValueError("The complete-marker scoring run is still pending")
    src=readonly(Path(json.loads((out/"snapshot.json").read_text())["catalog"]["source"]))
    checked=observations=0
    errors=[]
    try:
        for trial in json.loads((out/"native-conditions.json").read_text())["ids"]:
            history=src.execute("select data from reconstructed_condition_history where trial=? order by rowid desc limit 1",(trial,)).fetchone()
            row=src.execute("""select p.tape from grid_marker_score_designs d left join grid_marker_score_profiles p
                on d.batch=p.batch and d.profile=p.profile where d.batch=? and d.trial=?""",(method["batch"],trial)).fetchone()
            if not history or not row: raise ValueError(f"Missing original archive mapping for {trial}")
            if row[0] is None: continue
            native=forecast_record(json.loads(zlib.decompress(history[0])))["observations"]
            stored=json.loads(zlib.decompress(row[0]))
            for label,events in native.items():
                a=np.asarray(events,dtype=float); b=np.asarray(stored[label],dtype=float)
                if a.shape!=b.shape or not np.allclose(a,b,rtol=0,atol=1e-11,equal_nan=True):
                    errors.append([trial,label])
                observations+=len(events)
            checked+=1
    finally: src.close()
    write_json(out/"rule-score-parity.json",{"batch":method["batch"],"comparedTrials":checked,
               "comparedMarkerRows":observations,"mismatches":errors,"tolerance":1e-11,
               "method":"Apply the future-backtest forecast code to the full native journals. Compare all dates, call sizes, realized outcomes, nulls, and prior probability and return estimates with the catalog-wide archived tapes."})
    if errors: raise ValueError(f"Forecast tape mismatch in {len(errors)} trial/horizon/action groups")
    print("Reconciled",observations,"horizon/action rows across",checked,"original native journals")


if __name__=="__main__":
    p=argparse.ArgumentParser(description=__doc__)
    p.add_argument("--out",type=Path,default=DEFAULT_OUT)
    p.add_argument("--register",action="store_true")
    p.add_argument("--verify-scores",action="store_true")
    a=p.parse_args()
    if a.verify_scores: verify_marker_scores(a.out.resolve())
    else: run(a.out.resolve(),a.register)
