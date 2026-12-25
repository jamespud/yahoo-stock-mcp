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
    "cursor", "limit", "expectedCount", "requireLatest",
}
_DAILY_VALUES = ("open", "high", "low", "close", "volume", "adjustedClose", "currency", "adjustment")
_DAILY_CONFLICT = "Conflicting Yahoo revisions at the same observation time"


def check_daily_observation(seen: dict, row: dict, partition_market: str = "") -> None:
    """Allow repeated evidence, but never break a value tie by capture ID or availability."""
    key = (row.get("market", partition_market), row["symbol"], row["date"], row.get("observedAt", row.get("availableAt")))
    values = tuple(row.get(field) for field in _DAILY_VALUES)
    if seen.setdefault(key, values) != values:
        raise ValueError(_DAILY_CONFLICT)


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
        observed_at = row.get("observedAt", available_at)
        if observed_at is None or int(observed_at) > int(request["asOfMs"]):
            return False
    if kind == "daily" and (row.get("closed") is not True or row.get("interval", "1d") != "1d"
                            or row.get("verified") is False or row.get("evidence", "observed") != "observed"
                            or (row.get("close") or 0) <= 0):
        return False
    if kind == "financials" and (row.get("verified") is not True or row.get("conflicted") is True):
        return False
    if kind == "members":
        valid_until = row.get("validUntil")
        if request.get("asOfMs") is not None and valid_until is not None and int(valid_until) <= int(request["asOfMs"]):
            return False
    return True


def _cursor_binding(kind: str, request: dict[str, Any]) -> str:
    binding = {
        "kind": kind,
        "market": request.get("market"),
        "symbols": sorted(str(item).upper() for item in request.get("symbols") or []),
        "fromMs": request.get("fromMs"),
        "toMs": request.get("toMs"),
        "asOfMs": request.get("asOfMs"),
    }
    return hashlib.sha256(json.dumps(binding, sort_keys=True, separators=(",", ":")).encode("utf-8")).hexdigest()[:24]


def _encode_cursor(generation_id: str, offset: int, binding: str | None = None) -> str:
    payload: dict[str, Any] = {"v": 1, "generationId": generation_id, "offset": offset}
    if binding is not None:
        payload["binding"] = binding
    encoded = json.dumps(payload, separators=(",", ":")).encode("utf-8")
    return base64.urlsafe_b64encode(encoded).decode("ascii").rstrip("=")


def _decode_cursor(generation_id: str, raw: str, binding: str | None = None) -> int:
    try:
        padded = raw + "=" * (-len(raw) % 4)
        value = json.loads(base64.urlsafe_b64decode(padded.encode("ascii")))
    except Exception as exc:
        raise ValueError("invalid warehouse cursor") from exc
    if value.get("v") != 1 or value.get("generationId") != generation_id or not isinstance(value.get("offset"), int) or value["offset"] < 0:
        raise ValueError("invalid warehouse cursor for generation")
    if binding is not None and value.get("binding") != binding:
        raise ValueError("invalid warehouse cursor for query filters")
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
            if "observedAt" in columns:
                where.append("observedAt <= ?")
                params.append(int(as_of))
        if kind in {"daily", "financials"}:
            where.append("availableAt IS NOT NULL" if "availableAt" in columns else "FALSE")
            if "observedAt" in columns:
                where.append("observedAt IS NOT NULL")
        if kind == "daily":
            where.append("closed IS TRUE AND close > 0" if {"closed", "close"} <= columns else "FALSE")
            if "verified" in columns:
                where.append("verified IS NOT FALSE")
            if "conflicted" in columns:
                where.append("conflicted IS NOT TRUE")
            if "evidence" in columns:
                where.append("evidence = 'observed'")
            if "interval" in columns:
                where.append("\"interval\" = '1d'")
            if "close_ms" in columns:
                where.append("close_ms <= observedAt AND close_ms <= availableAt"
                             if {"observedAt", "availableAt"} <= columns else "FALSE")
        if kind == "financials":
            where.append("verified IS TRUE" if "verified" in columns else "FALSE")
            if "conflicted" in columns:
                where.append("(conflicted IS NULL OR conflicted IS FALSE)")
        if kind == "members" and as_of is not None and "validUntil" in columns:
            where.append("(validUntil IS NULL OR validUntil > ?)")
            params.append(int(as_of))
        base_sql = " AND ".join(base_where) if base_where else "TRUE"
        where_sql = " AND ".join(where) if where else "TRUE"
        expiry_column = "expiration" if "expiration" in columns else ("expiry" if "expiry" in columns else None)
        if kind in {"daily", "financials"}:
            # Rank only after the as-of and quality filters. A later revision
            # must never displace the last known good value at an earlier time.
            keys = (["market", "symbol", "date"] if kind == "daily" else
                    ["market", "symbol", "source", "sourcePath", "field", "periodEnd",
                     "periodType", "unit", "currency", "valueBasis"])
            if kind == "financials" and "identity" in columns:
                keys = ["market", "symbol", "source", "identity"]
            business_key = ", ".join(f'"{k}"' for k in keys if k in columns)
            rank = ", ".join(f'"{k}" DESC' for k in
                             ("observedAt", "availableAt", "revision", "captureId", "rowKey") if k in columns)
            eligible = (f"(SELECT * FROM {relation} WHERE {where_sql} "
                        f"QUALIFY ROW_NUMBER() OVER (PARTITION BY {business_key} ORDER BY {rank}) = 1)")
            base_total = int(con.execute(f"SELECT COUNT(*) FROM {relation} WHERE {base_sql}", base_params).fetchone()[0])
            if kind == "daily" and "close" in columns and "availableAt" in columns:
                # Count sessions and check every visible observation before the
                # window function can hide a conflict (including on later pages).
                clock = "observedAt" if "observedAt" in columns else "availableAt"
                values = ", ".join(f'"{k}"' for k in _DAILY_VALUES if k in columns)
                total, conflict = con.execute(
                    f"""SELECT COUNT(DISTINCT ROW({business_key})), BOOL_OR(variants > 1)
                        FROM (SELECT {business_key}, COUNT(DISTINCT ROW({values})) AS variants
                              FROM {relation} WHERE {where_sql}
                              GROUP BY {business_key}, "{clock}")""", params,
                ).fetchone()
                if conflict:
                    raise ValueError(_DAILY_CONFLICT)
            else:
                total = int(con.execute(f"SELECT COUNT(*) FROM {eligible}", params).fetchone()[0])
            rows = con.execute(
                f"SELECT * FROM {eligible} ORDER BY {business_key} LIMIT ? OFFSET ?",
                [*params, limit, cursor],
            ).fetchall()
        elif kind == "options" and expiry_column and {"symbol", "contract"}.issubset(columns):
            order_columns = [name for name in ("observedAt", "availableAt", "rowKey") if name in columns]
            order_sql = ", ".join(f"{name} DESC" for name in order_columns) or "symbol DESC"
            projected = ", ".join(f'"{name}"' for name in sorted(columns))
            def eligible_relation(filter_sql: str) -> str:
                deduped = (
                    f"(SELECT {projected} FROM (SELECT *, ROW_NUMBER() OVER "
                    f"(PARTITION BY symbol, contract, {expiry_column} ORDER BY {order_sql}) AS __rn "
                    f"FROM {relation} WHERE {filter_sql}) WHERE __rn = 1)"
                )
                aggregates: list[str] = []
                if "volume" in columns:
                    aggregates.append(
                        f"SUM(COALESCE(volume,0)) OVER (PARTITION BY symbol, {expiry_column}) AS expiryVolume"
                    )
                if {"bid", "ask"}.issubset(columns):
                    aggregates.append(
                        "AVG(CASE WHEN bid IS NOT NULL AND ask IS NOT NULL THEN 1.0 ELSE 0.0 END) "
                        f"OVER (PARTITION BY symbol, {expiry_column}) AS expiryQuoteCoverage"
                    )
                return f"(SELECT *, {', '.join(aggregates)} FROM {deduped})" if aggregates else deduped
            eligible = eligible_relation(where_sql)
            baseline = eligible_relation(base_sql)
            total = int(con.execute(f"SELECT COUNT(*) FROM {eligible}", params).fetchone()[0])
            base_total = int(con.execute(f"SELECT COUNT(*) FROM {baseline}", base_params).fetchone()[0])
            # Each cursor page runs in a fresh worker. Order by the complete
            # contract key so parallel window scans cannot reshuffle ties.
            rows = con.execute(
                f"SELECT * FROM {eligible} ORDER BY symbol, {expiry_column}, contract LIMIT ? OFFSET ?",
                [*params, limit, cursor],
            ).fetchall()
        else:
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
    next_cursor = _encode_cursor(generation_id, cursor + len(decoded), _cursor_binding(kind, request)) if cursor + len(decoded) < total else None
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
    raw_rows = conn.execute(
        "SELECT row_json,market FROM yahoo_partition_rows WHERE generation_id = ? AND dataset = ? ORDER BY row_key",
        (generation_id, QUERY_DATASETS[kind]),
    ).fetchall()
    matches = []
    for raw, market in raw_rows:
        row = json.loads(raw)
        if _sqlite_row_matches(kind, row, request, market):
            matches.append((row, market))
    decoded = [row for row, _ in matches]
    if kind in {"daily", "financials"}:
        if kind == "financials":
            from .partitions import _mark_conflicts
            _mark_conflicts(decoded)
        versions = {}
        observations = {}
        for row, partition_market in matches:
            if row.get("conflicted"):
                continue
            if kind == "daily":
                check_daily_observation(observations, row, partition_market)
                key = (row.get("market", partition_market), row["symbol"], row["date"])
            else:
                key = (row.get("market", ""), row["symbol"])
                key += tuple(str(row.get(k) or "") for k in (
                    "source", "identity", "sourcePath", "field", "periodEnd", "periodType", "unit", "currency", "valueBasis",
                ))
            rank = (row.get("observedAt") or row.get("availableAt") or 0, row.get("availableAt") or 0)
            if key not in versions or rank > versions[key][0]:
                versions[key] = (rank, row)
        decoded = [versions[key][1] for key in sorted(versions)]
    if kind == "options":
        latest: dict[tuple[str, str, str], dict[str, Any]] = {}
        for row in decoded:
            key = (
                str(row.get("symbol", "")),
                str(row.get("contract", "")),
                str(row.get("expiration", row.get("expiry", ""))),
            )
            prior = latest.get(key)
            rank = (int(row.get("observedAt") or 0), int(row.get("availableAt") or 0), str(row.get("rowKey", "")))
            prior_rank = (int(prior.get("observedAt") or 0), int(prior.get("availableAt") or 0), str(prior.get("rowKey", ""))) if prior else (-1, -1, "")
            if prior is None or rank > prior_rank:
                latest[key] = row
        grouped: dict[tuple[str, str], list[dict[str, Any]]] = {}
        for row in latest.values():
            expiry = str(row.get("expiration", row.get("expiry", "")))
            grouped.setdefault((str(row.get("symbol", "")), expiry), []).append(row)
        for rows in grouped.values():
            total_volume = sum(int(row.get("volume") or 0) for row in rows)
            covered = sum(
                1 for row in rows
                if row.get("quoteCoverage") is True or (row.get("bid") is not None and row.get("ask") is not None)
            )
            coverage = covered / len(rows) if rows else None
            for row in rows:
                row["expiryVolume"] = total_volume
                row["expiryQuoteCoverage"] = coverage
        decoded = sorted(latest.values(), key=lambda row: str(row.get("rowKey", "")))
    page = decoded[cursor: cursor + limit]
    next_cursor = _encode_cursor(generation_id, cursor + len(page), _cursor_binding(kind, request)) if cursor + len(page) < len(decoded) else None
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
        "excludedCount": max(0, len(raw_rows) - len(decoded)),
        "missingCount": missing,
        "sourceVersions": ["yahoo-archive-v6"],
        "nextCursor": next_cursor,
    }


def query(conn: sqlite3.Connection, generation_id: str, request: dict[str, Any]) -> dict[str, Any]:
    kind, limit, raw_cursor, normalized = _parse_request(request)
    if generation_id == "latest":
        latest_row = conn.execute("SELECT id FROM yahoo_generations ORDER BY created_at DESC, id DESC LIMIT 1").fetchone()
        if latest_row is None:
            raise ValueError("generation not found: latest")
        generation_id = str(latest_row[0])
    gen = conn.execute("SELECT id, input_id, through FROM yahoo_generations WHERE id = ?", (generation_id,)).fetchone()
    if gen is None:
        raise ValueError(f"generation not found: {generation_id}")
    binding = _cursor_binding(kind, normalized)
    cursor = raw_cursor if isinstance(raw_cursor, int) else _decode_cursor(generation_id, raw_cursor, binding)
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
        library_id = str(library[0]) if library is not None else None
        if library is not None:
            result["libraryId"] = library_id
            result["inputThrough"] = int(library[1])
        pending = conn.execute("SELECT COUNT(*) FROM yahoo_generation_jobs WHERE state IN ('staged','staging','running')").fetchone()
        pending_jobs = int(pending[0]) if pending else 0
        result["pendingJobs"] = pending_jobs
        latest = conn.execute("SELECT id,through FROM yahoo_generations ORDER BY created_at DESC, id DESC LIMIT 1").fetchone()
        if latest is not None:
            latest_id, latest_through = str(latest[0]), int(latest[1])
            max_input = conn.execute("SELECT COALESCE(MAX(through),0) FROM yahoo_inputs WHERE library_id = ?", (library_id,)).fetchone() if library_id else None
            latest_ready = pending_jobs == 0 and (max_input is None or latest_through >= int(max_input[0]))
            result["latestGenerationId"] = latest_id
            result["latestThrough"] = latest_through
            result["latestState"] = "ready" if latest_ready else "not_ready"
            result["requestedIsLatest"] = latest_id == generation_id
            if normalized.get("requireLatest") and (latest_id != generation_id or not latest_ready):
                result["rows"] = []
                result["nextCursor"] = None
                result["state"] = "not_ready"
                result["gaps"] = list(dict.fromkeys([*result.get("gaps", []), "not_ready"]))
    except sqlite3.Error:
        result.setdefault("pendingJobs", 0)
    return result
