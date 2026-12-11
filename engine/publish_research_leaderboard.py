"""Publish a compact, read-only ranking index from the registered research evaluations."""
import argparse
from contextlib import closing
from datetime import date
import gzip
import json
import math
from pathlib import Path
from tempfile import NamedTemporaryFile

from cross_market_snapshot import DEFAULT_OUT, ROOT, STORES, readonly


def ranking_fields(family, spec, result):
    """Return name, period description, performance, drawdown, CAGR, Sharpe and search symbols."""
    first = last = cagr = sharpe = None
    name = spec.get("name") or spec.get("rule")
    net = drawdown = None
    period = ""
    if family == "ETF portfolio grid":
        name = f"{spec['basket']} · {spec['cadence']} {spec['signal']} · {spec['filter']} · {spec['sizing']} · top {spec['maxPositions']} · {spec['regime']}"
        net, drawdown = result.get("testNet"), result.get("maxDrawdown")
        first, last = result.get("testStart"), result.get("testEnd")
    elif family == "modeled whole-contract option portfolio":
        name = f"{spec['symbol']} {spec['shape'].replace('_', ' ')} · {spec['dte']} DTE · {spec['wing']:.1%} wing · {spec['signal']} · {spec['sizing']} · {spec['maxHoldingSessions']} sessions"
        net, drawdown = result.get("testNet"), result.get("drawdown")
        first, last = result.get("matchedStart"), result.get("last")
    elif family == "ETF allocation":
        stats = result.get("test", {}).get("1", {})
        net, drawdown = stats.get("periodReturn"), stats.get("drawdown")
        first, last = result.get("first"), result.get("last")
    elif family in ("daily portfolio", "horizon selector", "funded downside"):
        stats = result.get("base", result)
        net, drawdown = stats.get("periodReturn"), stats.get("drawdown")
        period = f"{stats['sessions']:,} sessions" if stats.get("sessions") else ""
        if family == "horizon selector":
            name = f"{spec['sessions']}-session selector"
            folds = result.get("folds") or []
            if folds:
                first, last = folds[0].get("testFirst"), folds[-1].get("testLast")
    elif family == "archived modeled option overlay":
        name = f"{spec['mode'].replace('_', ' ')} · {spec['sizing']}"
        stats = result.get("overlayOOS", {})
        net, drawdown, cagr, sharpe = (stats.get(k) for k in ("totalReturn", "maxDrawdown", "cagr", "sharpe"))
        period = f"Out of sample from {result['oosStart']}" if result.get("oosStart") else "Out of sample"
    elif family == "original marker combinations":
        name = f"Original marker combination · {spec['rule']}"
        net, drawdown = result.get("testNet"), result.get("testDrawdown")
        period = f"{result['testSessions']} test sessions"
    elif family == "grid selector":
        name, net = "Monthly grid family selector", result.get("compoundedNetSleeves")
        period = f"{len(result.get('folds', []))} monthly folds"
    elif family == "five-minute relative price and volume":
        name = "Five-minute relative price and volume"
        net = result.get("base", {}).get("return")
        drawdown = result.get("base", {}).get("drawdownOnClosedTrades")
        period = "Closed-trade drawdown"
    elif family == "observed option packages":
        name = spec["shape"].replace("_", " ")
    if first and last:
        period = f"{first} – {last}"
        days = (date.fromisoformat(last) - date.fromisoformat(first)).days
        if days >= 365 and net is not None and net >= -1 and cagr is None:
            cagr = (1 + net) ** (365.2425 / days) - 1
    values = [v if isinstance(v, (float, int)) and math.isfinite(v) else None for v in (net, drawdown, cagr, sharpe)]
    return [name if isinstance(name, str) else None, period, *values, " ".join(spec.get("symbols", []))]


def publish(out):
    catalog = Path(json.loads((out / "snapshot.json").read_text())["catalog"]["source"]).resolve()
    data_dir = catalog.parents[len(Path(STORES["catalog"]).parts) - 1]
    # The live dashboard supplies its data directory. Different local catalogs get distinct files.
    normalized = data_dir.as_posix()
    key = 2166136261
    for byte in normalized.encode("utf-8"):
        key = ((key ^ byte) * 16777619) & 0xffffffff
    target = ROOT / "public" / "research-rankings" / f"{key:08x}.json.gz"
    with closing(readonly(catalog)) as db:
        db.execute("begin")
        available = db.execute("select 1 from sqlite_master where name='research_designs'").fetchone()
        rows = []
        if available:
            # Prefer the continuously funded ETF book to its auxiliary annual-reset comparison.
            # Window only over identifiers, so the large trade journals never enter the sort.
            query = """with choices as (
                select e.design,e.batch,row_number() over(partition by e.design order by
                  case e.grade when 'annual-cohort comparison' then 1 when 'coverage limited' then 2 when 'proposal' then 3 else 0 end,
                  b.registered_at desc,b.rowid desc) as choice
                from research_evaluations e join research_batches b on b.id=e.batch)
                select d.id,d.family,d.definition,e.grade,e.result,e.batch from research_designs d
                left join choices c on c.design=d.id and c.choice=1
                left join research_evaluations e on e.design=d.id and e.batch=c.batch order by d.id"""
            for row in db.execute(query):
                key_id, family, definition, grade, result, batch = row
                fields = ranking_fields(family, json.loads(definition), json.loads(result)) if result else [None, "", None, None, None, None, ""]
                rows.append([key_id, family, grade or "proposal", *fields, batch])
            if len(rows) != db.execute("select count(*) from research_designs").fetchone()[0]:
                raise ValueError("Research ranking count differs from the catalog")
    payload = {"version": 1, "dataDirectory": normalized, "rows": rows}
    target.parent.mkdir(exist_ok=True)
    with NamedTemporaryFile(dir=target.parent, suffix=".tmp", delete=False) as tmp:
        temp_path = Path(tmp.name)
    try:
        with gzip.open(temp_path, "wt", encoding="utf-8", compresslevel=6) as stream:
            json.dump(payload, stream, ensure_ascii=False, allow_nan=False, separators=(",", ":"))
        temp_path.replace(target)
    finally:
        temp_path.unlink(missing_ok=True)
    print(f"Published {len(rows):,} research leaderboard designs ({target.stat().st_size:,} bytes)")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--out", type=Path, default=DEFAULT_OUT)
    publish(parser.parse_args().out.resolve())
