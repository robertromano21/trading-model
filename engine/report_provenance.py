"""Record the source version and the declared input scope for local strategy publications."""

import hashlib
import json
import subprocess
from datetime import datetime, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


def _sha256(value):
    return hashlib.sha256(value).hexdigest()


def _json(value):
    return json.dumps(value, sort_keys=True, separators=(",", ":"), default=str).encode()


def frame_version(frames):
    """Fingerprint the named, indexed values handed to a research run."""
    import pandas as pd

    hashes = {}
    for name, frame in sorted(frames.items()):
        row_hashes = pd.util.hash_pandas_object(frame, index=True)
        shape = {"columns": list(getattr(frame, "columns", [getattr(frame, "name", None)])),
                 "dtype": str(getattr(frame, "dtypes", None)), "pandas": pd.__version__}
        hashes[name] = _sha256(_json(shape) + row_hashes.to_numpy(dtype="<u8").tobytes())
    return _sha256(_json(hashes))


def provenance(files, data_version=None, method=None):
    try:
        commit = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=ROOT, stderr=subprocess.DEVNULL,
                                         text=True, timeout=4).strip()
    except (OSError, subprocess.SubprocessError):
        commit = None
    implementation = {}
    for filename in sorted(files):
        path = ROOT / "engine" / filename
        implementation[filename] = _sha256(path.read_bytes().replace(b"\r\n", b"\n"))
    return {"schemaVersion": 1, "recordedAt": datetime.now(timezone.utc).isoformat(), "codeRevision": commit,
            "implementationSha256": _sha256(_json(implementation)), "implementationFiles": implementation,
            "dataVersion": data_version, "dataVersionMethod": method}
