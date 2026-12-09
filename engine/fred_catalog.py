"""Cache a broad, searchable set of FRED chart histories in the local macro database."""

import argparse
from contextlib import closing
import csv
from datetime import date, datetime, timedelta, timezone
import json
import math
from pathlib import Path
import re
import sqlite3
from urllib.parse import urlencode

import fred_macro as fred

ID = re.compile(r"[A-Z0-9][A-Z0-9_]{1,63}")
TOPICS = (
    "unemployment", "payrolls wages labor", "consumer price inflation", "producer prices",
    "real GDP", "personal income consumption", "treasury yield interest rates", "credit spread financial conditions",
    "money supply Federal Reserve balance sheet", "exchange rate dollar", "international trade imports exports",
    "housing permits home prices", "industrial production capacity utilization", "commodity oil energy prices",
    "consumer sentiment confidence", "government debt deficit", "international unemployment GDP", "stock market volatility",
)


def connect(path):
    path.parent.mkdir(parents=True, exist_ok=True)
    db = sqlite3.connect(path, timeout=20)
    db.execute("PRAGMA journal_mode=WAL")
    db.executescript("""
        CREATE TABLE IF NOT EXISTS fred_series (
          id TEXT PRIMARY KEY, title TEXT NOT NULL, unit TEXT, frequency TEXT,
          topic TEXT, popularity INTEGER NOT NULL DEFAULT 0,
          checked_on TEXT, local_version TEXT
        );
        CREATE TABLE IF NOT EXISTS fred_observations (
          series_id TEXT NOT NULL, date TEXT NOT NULL, value REAL NOT NULL,
          PRIMARY KEY(series_id, date)
        ) WITHOUT ROWID;
        CREATE TABLE IF NOT EXISTS fred_catalog_state (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    """)
    return db


def valid_rows(rows):
    for day, raw in rows:
        try:
            value = float(raw)
            if len(day) == 10 and date.fromisoformat(day) and math.isfinite(value):
                yield day, value
        except (TypeError, ValueError):
            continue


def write_points(db, key, points):
    db.executemany("""INSERT INTO fred_observations VALUES (?, ?, ?)
        ON CONFLICT(series_id, date) DO UPDATE SET value=excluded.value""",
        ((key, day, value) for day, value in points))


def sync_local(db, macro_dir):
    files = {}
    for directory in (macro_dir / "fred", macro_dir / "fred_long"):
        for path in directory.glob("*.csv"):
            if ID.fullmatch(path.stem):
                files.setdefault(path.stem, []).append(path)
    for key, sources in files.items():
        version = "|".join(f"{file.parent.name}:{file.stat().st_mtime_ns}" for file in sources)
        saved = db.execute("SELECT local_version FROM fred_series WHERE id=?", (key,)).fetchone()
        if saved and saved[0] == version:
            continue
        info = fred.SERIES.get(key)
        with db:
            for file in sources:
                with file.open(encoding="utf-8-sig", newline="") as stream:
                    reader = csv.reader(stream)
                    next(reader, None)
                    write_points(db, key, valid_rows((row[0], row[1]) for row in reader if len(row) >= 2))
            db.execute("""INSERT INTO fred_series(id,title,frequency,topic,local_version) VALUES (?,?,?,?,?)
                ON CONFLICT(id) DO UPDATE SET local_version=excluded.local_version""",
                (key, info[2] if info else key, info[0] if info else None, info[3] if info else None, version))
    with db:
        for key, (frequency, _, title, topic) in fred.DERIVED.items():
            db.execute("UPDATE fred_series SET title=?,frequency=?,topic=? WHERE id=? AND title=?",
                       (title, frequency, topic, key, key))


def discover(db, limit, topics=TOPICS):
    key = fred._api_key()
    if not key:
        raise fred.FredError("FRED_API_KEY is needed for catalog discovery.")
    candidates = {}
    errors = {}
    recent = (date.today() - timedelta(days=3 * 365)).isoformat()
    for topic in topics:
        params = {"search_text": topic, "order_by": "popularity", "sort_order": "desc", "limit": limit,
                  "api_key": key, "file_type": "json"}
        try:
            result = fred._get("https://api.stlouisfed.org/fred/series/search?" + urlencode(params),
                               accept="application/json", safe_name=topic)
            for row in json.loads(result).get("seriess", []):
                if ID.fullmatch(row["id"]) and row["observation_end"] >= recent:
                    candidates.setdefault(row["id"], (row, topic))
        except (fred.FredError, ValueError, KeyError) as error:
            errors[topic] = str(error)
    with db:
        db.executemany("""INSERT INTO fred_series(id,title,unit,frequency,topic,popularity) VALUES (?,?,?,?,?,?)
            ON CONFLICT(id) DO UPDATE SET title=excluded.title,unit=excluded.unit,frequency=excluded.frequency,
              topic=excluded.topic,popularity=excluded.popularity""",
            ((key, row["title"], row.get("units_short") or row.get("units"), row.get("frequency_short"), topic, row.get("popularity", 0))
             for key, (row, topic) in candidates.items()))
    return len(candidates), errors


def register_core(db):
    with db:
        db.executemany("INSERT OR IGNORE INTO fred_series(id,title,frequency,topic) VALUES (?,?,?,?)",
                       ((key, title, frequency, topic) for key, (frequency, _, title, topic) in fred.SERIES.items()))


def refresh(db, limit=None, start=None, max_age_hours=6, macro=None):
    clock = datetime.now(timezone.utc)
    keyed = fred.has_key()
    cutoff = (clock - timedelta(hours=max_age_hours)).isoformat(timespec="seconds")
    candidates = db.execute("""SELECT s.id, s.checked_on, max(o.date)
        FROM fred_series s LEFT JOIN fred_observations o ON o.series_id=s.id
        WHERE coalesce(s.checked_on,'')<? AND s.id NOT IN ('DOLLAR_MAJOR_LONG','DOLLAR_BROAD_LONG')
        GROUP BY s.id ORDER BY coalesce(s.checked_on,''), s.popularity DESC LIMIT ?""", (cutoff, limit if limit is not None else -1)).fetchall()
    errors = {}
    for index, (key, checked, latest) in enumerate(candidates, 1):
        try:
            since = (date.fromisoformat(latest) - timedelta(days=400)).isoformat() if checked and latest else start
            if macro and key in fred.SERIES:
                values, _ = fred.update_series(key, root=macro / "fred_long", prefer_api=keyed)
                points = ((day.date().isoformat(), float(value)) for day, value in values.items())
            elif keyed:
                data = fred.fetch_api(key, start=since)
                points = ((row["date"], row["value"]) for row in data)
            else:
                values = fred.fetch_graph(key, start=since)
                points = ((day.date().isoformat(), float(value)) for day, value in values.items())
            points = list(valid_rows(points))
            if not points:
                errors[key] = "No observations returned"
                continue
            with db:
                write_points(db, key, points)
                db.execute("UPDATE fred_series SET checked_on=? WHERE id=?",
                           (datetime.now(timezone.utc).isoformat(timespec="seconds"), key))
        except (fred.FredError, ValueError, KeyError) as error:
            errors[key] = str(error)
        if index % 25 == 0:
            print(f"FRED histories checked {index}/{len(candidates)}", flush=True)
    return errors


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--discover", type=int, metavar="RESULTS_PER_TOPIC")
    parser.add_argument("--refresh", type=int, metavar="MAX_SERIES")
    parser.add_argument("--scheduled", action="store_true", help="Refresh saved series; report a one-line summary for the host.")
    args = parser.parse_args()
    if args.discover is not None and not 1 <= args.discover <= 100:
        parser.error("--discover must be between 1 and 100")
    macro = fred.FRED_LONG_DIR.parent
    with closing(connect(macro / "fred.sqlite3")) as db:
        sync_local(db, macro)
        if args.scheduled:
            register_core(db)
        saved_discovery = db.execute("SELECT value FROM fred_catalog_state WHERE key='discovered'").fetchone()
        depth = args.discover or (30 if args.scheduled and fred.has_key() and not saved_discovery else 0)
        discovered, discovery_errors = discover(db, depth) if depth else (0, {})
        if depth and not discovery_errors and discovered:
            with db:
                db.execute("INSERT OR REPLACE INTO fred_catalog_state VALUES ('discovered','1')")
        errors = refresh(db, args.refresh, start=fred.FULL_START, macro=macro) if depth or args.refresh or args.scheduled else {}
        count, observations = db.execute("SELECT count(DISTINCT series_id),count(*) FROM fred_observations").fetchone()
        oldest = db.execute("""SELECT min(coalesce(checked_on,'')) FROM fred_series
            WHERE id NOT IN ('DOLLAR_MAJOR_LONG','DOLLAR_BROAD_LONG')""").fetchone()[0]
        checked = datetime.fromisoformat(oldest).replace(tzinfo=timezone.utc) if oldest else None
        next_refresh = (checked + timedelta(hours=6)).isoformat(timespec="seconds") if checked else None
        print(json.dumps({"discovered": discovered, "series": count, "observations": observations,
                          "discoveryErrors": discovery_errors, "historyErrors": errors, "nextRefreshAt": next_refresh}))


if __name__ == "__main__":
    main()
