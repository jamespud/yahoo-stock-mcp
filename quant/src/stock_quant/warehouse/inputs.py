from __future__ import annotations

import gzip
import hashlib
import json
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
    return _manifest_id(library_id, through, schema, objects, members, quality, versions, standard)


# Original Node v1 writers used en-US localeCompare. For the printable ASCII
# identifiers in those archives, punctuation precedes digits, then letters,
# with case compared only after all primary weights (lowercase first).
_LEGACY_ORDER = """ _-,;:!?.'"()[]{}@*/\\&#%`^+<=>|~$0123456789abcdefghijklmnopqrstuvwxyz"""
_LEGACY_WEIGHTS = str.maketrans({ch: i for i, ch in enumerate(_LEGACY_ORDER)})


def _legacy_key(value: str) -> tuple[str, tuple[bool, ...]]:
    if not value.isascii() or not value.isprintable():
        raise ValueError("input manifest id mismatch: unsupported legacy collation")
    return value.lower().translate(_LEGACY_WEIGHTS), tuple(ch.isupper() for ch in value)


def _manifest_id(library_id, through, schema, objects, members, quality, versions, standard, *, legacy=False) -> str:
    # Canonical ordering is independent of locale, including when several
    # runs have the same per-run commit index and capture ID.
    text = _legacy_key if legacy else str
    payload = {
        "libraryId": library_id,
        "through": through,
        "schema": schema,
        "objects": sorted(objects, key=lambda item: (
            int(item["seq"]), text(item["captureId"]), "" if legacy else item["runId"],
        )),
        "members": sorted(members or [], key=lambda item: (
            text(item["market"]), text(item.get("id", "")), "" if legacy else item.get("versionId", ""),
        )),
        "quality": sorted(quality or [], key=lambda item: (
            text(item["runId"]), text(item["symbol"]), text(item["seriesKey"]),
        )),
        "versions": sorted(versions or [], key=lambda item: text(item["id"])),
        "standard": sorted(standard or [], key=lambda item: (
            text(item["runId"]), int(item["instrumentId"]),
        )),
    }
    return hashlib.sha256(_canonical(payload).encode("utf-8")).hexdigest()[:32]


def _object_path(root_path: str, digest: str) -> Path:
    root = Path(root_path).resolve()
    path = (root / "objects" / f"{digest}.gz").resolve()
    if root not in path.parents:
        raise ValueError("object path escapes its frozen root")
    return path


def read_verified_body(conn: sqlite3.Connection, digest: str) -> bytes:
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
    return body


def validate_input_header(conn: sqlite3.Connection, input_id: str, library_id: str, through: int) -> None:
    row = conn.execute("""SELECT library_id,through,schema,calendar_version,parser_version,mapping_version
                          FROM yahoo_inputs WHERE id=?""", (input_id,)).fetchone()
    if not row or row[0] != library_id or row[1] != through or row[2] != 1:
        raise ValueError("warehouse input library, watermark or schema mismatch")
    # The caller's library argument can itself come from the copied input.
    # Anchor it to the local singleton on every migrated archive.
    tables = {r[0] for r in conn.execute(
        "SELECT name FROM sqlite_master WHERE name IN ('yahoo_library','yahoo_generation_files')")}
    if tables:
        if "yahoo_library" not in tables or not conn.execute(
            "SELECT 1 FROM yahoo_library WHERE id=1 AND library_id=?", (library_id,)
        ).fetchone():
            raise ValueError("warehouse library identity mismatch")
    versions = tuple(row[3:])
    if versions != ("2026-12-24.v1",) * 3 and (tables or versions != ("1",) * 3):
        raise ValueError("unsupported Yahoo input calendar, parser or mapping version")


def open_input(conn: sqlite3.Connection, library_id: str, input_id: str) -> dict[str, Any]:
    manifest = read_input_manifest(conn, library_id, input_id)
    for obj in manifest["objects"]:
        read_verified_body(conn, obj["digest"])
    return manifest


def read_input_manifest(conn: sqlite3.Connection, library_id: str, input_id: str) -> dict[str, Any]:
    """Check frozen references without reopening raw bodies for Parquet queries."""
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
    validate_input_header(conn, input_id, library_id, through)
    run_ids = json.loads(str(raw["run_ids_json"]))
    if not isinstance(run_ids, list) or not all(isinstance(item, str) and item for item in run_ids):
        raise ValueError("input run_ids_json is invalid")
    objects = list(_object_refs(conn, input_id))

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
    args = (str(raw["library_id"]), through, schema, objects, members, quality, versions, standard)
    if input_id_for(*args) != input_id:
        # Legacy v1 used stable sort, so exact (seq, captureId) ties were
        # ordered by the run list passed to freezeInput. Only the comparator
        # changes here: every field and every reference is still hashed.
        run_order = {run_id: index for index, run_id in enumerate(run_ids)}
        original = sorted(objects, key=lambda obj: run_order.get(obj["runId"], len(run_ids)))
        if _manifest_id(library_id, through, schema, original, members, quality, versions, standard,
                        legacy=True) != input_id:
            raise ValueError(f"input manifest id mismatch: {input_id}")
    for obj in objects:
        if not 0 < obj["seq"] <= through or obj["runId"] not in run_ids:
            raise ValueError("input object outside frozen run or sequence boundary")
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
        "members": [m for m in members if not m.get("completeUniverse")],
        "universes": [m for m in members if m.get("completeUniverse")],
        "quality": quality,
        "versions": versions,
        "standard": standard,
        "watermarks": watermarks,
    }


def _object_refs(conn: sqlite3.Connection, input_id: str) -> Iterator[dict[str, Any]]:
    columns = {col[1] for col in conn.execute("PRAGMA table_info(yahoo_input_objects)")}
    metadata = "metadata_json" if "metadata_json" in columns else "NULL"
    rows = conn.execute(
        f"""SELECT capture_id,run_id,digest,seq,dataset,{metadata}
            FROM yahoo_input_objects WHERE input_id = ?
            ORDER BY seq, capture_id, run_id""",
        (input_id,),
    )
    for capture_id, run_id, digest, seq, dataset, snapshot in rows:
        obj = {"captureId": str(capture_id), "runId": str(run_id), "digest": str(digest),
               "seq": int(seq), "dataset": str(dataset)}
        if snapshot is not None:
            meta = json.loads(snapshot)
            if (not isinstance(meta, dict) or type(meta.get("httpStatus")) is not int
                    or not all(isinstance(meta.get(k), str) for k in
                               ("scopeKey", "variant", "fetchedAt", "queryJson", "path"))
                    or not all(k in meta and (meta[k] is None or isinstance(meta[k], str))
                               for k in ("taskStatus", "error"))):
                raise ValueError("invalid frozen capture metadata")
            obj["metadata"] = meta
        yield obj


def iter_rows(conn: sqlite3.Connection, input_id: str, after: int) -> Iterator[dict[str, Any]]:
    if int(after) < 0:
        raise ValueError("after must be non-negative")
    library = conn.execute("SELECT library_id FROM yahoo_inputs WHERE id=?", (input_id,)).fetchone()
    if library is None:
        raise ValueError(f"input manifest not found: {input_id}")
    manifest = open_input(conn, str(library[0]), input_id)
    for obj in manifest["objects"]:
        if obj["seq"] > int(after):
            yield obj
