"""Immutable local research runs. Date cutoffs are end-of-day New York."""
import json
import re
from datetime import UTC, date, datetime
from itertools import chain
from pathlib import Path

import pandas as pd
import pyarrow as pa
import pyarrow.compute as pc
import pyarrow.parquet as pq

from .capture import DATASETS, Capture, atomic, capture, digest, encoded, read_checked
from .disclosures import partitions
from .edgar import FORMS, NY, SCOPES
from .http import FRED, require
from .normalize import normalize


def validate(plan):
    selected = set(plan["datasets"])
    require(selected and selected <= set(DATASETS), "invalid datasets")
    for dataset, param in (("submissions", "ciks"), ("short_interest", "settlements"),
                           ("short_volume", "volumes"), ("treasury", "years"),
                           ("alfred", "vintages"), ("alfred", "series"), ("real_yields", "years"),
                           *SCOPES.items()):
        require(dataset not in selected or plan[param], f"{dataset} requires {param}")
    require("companyfacts" not in selected or "submissions" in selected, "include submissions")
    require(all(re.fullmatch("[0-9]{10}", key) and int(key) for scope in set(SCOPES.values())
                for key in plan.get(scope, [])), "invalid CIK")
    require(set(plan["series"]) <= set(FRED.split()), "unsupported ALFRED series")
    today = datetime.now(NY).date()
    window = []
    if selected.intersection(FORMS):
        require(1 <= plan["filing_limit"] <= 1000, "filing limit must be 1..1000")
        window = [plan["filed_from"], plan["filed_to"]]
        require(window[0] <= window[1], "invalid filing window")
    for value in [plan["through"], *window, *plan["settlements"], *plan["volumes"], *plan["vintages"]]:
        day = date.fromisoformat(value)
        require(str(day) == value and day <= today, "expected ISO date no later than today (ET)")
    require(all(1990 <= year <= today.year for year in plan["years"]), "invalid Treasury year")
    for key, values in plan.items():
        if isinstance(values, list):
            require(len(values) == len(set(values)), "duplicate " + key)


def sync(root, plan, resume=False):
    root = Path(root)
    validate(plan)
    require(not root.name.endswith(".partial"), "reserved staging suffix")
    if root.exists():
        raise FileExistsError(root)
    stage = root.with_name(f".{root.name}.partial")
    stage.mkdir(mode=0o700, parents=True, exist_ok=resume)
    plan_file = stage / "plan.json"
    if plan_file.exists():
        require(json.loads(plan_file.read_bytes()) == plan, "resume requires identical plan")
    else:
        require(not any(stage.iterdir()), "missing plan in nonempty staging directory")
        atomic(plan_file, encoded(plan))
    client = Capture(stage)
    pages = capture(client, plan)
    require(client.requested == client.records.keys(), "request inventory mismatch")
    observed = observation_day(client.records)

    def load(name):
        return read_checked(stage / name, client.records[name]["sha256"])

    parts = {}
    for dataset, key, records in chain(normalize(plan, load, pages), partitions(plan, load)):
        rows = list(records)
        require(rows, f"empty dataset {dataset}/{key}")
        # A fund filing can become public later than acceptance. Only use it once observed.
        if dataset not in ("submissions", "companyfacts", "alfred", "form4", "events8k", "holdings13f"):
            for row in rows:
                row["available_date"] = observed
        # Include optional fields even if absent from the first observation.
        names = dict.fromkeys(col for row in rows for col in row)
        table = pa.table({col: [r.get(col) for r in rows] for col in names})
        target = stage / f"{dataset}-{key}.parquet"
        pq.write_table(table, target, compression="zstd")
        dates = [r["date"] for r in rows]
        parts[target.name] = dict(dataset=dataset, key=key, rows=len(rows),
                                  first=str(min(dates)), last=str(max(dates)),
                                  sha256=digest(target.read_bytes()))
    require({p["dataset"] for p in parts.values()} == set(plan["datasets"]), "incomplete run")
    manifest = dict(schema=1, created=datetime.now(UTC).isoformat(), observed=str(observed),
                    plan=plan, requests=client.records, parts=parts)
    check_inventory(stage, manifest)
    check_files(stage, manifest)
    atomic(stage / "manifest.json", encoded(manifest))
    stage.rename(root)
    return manifest


def manifest_at(root):
    root = Path(root)
    require(not root.name.endswith(".partial"), "unpublished snapshot")
    manifest = json.loads((root / "manifest.json").read_bytes())
    check_inventory(root, manifest)
    return manifest


def observation_day(requests):
    return max(datetime.fromisoformat(r["fetched_at"]) for r in requests.values()).astimezone(NY).date()


def check_inventory(root, manifest):
    require(manifest["observed"] == str(observation_day(manifest["requests"])), "wrong observation day")
    for name, part in manifest["parts"].items():
        require(isinstance(part["key"], str) and type(part["rows"]) is int and part["rows"] > 0,
                "invalid partition metadata")
        require(date.fromisoformat(part["first"]) <= date.fromisoformat(part["last"]),
                "invalid partition dates")
        require(name == f"{part['dataset']}-{part['key']}.parquet", "wrong partition key")
    require(manifest["schema"] == 1, "unknown snapshot schema")
    require({part["dataset"] for part in manifest["parts"].values()} ==
            set(manifest["plan"]["datasets"]), "missing dataset")
    require({p.name for p in root.glob("*.parquet")} == set(manifest["parts"]),
            "partition inventory mismatch")


def checked_file(root, name, item):
    require(re.fullmatch("[a-zA-Z0-9_.-]+", name), "invalid filename")
    return read_checked(Path(root) / name, item["sha256"])


def parquet(root, name, item):
    with pq.ParquetFile(pa.BufferReader(checked_file(root, name, item))) as file:
        return file.read(use_threads=False)


def check_files(root, manifest):
    require(json.loads((root / "plan.json").read_bytes()) == manifest["plan"], "plan mismatch")
    require(json.loads((root / "requests.json").read_bytes()) == manifest["requests"], "request mismatch")
    for name, item in manifest["requests"].items():
        checked_file(root, name, item)
    for name, item in manifest["parts"].items():
        table = parquet(root, name, item)
        require(table.num_rows == item["rows"], "wrong row count")
        bounds = pc.min_max(table["date"]).as_py()
        require(str(bounds["min"]) == item["first"] and str(bounds["max"]) == item["last"],
                "wrong partition date range")


def verify(root):
    manifest = manifest_at(root)
    check_files(Path(root), manifest)
    return manifest


def read(root, dataset, as_of=None, *, key=None):
    """Return a DataFrame. Without a cutoff all versions are returned for inspection."""
    manifest = manifest_at(root)
    frames = []
    for name, item in manifest["parts"].items():
        if item["dataset"] == dataset and (key is None or item["key"] == key):
            table = parquet(root, name, item)
            frames.append(table.to_pandas(use_threads=False))
    require(frames, f"partition not captured: {dataset}/{key}")
    frame = pd.concat(frames, ignore_index=True)
    if as_of is not None:
        day = date.fromisoformat(as_of) if isinstance(as_of, str) else as_of
        mask = frame.available_date.notna() & (frame.available_date <= day) & (frame.date <= day)
        frame = frame.loc[mask]
        if dataset == "alfred" and not frame.empty:
            latest = frame.groupby("series").vintage.transform("max")
            frame = frame.loc[frame.vintage == latest]
    return frame.reset_index(drop=True)
