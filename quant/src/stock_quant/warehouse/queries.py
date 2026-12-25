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
    for key in ("fromMs", "toMs", "asOfMs", "expectedCount"):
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


def _option_summary(request: dict, groups: int, total: int, absent: int) -> tuple[int | None, int, list[str]]:
    # A request-wide count cannot be allocated among multiple expiries.
    # Previously visible contracts establish omissions, not a denominator.
    expected = request.get("expectedCount")
    denominator = expected if groups == 1 and expected and expected >= total + absent else None
    missing = max(absent, (expected or 0) - total)
    gaps = ["missing-option-contracts"] if missing else []
    if groups and denominator is None:
        gaps.append("unknown-option-denominator")
    return denominator, missing, gaps


def _option_page(con, relation, columns, expiry, where, params, base_sql, base_params, request, limit, cursor):
    group = ", ".join(name for name in ("market", "symbol", expiry) if name in columns)
    # Legacy rows have only the observation clock. New partitions also
    # distinguish different captures (even across runs with tied clocks).
    rank = ", ".join(f'"{name}" DESC NULLS LAST' for name in
                     ("observedAt", "availableAt", "runId", "captureId") if name in columns) or "symbol"
    order = '"rowKey"' if "rowKey" in columns else "contract"
    volume = "COALESCE(volume, 0)" if "volume" in columns else "0"
    quoted = ("bid IS NOT NULL AND ask IS NOT NULL" if {"bid", "ask"} <= columns else
              "quoteCoverage IS TRUE" if "quoteCoverage" in columns else "FALSE")
    # Filter visibility before identifying a round. Keep the full set of
    # visible identities only for gap accounting, never for filling quotes.
    con.execute(f"""
        CREATE TEMP TABLE option_page_source AS
        WITH visible AS (
            SELECT *, DENSE_RANK() OVER (PARTITION BY {group} ORDER BY {rank}) AS __round,
                   COUNT(DISTINCT contract) OVER (PARTITION BY {group}) AS __seen
            FROM {relation} WHERE {where}
        )
        SELECT * EXCLUDE (__round) FROM visible WHERE __round=1
        QUALIFY ROW_NUMBER() OVER (PARTITION BY {group}, contract ORDER BY {order})=1
    """, params)
    groups, total, seen = con.execute(f"""
        SELECT COUNT(*), COALESCE(SUM(n),0), COALESCE(SUM(known),0) FROM (
            SELECT COUNT(contract) n, MAX(__seen) known FROM option_page_source GROUP BY {group}
        )
    """).fetchone()
    denominator, missing, gaps = _option_summary(request, groups, total, seen - total)
    base = con.execute(
        f"SELECT COUNT(DISTINCT ROW({group}, contract)) FROM {relation} WHERE {base_sql} AND contract IS NOT NULL",
        base_params,
    ).fetchone()[0]
    rows = con.execute(f"""
        SELECT * EXCLUDE (__seen),
               SUM({volume}) OVER (PARTITION BY {group}) AS expiryVolume,
               SUM(CASE WHEN {quoted} THEN 1 ELSE 0 END) OVER (PARTITION BY {group}) / ? AS expiryQuoteCoverage
        FROM option_page_source WHERE contract IS NOT NULL ORDER BY {group}, contract LIMIT ? OFFSET ?
    """, [denominator, limit, cursor]).fetchall()
    return rows, total, total + base - seen, missing, gaps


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
        gaps: list[str] = []
        missing = 0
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
            rows, total, base_total, missing, gaps = _option_page(
                con, relation, columns, expiry_column, where_sql, params, base_sql, base_params, request, limit, cursor,
            )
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
    if kind == "daily" and total == 0:
        gaps.append("open_session")
    excluded = max(0, base_total - total)
    if excluded:
        gaps.append("strict-as-of-excluded")
    missing = max(missing, (request.get("expectedCount") or 0) - total)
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
    gaps: list[str] = []
    missing = 0
    if kind == "options":
        groups: dict[tuple, list[dict]] = {}
        for row, market in matches:
            group = (row.get("market", market), row["symbol"], row.get("expiration", row.get("expiry")))
            groups.setdefault(group, []).append(row)

        def round_key(row):
            return (row.get("observedAt") or 0, row.get("availableAt") or 0,
                    row.get("runId") or "", row.get("captureId") or "")

        decoded = []
        absent = 0
        for key in sorted(groups):
            history = groups[key]
            latest = max(map(round_key, history))
            contracts = {r["contract"]: r for r in history if r["contract"] and round_key(r) == latest}
            absent += len({r["contract"] for r in history if r["contract"]}) - len(contracts)
            volume = sum(r.get("volume") or 0 for r in contracts.values())
            covered = sum(r.get("quoteCoverage") is True or (r.get("bid") is not None and r.get("ask") is not None)
                          for r in contracts.values())
            for contract in sorted(contracts):
                decoded.append({**contracts[contract], "expiryVolume": volume, "expiryQuoteCoverage": covered})
        denominator, missing, gaps = _option_summary(request, len(groups), len(decoded), absent)
        for row in decoded:
            row["expiryQuoteCoverage"] = row["expiryQuoteCoverage"] / denominator if denominator else None
    page = decoded[cursor: cursor + limit]
    next_cursor = _encode_cursor(generation_id, cursor + len(page), _cursor_binding(kind, request)) if cursor + len(page) < len(decoded) else None
    if kind == "daily" and not page:
        gaps.append("open_session")
    missing = max(missing, (request.get("expectedCount") or 0) - len(decoded))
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
        latest_row = conn.execute("SELECT id FROM yahoo_generations ORDER BY rowid DESC LIMIT 1").fetchone()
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
        # A capture index is local to its run. Only the input IDs actually
        # incorporated by this generation and its parents prove publication.
        # Read the head, coverage and active leases in one SQLite snapshot.
        migrated = conn.execute(
            "SELECT 1 FROM sqlite_master WHERE type='view' AND name='yahoo_active_generation_jobs'"
        ).fetchone()
        jobs = ("yahoo_active_generation_jobs" if migrated else
                "(SELECT input_id FROM yahoo_generation_jobs WHERE state IN ('staged','staging','running'))")
        latest = conn.execute(f"""
            WITH RECURSIVE head AS (
                SELECT id,through,input_id,parent_id FROM yahoo_generations ORDER BY rowid DESC LIMIT 1
            ), lineage(id,input_id,parent_id) AS (
                SELECT id,input_id,parent_id FROM head
                UNION
                SELECT g.id,g.input_id,g.parent_id FROM yahoo_generations g JOIN lineage ON g.id=lineage.parent_id
            )
            SELECT head.id,head.through,
                (SELECT COUNT(*) FROM {jobs} j JOIN yahoo_inputs i ON i.id=j.input_id WHERE i.library_id=?),
                (SELECT COUNT(*) FROM yahoo_inputs WHERE library_id=? AND id NOT IN (SELECT input_id FROM lineage))
            FROM head
        """, (library_id, library_id)).fetchone()
        if latest is not None:
            latest_id, latest_through, pending_jobs, pending_inputs = latest
            latest_ready = library_id is not None and not pending_jobs and not pending_inputs
            result["pendingJobs"] = pending_jobs
            result["pendingInputs"] = pending_inputs
            result["latestGenerationId"] = latest_id
            result["latestThrough"] = latest_through
            result["latestState"] = "ready" if latest_ready else "not_ready"
            result["requestedIsLatest"] = latest_id == generation_id
    except sqlite3.OperationalError as exc:
        # Minimal legacy SQLite projections have no publication metadata.
        if not str(exc).startswith(("no such table:", "no such column:")):
            raise
        result["pendingJobs"] = 0
        result["latestState"] = "not_ready"
    if normalized.get("requireLatest") and (not result.get("requestedIsLatest") or result.get("latestState") != "ready"):
        result["rows"] = []
        result["nextCursor"] = None
        result["state"] = "not_ready"
        result["gaps"] = list(dict.fromkeys([*result.get("gaps", []), "not_ready"]))
    return result
