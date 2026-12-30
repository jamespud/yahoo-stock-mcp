"""Bounded, read-only access to published snapshots under an operator-selected directory."""
import math
import re
from contextlib import ExitStack
from datetime import date
from pathlib import Path

import pandas as pd
import pyarrow as pa
import pyarrow.parquet as pq

from .capture import DATASETS
from .http import require
from .snapshot import checked_file, manifest_at

NAME = re.compile(r"[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}")
MAX_ROWS = 100
MAX_SCAN_ROWS = 250_000
MAX_PARTS = 128
MAX_FILE_BYTES = 64 << 20
MAX_DECODED_BYTES = 128 << 20
BUDGET_ERROR = "query exceeds scan budget, select a smaller partition with key"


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
    invalid = []
    for path in sorted(Path(directory).iterdir()):
        if snapshot is not None and path.name != snapshot:
            continue
        try:
            if not published(path):
                continue
            manifest = manifest_at(path)
        except (OSError, ValueError, KeyError, TypeError, AttributeError, OverflowError):
            if snapshot is not None:
                raise ValueError("invalid snapshot") from None
            invalid.append(path.name)
            continue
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
    return dict(**page(results, offset, limit), invalidSnapshots=invalid, rows=results[offset:offset + limit])


def open_parts(stack, path, manifest, dataset, key):
    parts = [(name, item) for name, item in manifest["parts"].items()
             if item["dataset"] == dataset and (key is None or item["key"] == key)]
    require(parts, "partition not captured")
    require(len(parts) <= MAX_PARTS and sum(item["rows"] for _, item in parts) <= MAX_SCAN_ROWS,
            BUDGET_ERROR)
    require(sum((path / name).stat().st_size for name, _ in parts) <= MAX_FILE_BYTES, BUDGET_ERROR)
    files = []
    decoded = 0
    for name, item in parts:
        data = checked_file(path, name, item)
        file = stack.enter_context(pq.ParquetFile(pa.BufferReader(data)))
        meta = file.metadata
        require(meta.num_rows == item["rows"], "wrong row count")
        decoded += sum(meta.row_group(i).total_byte_size for i in range(meta.num_row_groups))
        require(decoded <= MAX_DECODED_BYTES, BUDGET_ERROR)
        files.append(file)
    return files


def match(column, text):
    if pd.api.types.is_bool_dtype(column):
        require(text.lower() in ("true", "false"), "expected true or false")
        return column.eq(text.lower() == "true")
    if pd.api.types.is_numeric_dtype(column):
        value = float(text)
        require(math.isfinite(value), "expected finite numeric filter")
        return column.eq(value)
    return column.astype("string").eq(text)


def select_page(files, dataset, cutoff, start, end, filters, offset, limit):
    # Only carry observation dates, predicate columns and row locations through the sort.
    fields = {"date", *filters}
    if cutoff:
        fields.add("available_date")
        if dataset == "alfred":
            fields.update(("series", "vintage"))
    keep = ["_part", "_row", "_matches", "date"]
    if cutoff and dataset == "alfred":
        keep.extend(("series", "vintage"))
    frames = []
    for index, file in enumerate(files):
        projection = sorted(fields.intersection(file.schema_arrow.names))
        frame = file.read(columns=projection, use_threads=False).to_pandas(use_threads=False)
        frame["_part"] = index
        frame["_row"] = frame.index
        if cutoff:
            frame = frame.loc[frame.available_date.notna() & (frame.available_date <= cutoff)
                              & (frame.date <= cutoff)]
        # Compare before concat can coerce numeric fields to object in all-null partitions.
        # Apply the mask after vintage selection so filters cannot revive an older vintage.
        frame["_matches"] = True
        for field, value in filters.items():
            if field not in frame or frame[field].isna().all():
                frame["_matches"] = False
                break
            frame["_matches"] &= match(frame[field], value).fillna(False)
        frames.append(frame[keep])
    frame = pd.concat(frames, ignore_index=True)
    if cutoff and dataset == "alfred" and not frame.empty:
        frame = frame.loc[frame.vintage == frame.groupby("series").vintage.transform("max")]
    if start:
        frame = frame.loc[frame.date >= start]
    if end:
        frame = frame.loc[frame.date <= end]
    frame = frame.loc[frame["_matches"]]
    info = page(frame, offset, limit)
    selected = frame.sort_values("date", ascending=False, kind="stable").iloc[offset:offset + limit]
    return info, selected[["_part", "_row"]].reset_index(drop=True)


def fetch_page(files, selected, columns):
    rows = [None] * len(selected)
    for part, group in selected.groupby("_part"):
        targets = dict(zip(group["_row"], group.index))
        base = 0
        for batch in files[part].iter_batches(batch_size=1024, use_threads=False):
            for index in list(targets):
                if index < base + batch.num_rows:
                    row = batch.slice(index - base, 1).to_pylist()[0]
                    for field, value in row.items():
                        if isinstance(value, date):
                            row[field] = value.isoformat()
                    rows[targets.pop(index)] = {col: row.get(col) for col in columns}
            if not targets:
                break
            base += batch.num_rows
    return rows


def query(directory, *, snapshot, dataset, key=None, asOf=None, start=None, end=None,
          filters=None, offset=0, limit=20):
    require(NAME.fullmatch(snapshot) and dataset in DATASETS, "invalid snapshot or dataset")
    path = Path(directory) / snapshot
    require(published(path), "snapshot not found")
    manifest = manifest_at(path)
    require(not any(p.is_symlink() for p in path.glob("*.parquet")), "linked partition")
    cutoff, start, end = (date.fromisoformat(d) if d else None for d in (asOf, start, end))
    require(not (start and end) or start <= end, "start must not exceed end")
    require(filters is None or isinstance(filters, dict), "expected a filter object")
    filters = filters or {}
    with ExitStack() as stack:
        files = open_parts(stack, path, manifest, dataset, key)
        columns = list(dict.fromkeys(col for f in files for col in f.schema_arrow.names))
        require(all(k in columns and isinstance(v, str) for k, v in filters.items()), "invalid filter")
        info, selected = select_page(files, dataset, cutoff, start, end, filters, offset, limit)
        rows = fetch_page(files, selected, columns)
    return dict(snapshot=snapshot, dataset=dataset, observed=manifest["observed"],
                asOf=asOf, columns=columns, **info, rows=rows)
