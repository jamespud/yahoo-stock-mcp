"""Bounded, read-only access to published snapshots under an operator-selected directory."""
import json
import re
from datetime import date
from pathlib import Path

from .capture import DATASETS
from .http import require
from .snapshot import manifest_at, read

NAME = re.compile(r"[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}")
MAX_ROWS = 100


def published(path):
    files = (path / name for name in ("manifest.json", "plan.json", "requests.json"))
    return (NAME.fullmatch(path.name) and not path.name.endswith((".", ".partial"))
            and path.is_dir() and not path.is_symlink()
            and all(f.is_file() and not f.is_symlink() for f in files))


def page(rows, offset, limit):
    require(type(offset) is int and offset >= 0 and type(limit) is int and 1 <= limit <= MAX_ROWS,
            "expected offset >= 0 and limit 1..100")
    end = offset + limit
    return dict(total=len(rows), offset=offset, nextOffset=end if end < len(rows) else None)


def catalog(directory, *, snapshot=None, dataset=None, offset=0, limit=50):
    """List dataset summaries, or partition keys for one snapshot and dataset."""
    require(not dataset or snapshot, "select a snapshot to list partitions")
    results = []
    for path in sorted(Path(directory).iterdir()):
        if snapshot is not None and path.name != snapshot:
            continue
        if not published(path):
            continue
        manifest = manifest_at(path)
        groups = {}
        for part in manifest["parts"].values():
            name = part["dataset"]
            if dataset and name != dataset:
                continue
            key = (name, part["key"] if dataset else None)
            summary = groups.setdefault(key, dict(snapshot=path.name, dataset=name, key=key[1],
                                                  observed=manifest["observed"], first=part["first"],
                                                  last=part["last"], rows=0, partitions=0))
            summary["rows"] += part["rows"]
            summary["partitions"] += 1
            summary["first"] = min(summary["first"], part["first"])
            summary["last"] = max(summary["last"], part["last"])
        results.extend(groups.values())
    require(snapshot is None or results, "snapshot or dataset not found")
    return dict(**page(results, offset, limit), rows=results[offset:offset + limit])


def query(directory, *, snapshot, dataset, key=None, asOf=None, start=None, end=None,
          filters=None, offset=0, limit=20):
    require(NAME.fullmatch(snapshot) and dataset in DATASETS, "invalid snapshot or dataset")
    path = Path(directory) / snapshot
    require(published(path), "snapshot not found")
    manifest = manifest_at(path)
    require(not any(p.is_symlink() for p in path.glob("*.parquet")), "linked partition")
    require(not (start and end) or date.fromisoformat(start) <= date.fromisoformat(end),
            "start must not exceed end")
    frame = read(path, dataset, asOf, key=key)
    if start:
        frame = frame.loc[frame.date >= date.fromisoformat(start)]
    if end:
        frame = frame.loc[frame.date <= date.fromisoformat(end)]
    require(filters is None or isinstance(filters, dict), "expected a filter object")
    for field, value in (filters or {}).items():
        require(field in frame.columns and isinstance(value, str), "invalid filter field or value")
        frame = frame.loc[frame[field].astype("string").eq(value)]
    info = page(frame, offset, limit)
    selected = frame.sort_values("date", ascending=False, kind="stable").iloc[offset:offset + limit].copy()
    for column in ("date", "available_date", "filingDate", "reportDate", "vintage"):
        if column in selected:
            selected[column] = selected[column].astype("string")
    rows = json.loads(selected.to_json(orient="records", double_precision=15))
    return dict(snapshot=snapshot, dataset=dataset, observed=manifest["observed"],
                asOf=asOf, columns=list(frame.columns), **info, rows=rows)
