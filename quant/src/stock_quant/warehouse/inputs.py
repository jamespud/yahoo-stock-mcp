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
) -> str:
    payload = {
        "libraryId": library_id,
        "through": through,
        "schema": schema,
        "objects": sorted(objects, key=lambda item: (int(item["seq"]), str(item["captureId"]))),
        "members": sorted(members or [], key=lambda item: (str(item.get("market", "")), str(item.get("id", "")))),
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
    members: list[dict[str, Any]] = []
    try:
        member_row = conn.execute("SELECT members_json FROM yahoo_inputs WHERE id = ?", (input_id,)).fetchone()
        if member_row is not None and member_row[0] is not None:
            parsed_members = json.loads(str(member_row[0]))
            if isinstance(parsed_members, list) and all(isinstance(item, dict) for item in parsed_members):
                members = parsed_members
            else:
                raise ValueError("input members_json is invalid")
    except sqlite3.OperationalError:
        members = []
    expected = input_id_for(str(raw["library_id"]), through, schema, objects, members)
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
