from __future__ import annotations

import gzip
import hashlib
import json
import os
import sqlite3
from pathlib import Path
from typing import Any, Iterator


def _canonical(value: Any) -> str:
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"), sort_keys=False)


def input_id_for(
    library_id: str,
    through: int,
    schema: int,
    objects: list[dict[str, Any]],
    members: list[dict[str, Any]] | None = None,
    quality: list[dict[str, Any]] | None = None,
    versions: list[dict[str, Any]] | None = None,
    standard: list[dict[str, Any]] | None = None,
) -> str:
    payload = {
        "libraryId": library_id,
        "through": through,
        "schema": schema,
        "objects": sorted(objects, key=lambda item: (int(item["seq"]), str(item["captureId"]))),
        "members": sorted(members or [], key=lambda item: (str(item.get("market", "")), str(item.get("id", "")))),
        "quality": sorted(quality or [], key=lambda item: (
            str(item.get("runId", "")), str(item.get("symbol", "")), str(item.get("seriesKey", "")),
        )),
        "versions": sorted(versions or [], key=lambda item: str(item.get("id", ""))),
        "standard": sorted(standard or [], key=lambda item: (
            str(item.get("runId", "")), int(item.get("instrumentId", 0)),
        )),
    }
    return hashlib.sha256(_canonical(payload).encode("utf-8")).hexdigest()[:32]


def _object_path(root_path: str, digest: str) -> Path:
    root = Path(root_path).resolve()
    path = (root / "objects" / f"{digest}.gz").resolve()
    if root not in path.parents:
        raise ValueError("object path escapes its frozen root")
    return path


def verify_object(conn: sqlite3.Connection, digest: str) -> Path:
    record = conn.execute(
        "SELECT bytes, kind, root_path FROM yahoo_objects WHERE digest = ?",
        (digest,),
    ).fetchone()
    if record is None:
        raise ValueError(f"object not found: {digest}")
    expected_bytes, _kind, root_path = record
    path = _object_path(str(root_path), digest)
    try:
        compressed = path.read_bytes()
    except OSError as exc:
        raise ValueError(f"object body is missing: {digest}") from exc
    try:
        body = gzip.decompress(compressed)
    except (OSError, EOFError) as exc:
        raise ValueError(f"object body is corrupt: {digest}") from exc
    actual = hashlib.sha256(body).hexdigest()
    if actual != digest:
        raise ValueError(f"object digest mismatch: {digest}")
    if len(body) != int(expected_bytes):
        raise ValueError(f"object length mismatch: {digest}")
    return path


def open_input(conn: sqlite3.Connection, library_id: str, input_id: str) -> dict[str, Any]:
    row = conn.execute(
        """SELECT id,library_id,through,schema,run_ids_json,calendar_version,
                  parser_version,mapping_version,created_at
           FROM yahoo_inputs WHERE library_id = ? AND id = ?""",
        (library_id, input_id),
    ).fetchone()
    if row is None:
        raise ValueError(f"input manifest not found: {library_id}/{input_id}")
    columns = [
        "id", "library_id", "through", "schema", "run_ids_json", "calendar_version",
        "parser_version", "mapping_version", "created_at",
    ]
    raw = dict(zip(columns, row))
    schema = int(raw["schema"])
    if schema != 1:
        raise ValueError(f"unsupported input schema: {schema}")
    through = int(raw["through"])
    if through < 0:
        raise ValueError("input watermark must be non-negative")
    run_ids = json.loads(str(raw["run_ids_json"]))
    if not isinstance(run_ids, list) or not all(isinstance(item, str) and item for item in run_ids):
        raise ValueError("input run_ids_json is invalid")
    objects = [
        {
            "captureId": str(item[0]),
            "runId": str(item[1]),
            "digest": str(item[2]),
            "seq": int(item[3]),
            "dataset": str(item[4]),
        }
        for item in conn.execute(
            """SELECT capture_id,run_id,digest,seq,dataset
               FROM yahoo_input_objects WHERE input_id = ?
               ORDER BY seq, capture_id""",
            (input_id,),
        ).fetchall()
    ]
    def read_refs(column: str) -> list[dict[str, Any]]:
        try:
            ref_row = conn.execute(f"SELECT {column} FROM yahoo_inputs WHERE id = ?", (input_id,)).fetchone()
        except sqlite3.OperationalError:
            return []
        if ref_row is None or ref_row[0] is None:
            return []
        parsed = json.loads(str(ref_row[0]))
        if not isinstance(parsed, list) or any(not isinstance(item, dict) for item in parsed):
            raise ValueError(f"input {column} is invalid")
        return parsed

    members = read_refs("members_json")
    quality = read_refs("quality_json")
    versions = read_refs("versions_json")
    standard = read_refs("standard_json")
    expected = input_id_for(str(raw["library_id"]), through, schema, objects, members, quality, versions, standard)
    if expected != input_id:
        raise ValueError(f"input manifest id mismatch: {input_id}")
    for obj in objects:
        if obj["seq"] <= 0:
            raise ValueError("input object sequence must be positive")
        verify_object(conn, obj["digest"])
    watermarks = []
    try:
        watermarks = [
            {"scopeKey": str(row[0]), "dataset": str(row[1]), "through": int(row[2])}
            for row in conn.execute(
                "SELECT scope_key,dataset,through FROM yahoo_input_watermarks WHERE input_id = ? ORDER BY scope_key,dataset",
                (input_id,),
            ).fetchall()
        ]
    except sqlite3.Error:
        watermarks = []
    return {
        "id": input_id,
        "libraryId": str(raw["library_id"]),
        "through": through,
        "schema": schema,
        "runIds": run_ids,
        "calendarVersion": str(raw["calendar_version"]),
        "parserVersion": str(raw["parser_version"]),
        "mappingVersion": str(raw["mapping_version"]),
        "createdAt": str(raw["created_at"]),
        "objects": objects,
        "members": members,
        "quality": quality,
        "versions": versions,
        "standard": standard,
        "watermarks": watermarks,
    }


def iter_rows(conn: sqlite3.Connection, input_id: str, after: int) -> Iterator[dict[str, Any]]:
    if int(after) < 0:
        raise ValueError("after must be non-negative")
    rows = conn.execute(
        """SELECT capture_id,run_id,digest,seq,dataset
           FROM yahoo_input_objects
           WHERE input_id = ? AND seq > ?
           ORDER BY seq, capture_id""",
        (input_id, int(after)),
    ).fetchall()
    for capture_id, run_id, digest, seq, dataset in rows:
        verify_object(conn, str(digest))
        yield {
            "captureId": str(capture_id),
            "runId": str(run_id),
            "digest": str(digest),
            "seq": int(seq),
            "dataset": str(dataset),
        }
