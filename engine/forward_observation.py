"""Publish immutable daily closes for registered versions of existing paper accounts."""

import json
import math
import os
import sys
import tempfile


def record_marks(directory, family, publication, samples):
    """Each sample is (account ID, configuration, close date, equity, input version)."""
    if not directory.is_dir():
        return
    for path in directory.glob(f"{family}-*.json"):
        try:
            entry = json.loads(path.read_text(encoding="utf-8"))
            sample = samples.get(entry["id"])
            if not sample or entry["implementation"] != publication["implementationFiles"]:
                continue
            configuration, date, equity, input_version = sample
            if entry["configuration"] != configuration or date <= entry["registeredAt"][:10] or not math.isfinite(equity) or equity <= 0:
                continue
            target_dir = directory / "marks" / path.stem
            target_dir.mkdir(parents=True, exist_ok=True)
            target = target_dir / f"{date}.json"
            if target.exists():
                continue
            mark = {"date": date, "equity": equity, "inputVersion": input_version, "recordedAt": publication["recordedAt"]}
            with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", dir=target_dir, delete=False) as temp:
                json.dump(mark, temp, allow_nan=False)
            try:
                # Linking is atomic and leaves an existing close intact after a retry.
                os.link(temp.name, target)
            except FileExistsError:
                pass
            finally:
                os.unlink(temp.name)
        except (OSError, TypeError, ValueError, KeyError) as error:
            print(f"Forward observation {path.name}: {error}", file=sys.stderr)
