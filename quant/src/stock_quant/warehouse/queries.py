from __future__ import annotations

import base64
import hashlib
import json
import sqlite3
from pathlib import Path
from typing import Any

QUERY_DATASETS = {
    "members": "members",
    "daily": "daily",
    "intraday": "intraday",
    "financials": "financials",
    "options": "options",
    "news": "news",
}
ALLOWED_KEYS = {
    "query", "kind", "dataset", "market", "fromMs", "toMs", "asOfMs", "symbols",
    "cursor", "limit", "expectedCount",
}


def _sqlite_row_matches(kind: str, row: dict[str, Any], request: dict[str, Any], partition_market: str = "") -> bool:
    symbols = request.get("symbols")
    if symbols and str(row.get("symbol", "")).upper() not in {str(s).upper() for s in symbols}:
        return False
    market = request.get("market")
    if market and str(row.get("market", partition_market)).upper() != str(market).upper():
        return False
    stamp = row.get("timestampMs")
    if stamp is not None:
        if request.get("fromMs") is not None and int(stamp) < int(request["fromMs"]):
            return False
        if request.get("toMs") is not None and int(stamp) >= int(request["toMs"]):
            return False
    available_at = row.get("availableAt")
    if request.get("asOfMs") is not None:
        if available_at is None or int(available_at) > int(request["asOfMs"]):
            return False
    if kind == "daily" and row.get("closed") is not True:
        return False
    if kind == "financials" and (row.get("verified") is not True or row.get("conflicted") is True):
        return False
    if kind == "members":
        valid_until = row.get("validUntil")
        if request.get("asOfMs") is not None and valid_until is not None and int(valid_until) <= int(request["asOfMs"]):
            return False
    return True


def _encode_cursor(generation_id: str, offset: int) -> str:
    payload = json.dumps({"v": 1, "generationId": generation_id, "offset": offset}, separators=(",", ":")).encode("utf-8")
    return base64.urlsafe_b64encode(payload).decode("ascii").rstrip("=")


def _decode_cursor(generation_id: str, raw: str) -> int:
    try:
        padded = raw + "=" * (-len(raw) % 4)
        value = json.loads(base64.urlsafe_b64decode(padded.encode("ascii")))
    except Exception as exc:
        raise ValueError("invalid warehouse cursor") from exc
    if value.get("v") != 1 or value.get("generationId") != generation_id or not isinstance(value.get("offset"), int) or value["offset"] < 0:
        raise ValueError("invalid warehouse cursor for generation")
    return int(value["offset"])


def _parse_request(request: Any) -> tuple[str, int, int | str, dict[str, Any]]:
    if not isinstance(request, dict):
        raise ValueError("request must be an object")
    unknown = set(request) - ALLOWED_KEYS
    if unknown:
        raise ValueError(f"unsupported request fields: {sorted(unknown)}")
    kind = request.get("query") or request.get("kind") or request.get("dataset")
    if kind not in QUERY_DATASETS:
        raise ValueError("query must be one of members, daily, intraday, financials, options, news")
    limit = request.get("limit", 500)
    cursor = request.get("cursor")
    if cursor is None:
        cursor = 0
    if isinstance(limit, bool) or not isinstance(limit, int) or limit < 1 or limit > 500:
        raise ValueError("limit must be between 1 and 500")
    if isinstance(cursor, bool) or not isinstance(cursor, (int, str)):
        raise ValueError("cursor must be a non-negative integer or opaque cursor")
    if isinstance(cursor, int) and cursor < 0:
        raise ValueError("cursor must be a non-negative integer")
    for key in ("fromMs", "toMs", "asOfMs"):
        value = request.get(key)
        if value is not None and (isinstance(value, bool) or not isinstance(value, int) or value < 0):
            raise ValueError(f"{key} must be a non-negative integer")
    symbols = request.get("symbols")
    if symbols is not None:
        if not isinstance(symbols, list) or not symbols or any(not isinstance(s, str) or not s.strip() for s in symbols):
            raise ValueError("symbols must be a non-empty list of strings")
    return str(kind), limit, cursor, dict(request)


def _safe_join(root: Path, relative: str) -> Path:
    candidate = (root / relative).resolve()
    if root.resolve() not in candidate.parents:
        raise ValueError("partition path escapes generation root")
    return candidate


def _load_manifest(conn: sqlite3.Connection, generation_id: str, through: int) -> tuple[dict[str, Any], Path, list[Path]]:
    row = conn.execute(
        """SELECT root_path,manifest_path,manifest_json,manifest_digest
           FROM yahoo_warehouse_manifests WHERE generation_id = ?""",
        (generation_id,),
    ).fetchone()
    if row is None:
        return {}, Path(), []
    root = Path(str(row[0])).resolve()
    manifest_path = Path(str(row[1])).resolve()
    if root not in manifest_path.parents and manifest_path != root / "manifest.json":
        raise ValueError("manifest path escapes generation root")
    try:
        manifest = json.loads(str(row[2]))
    except (TypeError, ValueError) as exc:
        raise ValueError("stored warehouse manifest is invalid") from exc
    if manifest.get("id") != generation_id or int(manifest.get("through", -1)) != int(through):
        raise ValueError("warehouse manifest identity does not match generation")
    digest = str(manifest.get("digest") or "")
    if digest != str(row[3]) or len(digest) != 64:
        raise ValueError("warehouse manifest digest mismatch")
    try:
        on_disk = json.loads(manifest_path.read_text(encoding="utf-8"))
    except (OSError, ValueError) as exc:
        raise ValueError("warehouse manifest file is missing or invalid") from exc
    if on_disk.get("digest") != digest:
        raise ValueError("warehouse manifest file digest mismatch")
    return manifest, root, []


def _partition_files(manifest: dict[str, Any], root: Path, dataset: str) -> list[Path]:
    paths: list[Path] = []
    expected_lines: list[str] = []
    for partition in sorted(
        manifest.get("partitions", []),
        key=lambda item: (str(item.get("dataset")), str(item.get("market")), str(item.get("period"))),
    ):
        expected_lines.append(
            f"{partition.get('dataset')}/{partition.get('market')}/{partition.get('period')}:{partition.get('digest')}"
        )
        if partition.get("dataset") != dataset:
            continue
        if partition.get("format") != "parquet":
            raise ValueError("warehouse partition is not parquet")
        relative = str(partition.get("relativePath") or "")
        if not relative:
            raise ValueError("warehouse partition path is missing")
        path = _safe_join(root, relative)
        try:
            data = path.read_bytes()
        except OSError as exc:
            raise ValueError(f"warehouse partition is missing: {relative}") from exc
        if len(data) != int(partition.get("bytes", -1)):
            raise ValueError(f"warehouse partition size mismatch: {relative}")
        if hashlib.sha256(data).hexdigest() != str(partition.get("digest") or ""):
            raise ValueError(f"warehouse partition digest mismatch: {relative}")
        paths.append(path)
    calculated = hashlib.sha256("\n".join(expected_lines).encode("utf-8")).hexdigest()
    if calculated != manifest.get("digest"):
        raise ValueError("warehouse partition set digest mismatch")
    return paths


def _duckdb_query(
    generation_id: str,
    manifest: dict[str, Any],
    root: Path,
    kind: str,
    request: dict[str, Any],
    limit: int,
    cursor: int,
    through: int,
) -> dict[str, Any]:
    import duckdb

    dataset = QUERY_DATASETS[kind]
    files = _partition_files(manifest, root, dataset)
    con = duckdb.connect(":memory:")
    try:
        if files:
            path_list = ",".join("'" + str(path).replace("'", "''") + "'" for path in files)
            relation = f"read_parquet([{path_list}], union_by_name=true)"
            columns = {str(item[0]) for item in con.execute(f"SELECT * FROM {relation} LIMIT 0").description}
        else:
            columns = set()
            relation = ""
        if not relation:
            return {
                "generationId": generation_id,
                "through": through,
                "rows": [],
                "gaps": ["no published partitions"] if kind != "daily" else ["no published partitions", "open_session"],
                "excludedCount": 0,
                "missingCount": max(0, int(request.get("expectedCount") or 0)),
                "sourceVersions": ["yahoo-archive-v6"],
                "nextCursor": None,
            }
        where: list[str] = []
        params: list[Any] = []
        base_where: list[str] = []
        base_params: list[Any] = []
        market = request.get("market")
        if market and "market" in columns:
            clause = "upper(market) = ?"
            base_where.append(clause)
            base_params.append(str(market).upper())
        symbols = request.get("symbols")
        if symbols and "symbol" in columns:
            clause = "upper(symbol) IN (" + ",".join("?" for _ in symbols) + ")"
            base_where.append(clause)
            base_params.extend(str(symbol).upper() for symbol in symbols)
        if request.get("fromMs") is not None and "timestampMs" in columns:
            clause = "timestampMs >= ?"
            base_where.append(clause)
            base_params.append(int(request["fromMs"]))
        if request.get("toMs") is not None and "timestampMs" in columns:
            clause = "timestampMs < ?"
            base_where.append(clause)
            base_params.append(int(request["toMs"]))
        where.extend(base_where)
        params.extend(base_params)
        as_of = request.get("asOfMs")
        if as_of is not None:
            if "availableAt" in columns:
                where.append("availableAt IS NOT NULL AND availableAt <= ?")
                params.append(int(as_of))
            elif kind != "news":
                where.append("FALSE")
        if kind == "daily":
            if "closed" in columns:
                where.append("closed IS TRUE")
            if "close" in columns:
                where.append("close > 0")
        if kind == "financials":
            if "verified" in columns:
                where.append("verified IS TRUE")
            if "conflicted" in columns:
                where.append("(conflicted IS NULL OR conflicted IS FALSE)")
        if kind == "members" and as_of is not None and "validUntil" in columns:
            where.append("(validUntil IS NULL OR validUntil > ?)")
            params.append(int(as_of))
        base_sql = " AND ".join(base_where) if base_where else "TRUE"
        where_sql = " AND ".join(where) if where else "TRUE"
        total = int(con.execute(f"SELECT COUNT(*) FROM {relation} WHERE {where_sql}", params).fetchone()[0])
        base_total = int(con.execute(f"SELECT COUNT(*) FROM {relation} WHERE {base_sql}", base_params).fetchone()[0])
        order_column = "rowKey" if "rowKey" in columns else ("symbol" if "symbol" in columns else "1")
        rows = con.execute(
            f"SELECT * FROM {relation} WHERE {where_sql} ORDER BY {order_column} LIMIT ? OFFSET ?",
            [*params, limit, cursor],
        ).fetchall()
        decoded = [dict(zip([desc[0] for desc in con.description], row)) for row in rows]
    finally:
        con.close()
    gaps: list[str] = []
    if kind == "daily" and total == 0:
        gaps.append("open_session")
    excluded = max(0, base_total - total)
    if excluded:
        gaps.append("strict-as-of-excluded")
    missing = max(0, int(request.get("expectedCount", total)) - total) if request.get("expectedCount") is not None else 0
    next_cursor = _encode_cursor(generation_id, cursor + len(decoded)) if cursor + len(decoded) < total else None
    return {
        "generationId": generation_id,
        "through": through,
        "rows": decoded,
        "gaps": gaps,
        "excludedCount": excluded,
        "missingCount": missing,
        "sourceVersions": ["yahoo-archive-v6"],
        "nextCursor": next_cursor,
    }


def _sqlite_fallback(conn: sqlite3.Connection, generation_id: str, kind: str, request: dict[str, Any], limit: int, cursor: int, through: int) -> dict[str, Any]:
    rows = conn.execute(
        "SELECT row_json,market FROM yahoo_partition_rows WHERE generation_id = ? AND dataset = ? ORDER BY row_key",
        (generation_id, QUERY_DATASETS[kind]),
    ).fetchall()
    decoded_all = [json.loads(row[0]) for row in rows]
    decoded = [
        row for row, partition_market in ((json.loads(item[0]), str(item[1])) for item in rows)
        if _sqlite_row_matches(kind, row, request, partition_market)
    ]
    page = decoded[cursor: cursor + limit]
    next_cursor = _encode_cursor(generation_id, cursor + len(page)) if cursor + len(page) < len(decoded) else None
    gaps: list[str] = []
    if kind == "daily" and not page:
        gaps.append("open_session")
    missing = 0
    if request.get("expectedCount") is not None:
        missing = max(0, int(request["expectedCount"]) - len(decoded))
    return {
        "generationId": generation_id,
        "through": through,
        "rows": page,
        "gaps": gaps,
        "excludedCount": max(0, len(decoded_all) - len(decoded)),
        "missingCount": missing,
        "sourceVersions": ["yahoo-archive-v6"],
        "nextCursor": next_cursor,
    }


def query(conn: sqlite3.Connection, generation_id: str, request: dict[str, Any]) -> dict[str, Any]:
    kind, limit, raw_cursor, normalized = _parse_request(request)
    gen = conn.execute("SELECT id, input_id, through FROM yahoo_generations WHERE id = ?", (generation_id,)).fetchone()
    if gen is None:
        raise ValueError(f"generation not found: {generation_id}")
    cursor = raw_cursor if isinstance(raw_cursor, int) else _decode_cursor(generation_id, raw_cursor)
    input_id = str(gen[1])
    through = int(gen[2])
    try:
        manifest, root, _ = _load_manifest(conn, generation_id, through)
    except sqlite3.OperationalError as exc:
        if "no such table: yahoo_warehouse_manifests" not in str(exc):
            raise
        manifest, root = {}, Path()
    if manifest:
        if manifest.get("inputId") != input_id:
            raise ValueError("warehouse manifest input does not match generation")
        library_row = conn.execute("SELECT library_id FROM yahoo_inputs WHERE id = ?", (input_id,)).fetchone()
        if library_row is None or manifest.get("libraryId") != str(library_row[0]):
            raise ValueError("warehouse manifest library does not match frozen input")
    result = (
        _duckdb_query(generation_id, manifest, root, kind, normalized, limit, cursor, through)
        if manifest
        else _sqlite_fallback(conn, generation_id, kind, normalized, limit, cursor, through)
    )
    result.update({"inputId": input_id, "sources": ["yahoo"]})
    try:
        library = conn.execute("SELECT library_id, through FROM yahoo_inputs WHERE id = ?", (input_id,)).fetchone()
        if library is not None:
            result["libraryId"] = str(library[0])
            result["inputThrough"] = int(library[1])
        pending = conn.execute("SELECT COUNT(*) FROM yahoo_generation_jobs WHERE state != 'committed'").fetchone()
        result["pendingJobs"] = int(pending[0]) if pending else 0
    except sqlite3.Error:
        result.setdefault("pendingJobs", 0)
    return result
