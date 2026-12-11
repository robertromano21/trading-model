"""Make pinned, resumable research copies of the databases used by the MSI launcher."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import shutil
import sqlite3
import time


ROOT = Path(__file__).resolve().parents[1]
DEFAULT_DATA = Path(os.getenv("PRICES_DATA_DIR") or ROOT / ".msi-host" / "Massive")
DEFAULT_OUT = ROOT / "logs" / "cross-market-v1"
STORES = {
    "catalog": "Research/experiments/strategy-search-v1.sqlite3",
    "prices": "prices.sqlite3",
    "intraday": "intraday.sqlite3",
    "options": "Options/chains.sqlite3",
    "crypto": "Research/crypto/crypto.sqlite3",
    "macro": "Macro/fred.sqlite3",
    "dynamic": "Research/dynamic-paper.sqlite3",
}


def sha(path):
    with path.open("rb") as f:
        return hashlib.file_digest(f, "sha256").hexdigest()


def json_scalar(value):
    if type(value).__module__.startswith("numpy") and getattr(value,"ndim",None)==0:
        return value.item()
    raise TypeError(f"Unsupported evidence value {type(value).__name__}")


def write_json(path, value):
    tmp = path.with_suffix(".tmp")
    tmp.write_text(json.dumps(value, indent=2, allow_nan=False, default=json_scalar), encoding="utf-8")
    tmp.replace(path)


def readonly(path):
    db = sqlite3.connect(path.resolve().as_uri() + "?mode=ro", uri=True, timeout=15)
    db.row_factory = sqlite3.Row
    db.execute("PRAGMA query_only=ON")
    return db


def snapshot(data, out):
    folder = out / "snapshot"
    folder.mkdir(parents=True, exist_ok=True)
    record = out / "snapshot.json"
    manifest = json.loads(record.read_text()) if record.exists() else {}
    for name, relative in STORES.items():
        src = Path(os.environ.get("PRICES_INTRADAY_DB") or data / relative) if name == "intraday" else data / relative
        dest = folder / relative
        if name in manifest and dest.exists():
            if manifest[name]["source"] != str(src.resolve()) or sha(dest) != manifest[name]["sha256"]:
                raise ValueError(f"Snapshot mismatch for {name}. Use a fresh output directory.")
            continue
        if not src.is_file():
            if name in ("catalog", "prices"):
                raise FileNotFoundError(src)
            manifest[name] = {"source": str(src.resolve()), "missing": True}
            continue
        dest.parent.mkdir(parents=True, exist_ok=True)
        tmp = dest.with_suffix(".partial")
        if shutil.disk_usage(out).free < src.stat().st_size + 512 * 1024 ** 2:
            raise OSError(f"Insufficient space for {src}")
        # BEGIN plus a first read pins WAL contents before the online backup.
        with readonly(src) as source, sqlite3.connect(tmp) as target:
            source.execute("BEGIN")
            source.execute("SELECT count(*) FROM sqlite_master").fetchone()
            at = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
            source.backup(target, pages=2048, sleep=.05)
            target.execute("PRAGMA journal_mode=DELETE")
        source.close()
        target.close()
        tmp.replace(dest)
        manifest[name] = {"source": str(src.resolve()), "relative": relative, "sha256": sha(dest),
                          "bytes": dest.stat().st_size, "readAtUtc": at}
        write_json(record, manifest)
        print(name, manifest[name], flush=True)
    # Spot history is stored as per-symbol CSVs. Copy only stable input bytes.
    files = list((data / "Research" / "crypto" / "spot").glob("*.csv"))
    for relative in ("Macro/fred_long/manifest.json","Macro/index_long/manifest.json","Research/swarm/design.json",
                     "Research/options_overlays.json","Research/schwab_daily_backfill.json"):
        if (data/relative).is_file():
            files.append(data/relative)
    for src in sorted(files):
        relative = src.relative_to(data)
        key = relative.as_posix()
        dest = folder / relative
        if key in manifest and dest.exists():
            if sha(dest) != manifest[key]["sha256"] or manifest[key]["source"] != str(src.resolve()):
                raise ValueError(f"Snapshot mismatch for {key}")
            continue
        dest.parent.mkdir(parents=True, exist_ok=True)
        before = sha(src)
        shutil.copyfile(src, dest)
        if sha(dest) != before or sha(src) != before:
            raise ValueError(f"Changing input {key}, retry the snapshot")
        manifest[key] = {"source": str(src.resolve()), "relative": key, "sha256": before}
    write_json(record, manifest)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--data", type=Path, default=DEFAULT_DATA)
    parser.add_argument("--out", type=Path, default=DEFAULT_OUT)
    args = parser.parse_args()
    snapshot(args.data.resolve(), args.out.resolve())
