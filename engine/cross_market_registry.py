"""Register versioned research designs and immutable evaluations alongside the original grid."""
import argparse
import hashlib
import json
from itertools import chain
from pathlib import Path
import sqlite3

from cross_market_snapshot import DEFAULT_OUT, ROOT, STORES, json_scalar, readonly, sha, write_json


def canonical(value):
    return json.dumps(value, ensure_ascii=True, sort_keys=True, separators=(",",":"), allow_nan=False, default=json_scalar)


def digest(value):
    return hashlib.sha256(canonical(value).encode()).hexdigest()


def collect(out):
    records = []
    def read(file):
        return json.loads((out/file).read_text(encoding="utf-8"))
    def add(key, family, definition, file, metrics, grade):
        records.append(("xm.v1."+key, family, definition, file, metrics, grade))
    wf = read("walk-forward.json")
    for name, metrics in wf["allHistory"].items():
        add("daily."+name, "daily portfolio", {"rule":name,"symbols":wf["symbols"],"portfolio":wf["plan"]},
            "walk-forward.json", metrics, "control" if name in ("balanced","cash") else "development")
    for horizon, metrics in wf["results"].items():
        add("selector."+horizon, "horizon selector", {"sessions":int(horizon),"selection":wf["plan"]},
            "walk-forward.json", metrics, "walk-forward")
    alt = read("alternatives.json")
    for name,metrics in alt["results"].items():
        info = {"name":name,"rule":alt["plan"]["families"].get(name,"Matched portfolio control"),"plan":alt["plan"]}
        add("etf."+name, "ETF allocation", info, "alternatives.json", metrics,
            "development" if name in alt["plan"]["families"] else "control")
    direc = read("directional.json")
    for name, metrics in direc["matched"].items():
        add("direction."+name,"funded downside",{"rule":name,"pairs":direc["inversePairs"],"method":direc["interpretation"]},
            "directional.json", metrics, "development")
    selector = read("catalog-selection.json")
    add("catalog.family-selection","grid selector",{"families":["tsmom","meanrev","combined"],"rule":selector["limits"]},
        "catalog-selection.json", selector,"monthly screen")
    intra = read("intraday-discovery.json")
    add("intraday.volume-shock","five-minute relative price and volume",{"moveSigma":2,"volumeMultiple":1.5,"holdMinutes":15,
        "roundTripBps":20,"buySellRule":"past-month continuation, reversal, exposure reduction or funded inverse"},
        "intraday-discovery.json", intra, "walk-forward")
    options = read("option-comparisons.json")
    for name,counts in options.get("counts",{}).items():
        add("options."+name,"observed option packages",{"shape":name,"maturityAndWidth":[[21,.025],[45,.05]],
            "capital":10000,"limits":options["limits"]},"option-comparisons.json",{"counts":counts,
            "variants":{k:v for k,v in options.get("variants",{}).items() if k.split(".")[0]==name},
            "observations":[v for v in options["pairedObservations"] if v["structure"]==name]},
            "coverage limited")
    modeled = "snapshot/Research/options_overlays.json"
    if (out/modeled).exists():
        for i,row in enumerate(read(modeled)["results"]):
            add(f"options.modeled-{i+1}-{row['mode']}","archived modeled option overlay",
                {"mode":row["mode"],"sizing":row["sizing"],"archivedIndex":i},modeled,row,"modeled")
    return records


def option_rows(out):
    source=readonly(out/"option-grid-funded.sqlite3")
    plan=json.loads((out/"option-grid-plan.json").read_text())["plan"]
    try:
        for row in source.execute("select id,design,result from runs order by id"):
            yield (row["id"],"modeled whole-contract option portfolio",
                   {**json.loads(row["design"]),"method":plan},"option-grid-funded.sqlite3",json.loads(row["result"]),"modeled")
    finally: source.close()


def register(out):
    snap = json.loads((out/"snapshot.json").read_text())
    target = Path(snap["catalog"]["source"]).resolve()
    frozen = (out/"snapshot"/STORES["catalog"]).resolve()
    if target == frozen or not target.is_file():
        raise ValueError("Could not resolve the original project catalog")
    records = collect(out)
    # The immutable experiment ID pins inputs, research implementations and results.
    # Repeated identical imports reuse all rows, and evidence revisions remain queryable.
    inputs = {k:v["sha256"] for k,v in snap.items() if "sha256" in v}
    code = {f.relative_to(ROOT).as_posix():sha(f) for f in sorted((ROOT/"engine").glob("cross_market_*.py"))
            if f.stem not in ("cross_market_registry","cross_market_report","cross_market_grid","cross_market_grid_review")}
    for name in ("market_data","costs","portfolio_sim","research","metrics","options_book","options_data"):
        code["engine/"+name+".py"] = sha(ROOT/"engine"/(name+".py"))
    files={row[3] for row in records}
    has_options=(out/"option-grid-summary.json").exists()
    if has_options: files.add("option-grid-funded.sqlite3")
    artifacts = {f:sha(out/f) for f in sorted(files)}
    evidence = {"inputs":inputs,"code":code,"artifacts":artifacts}
    batch = digest(evidence)
    pinned = readonly(frozen)
    db = sqlite3.connect(target.as_uri()+"?mode=rw",uri=True,timeout=240,isolation_level=None)
    try:
        # Verify the campaign identity before extending its schema. Worker-managed
        # tables remain read-only throughout the import.
        sql = "select id,design from trials where id in (1,350540,658125) order by id"
        anchor = db.execute(sql).fetchall()
        if len(anchor)!=3 or anchor != [tuple(row) for row in pinned.execute(sql)]:
            raise ValueError("Project grid differs from the pinned grid")
        db.execute("begin immediate")
        db.execute("""create table if not exists research_batches
            (id text primary key,registered_at text not null default current_timestamp,provenance text not null)""")
        db.execute("""create table if not exists research_designs
            (id text primary key,family text not null,definition text not null)""")
        db.execute("""create table if not exists research_evaluations
            (design text not null references research_designs(id),batch text not null references research_batches(id),
             artifact text not null,grade text not null,result text not null, primary key(design,batch))""")
        db.execute("insert or ignore into research_batches(id,provenance) values(?,?)",(batch,canonical(evidence)))
        ids=[]
        for key,family,definition,file,result,grade in chain(records,option_rows(out) if has_options else ()):
            ids.append(key)
            spec = canonical(definition)
            db.execute("insert or ignore into research_designs values(?,?,?)",(key,family,spec))
            if db.execute("select family,definition from research_designs where id=?",(key,)).fetchone() != (family,spec):
                raise ValueError(f"Versioned design {key} changed. Assign a new version.")
            db.execute("insert or ignore into research_evaluations values(?,?,?,?,?)",(key,batch,file,grade,canonical(result)))
            if len(ids)%128==0:
                db.commit()
                db.execute("begin immediate")
        count = db.execute("select count(*) from research_evaluations where batch=?",(batch,)).fetchone()[0]
        if count != len(ids):
            raise ValueError("Registry count does not match study output")
        db.commit()
    finally:
        db.close()
        pinned.close()
    with readonly(target) as check:
        grades = dict(check.execute("select grade,count(*) from research_evaluations where batch=? group by grade",(batch,)))
        original = dict(check.execute("select status,count(*) from trials group by status"))
        design_count = check.execute("select count(*) from research_designs").fetchone()[0]
        evaluated_count=check.execute("select count(distinct design) from research_evaluations where grade not in ('coverage limited','proposal')").fetchone()[0]
        if sum(grades.values()) != len(ids):
            raise ValueError("Could not read back all committed evaluations")
    check.close()
    write_json(out/"registered-research.json",{"database":str(target),"batch":batch,"evaluations":count,"grades":grades,
               "originalGrid":original,"researchDesignsInDatabase":design_count,
               "totalDesignRecords":sum(original.values())+design_count,
               "totalWithHistoricalResults":original.get("complete",0)+evaluated_count,
               "performanceResultsInBatch":count-grades.get("coverage limited",0),
               "ids":ids,"artifactSha256":artifacts})
    print(f"Verified {count} registered research evaluations in {target}. Batch {batch}")


if __name__ == "__main__":
    p=argparse.ArgumentParser(description=__doc__)
    p.add_argument("--out",type=Path,default=DEFAULT_OUT)
    register(p.parse_args().out.resolve())
