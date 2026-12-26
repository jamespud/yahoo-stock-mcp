from __future__ import annotations

import base64
import hashlib
import json
import re
import sqlite3
from contextlib import ExitStack
from pathlib import Path
from typing import Any

from . import intraday
from .inputs import read_input_manifest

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
    "cursor", "limit", "expectedCount", "requireLatest", "view", "requireCorroboration",
    "excludeDisputedMinutes",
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
    if kind == "daily" and stamp is not None:
        observed = row.get("observedAt", available_at)
        if observed is None or stamp > observed:
            return False
    if kind == "daily" and (row.get("closed") is not True or row.get("interval", "1d") != "1d"
                            or row.get("verified") is False or row.get("evidence", "observed") != "observed"
                            or (row.get("close") or 0) <= 0):
        return False
    if kind == "financials" and (row.get("verified") is not True or row.get("conflicted") is True):
        return False
    if kind == "members" and request.get("asOfMs") is not None:
        if int(row.get("firstSeen", 0)) > request["asOfMs"]:
            return False
    return True


def _cursor_binding(kind: str, request: dict[str, Any]) -> str:
    binding = {
        "kind": kind,
        "library": request.get("_library"),
        "input": request.get("_input"),
        "expectedCount": request.get("expectedCount"),
        "market": request.get("market"),
        "symbols": sorted(str(item).upper() for item in request.get("symbols") or []),
        "fromMs": request.get("fromMs"),
        "toMs": request.get("toMs"),
        "asOfMs": request.get("asOfMs"),
    }
    if kind == "intraday":
        binding.update(semantics=3, view=request.get("view", "observations"),
                       requireCorroboration=request.get("requireCorroboration", False),
                       excludeDisputedMinutes=request.get("excludeDisputedMinutes", False),
                       requireLatest=request.get("requireLatest", False))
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
        raise ValueError("invalid warehouse cursor for query filters or expired query semantics")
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
    if "view" in request and (kind != "intraday" or request["view"] not in ("bars", "observations")):
        raise ValueError("intraday view must be observations or bars")
    for key in ("requireCorroboration", "excludeDisputedMinutes"):
        if key in request and (request.get("view") != "bars" or not isinstance(request[key], bool)):
            raise ValueError(f"{key} must be a boolean for the intraday bars view")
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
    if request.get("view") == "bars" and isinstance(cursor, int) and cursor:
        raise ValueError("unbound intraday bars cursor, restart pagination")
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
        """SELECT root_path,manifest_path,manifest_json,manifest_digest,input_id,schema
           FROM yahoo_warehouse_manifests WHERE generation_id = ?""",
        (generation_id,),
    ).fetchone()
    if row is None:
        raise ValueError("published warehouse manifest missing")
    root = Path(str(row[0])).resolve()
    manifest_path = Path(str(row[1])).resolve()
    if root not in manifest_path.parents and manifest_path != root / "manifest.json":
        raise ValueError("manifest path escapes generation root")
    try:
        manifest = json.loads(str(row[2]))
    except (TypeError, ValueError) as exc:
        raise ValueError("stored warehouse manifest is invalid") from exc
    if (manifest.get("id") != generation_id or manifest.get("through") != through
            or manifest.get("inputId") != row[4] or manifest.get("schema") != row[5] or row[5] != 1):
        raise ValueError("warehouse manifest identity does not match generation")
    frozen = read_input_manifest(conn, manifest.get("libraryId"), row[4])
    if frozen["through"] != through:
        raise ValueError("warehouse input watermark mismatch")
    digest = str(manifest.get("digest") or "")
    if digest != str(row[3]) or len(digest) != 64:
        raise ValueError("warehouse manifest digest mismatch")
    try:
        on_disk = json.loads(manifest_path.read_text(encoding="utf-8"))
    except (OSError, ValueError) as exc:
        raise ValueError("warehouse manifest file is missing or invalid") from exc
    if on_disk.get("digest") != digest or any(on_disk.get(k) != manifest.get(k) for k in
            ("id", "inputId", "libraryId", "through", "parentId", "schema", "partitions")):
        raise ValueError("warehouse manifest file digest mismatch")
    if conn.execute("SELECT 1 FROM sqlite_master WHERE name='yahoo_library'").fetchone():
        generation = conn.execute(
            "SELECT input_id,parent_id,through FROM yahoo_generations WHERE id=?", (generation_id,)
        ).fetchone()
        if (not generation or tuple(generation) != (row[4], manifest.get("parentId"), through)
                or manifest.get("rootPath") != str(root) or manifest_path != root / "manifest.json"
                or on_disk != manifest):
            raise ValueError("published warehouse manifest mismatch")
        fields = ("dataset", "market", "period", "rows", "bytes", "digest", "format",
                  "relativePath", "schema", "sourceDigest")
        files = conn.execute("""SELECT dataset,market,period,row_count,file_bytes,digest,format,
                                       relative_path,schema_json,source_digest
                                FROM yahoo_generation_files WHERE generation_id=?""", (generation_id,))
        indexed = {tuple(file) for file in files}
        parts = manifest["partitions"]
        if len(indexed) != len(parts) or indexed != {tuple(p.get(k) for k in fields) for p in parts}:
            raise ValueError("warehouse partition index mismatch")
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


def _batches(con, names):
    while batch := con.fetchmany(500):
        for row in batch:
            yield dict(zip(names, row))


def _bar_result(rows, generation_id, request, limit, cursor, through):
    result, total = intraday.bar_page(rows, request, limit, cursor)
    offset = cursor + len(result["rows"])
    result.update(
        generationId=generation_id, through=through, sourceVersions=["yahoo-archive-v6"],
        nextCursor=(_encode_cursor(generation_id, offset, _cursor_binding("intraday", request))
                    if offset < total else None),
    )
    return result


def _duckdb_query(
    generation_id: str,
    files: list[Path],
    kind: str,
    request: dict[str, Any],
    limit: int,
    cursor: int,
    through: int,
    readers: ExitStack | None = None,
) -> dict[str, Any]:
    import duckdb

    with ExitStack() as local:
        # Only the pinned reader owns a cursor beyond this function.
        con = (readers if readers is not None else local).enter_context(duckdb.connect(":memory:"))
        if files:
            path_list = ",".join("'" + str(path).replace("'", "''") + "'" for path in files)
            relation = f"read_parquet([{path_list}], union_by_name=true)"
            columns = {str(item[0]) for item in con.execute(f"SELECT * FROM {relation} LIMIT 0").description}
        else:
            columns = set()
            relation = ""
        bars = kind == "intraday" and request.get("view") == "bars"
        if not relation:
            if bars:
                return _bar_result([], generation_id, request, limit, cursor, through) | {
                    "gaps": ["no published partitions"],
                }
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
            base_params.append(int(request["fromMs"]))
            if bars:
                base_where.append("""(timestampMs >= ? OR ("interval" IN ('1m','5m') AND timestampMs >= ?))""")
                base_params.append(int(request["fromMs"]) - intraday.LOOKAHEAD)
            else:
                base_where.append("timestampMs >= ?")
        if request.get("toMs") is not None and "timestampMs" in columns:
            base_params.append(int(request["toMs"]))
            if bars:
                base_where.append("""(timestampMs < ? OR ("interval" = '1m' AND timestampMs < ?))""")
                base_params.append(int(request["toMs"]) + intraday.LOOKAHEAD)
            else:
                base_where.append("timestampMs < ?")
        if bars:
            # union_by_name fills absent fields with NULL, which is also a
            # legitimate value for incomplete observations. Check each file.
            import pyarrow.parquet as pq

            for path in files:
                with pq.ParquetFile(path) as part:
                    if not intraday.REQUIRED.issubset(part.schema_arrow.names):
                        raise ValueError(intraday.REBUILD)
            order = ", ".join(f'"{k}"' for k in intraday.KEY)
            scope = " AND ".join(base_where) or "TRUE"
            con.execute(f"SELECT * FROM {relation} WHERE {scope} ORDER BY {order}", base_params)
            rows = _batches(con, [desc[0] for desc in con.description])
            return _bar_result(rows, generation_id, request, limit, cursor, through)
        as_of = request.get("asOfMs")
        member_snapshot = kind == "members" and as_of is not None
        if kind == "members" and "completeUniverse" in columns:
            base_where.append("completeUniverse IS NOT TRUE")
        if not member_snapshot:
            where.extend(base_where)
            params.extend(base_params)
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
            if {"timestampMs", "observedAt"} <= columns:
                where.append("timestampMs <= observedAt")
            where.append("closed IS TRUE AND close > 0" if {"closed", "close"} <= columns else "FALSE")
            if {"low", "high", "open", "close"} <= columns:
                where.append('low <= "open" AND low <= "close" AND high >= "open" AND high >= "close"')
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
        if member_snapshot and "firstSeen" in columns:
            where.append("firstSeen <= ?")
            params.append(int(as_of))
        base_sql = " AND ".join(base_where) if base_where else "TRUE"
        where_sql = " AND ".join(where) if where else "TRUE"
        expiry_column = "expiration" if "expiration" in columns else ("expiry" if "expiry" in columns else None)
        gaps: list[str] = []
        missing = 0
        sql = None
        if member_snapshot:
            # Expiry ends the winning version. Filtering it before ranking
            # would bring an older, open-ended membership back to life.
            identity = "id" if "id" in columns else "symbol"
            key = f"market, {identity}" if "market" in columns else identity
            clock = "observedAt" if "observedAt" in columns else "availableAt"
            rank = f"{clock} DESC" + (", versionId DESC" if "versionId" in columns else "")
            # Compute the market boundary before symbol filtering, including
            # complete snapshots which have no positive listing rows.
            boundary = ""
            if "completeUniverse" in columns:
                boundary = """ AND COALESCE(ROW(observedAt, versionId) >=
                    MAX(ROW(observedAt, versionId)) FILTER (WHERE completeUniverse)
                    OVER (PARTITION BY market), TRUE)"""
            eligible = (f"(SELECT * FROM {relation} WHERE {where_sql} "
                        f"QUALIFY ROW_NUMBER() OVER (PARTITION BY {key} ORDER BY {rank}) = 1{boundary})")
            active = base_sql
            params.extend(base_params)
            if "validUntil" in columns:
                active += " AND (validUntil IS NULL OR validUntil > ?)"
                params.append(as_of)
            base_total = con.execute(f"SELECT COUNT(*) FROM {relation} WHERE {base_sql}", base_params).fetchone()[0]
            total = con.execute(f"SELECT COUNT(*) FROM {eligible} WHERE {active}", params).fetchone()[0]
            sql = f"SELECT * FROM {eligible} WHERE {active} ORDER BY {key}"
        elif kind in {"daily", "financials"}:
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
            visible = f"SELECT * FROM {relation} WHERE {where_sql}"
            if kind == "financials" and "revision" in columns:
                # Compare suffixes only within the same source sequence.
                # Length then digits preserves arbitrary precision, even for
                # revisions too large for an integer cast.
                revision = "CAST(revision AS VARCHAR)"
                prefix = f"regexp_extract({revision}, '^(.*?)[0-9]+$', 1)"
                digits = f"ltrim(regexp_extract({revision}, '[0-9]+$'), '0')"
                visible += (f" QUALIFY DENSE_RANK() OVER (PARTITION BY {business_key}, {prefix}, "
                            f"regexp_matches({revision}, '[0-9]+$') "
                            f"ORDER BY length({digits}) DESC, {digits} DESC) = 1")
            eligible = (f"(SELECT * FROM ({visible}) "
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
            sql = f"SELECT * FROM {eligible} ORDER BY {business_key}"
        elif kind == "options" and expiry_column and {"symbol", "contract"}.issubset(columns):
            rows, total, base_total, missing, gaps = _option_page(
                con, relation, columns, expiry_column, where_sql, params, base_sql, base_params, request, limit, cursor,
            )
        else:
            total = int(con.execute(f"SELECT COUNT(*) FROM {relation} WHERE {where_sql}", params).fetchone()[0])
            base_total = int(con.execute(f"SELECT COUNT(*) FROM {relation} WHERE {base_sql}", base_params).fetchone()[0])
            order_column = "rowKey" if "rowKey" in columns else ("symbol" if "symbol" in columns else "1")
            if kind == "intraday":
                # A timestamp can have multiple intervals and revisions. Resolve
                # ties by value so independent OFFSET queries agree on each page.
                keys = ("market", "symbol", "timestampMs", "interval", "observedAt")
                order = [k for k in keys if k in columns] + sorted(columns.difference(keys))
                order_column = ", ".join('"' + k.replace('"', '""') + '"' for k in order)
            if kind == "members":
                # A symbol may occur in many market/version rows. An unstable
                # order can repeat or drop members across public OFFSET pages.
                order_column = ", ".join(k for k in ("symbol", "market", "id", "versionId") if k in columns) or "1"
            sql = f"SELECT * FROM {relation} WHERE {where_sql} ORDER BY {order_column}"
        if sql is not None:
            if readers is None:
                rows = con.execute(sql + " LIMIT ? OFFSET ?", [*params, limit, cursor]).fetchall()
            else:
                con.execute(sql, params)
        names = [desc[0] for desc in con.description]
        decoded = _batches(con, names) if readers is not None else [dict(zip(names, row)) for row in rows]
        if kind == "financials":
            for row in decoded:
                row.pop("ledgerAvailableAt", None)
                row.pop("externalConflict", None)
    if kind == "daily" and total == 0:
        gaps.append("open_session")
    excluded = max(0, base_total - total)
    if excluded:
        gaps.append("strict-as-of-excluded")
    missing = max(missing, (request.get("expectedCount") or 0) - total)
    next_cursor = _encode_cursor(generation_id, cursor + len(decoded), _cursor_binding(kind, request)) if readers is None and cursor + len(decoded) < total else None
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


def _sqlite_bar_rows(conn, generation_id, request):
    # Use the same order as the Parquet scan without loading the generation into Python.
    rows = conn.execute("""
        SELECT row_json, market FROM yahoo_partition_rows
        WHERE generation_id = ? AND dataset = 'intraday'
        ORDER BY coalesce(json_extract(row_json, '$.market'), market), json_extract(row_json, '$.symbol'),
                 json_extract(row_json, '$.timestampMs'), json_extract(row_json, '$.interval')
    """, (generation_id,))
    # Apply visibility in the shared selector so excluded keys can be counted once.
    scope = {**request, "asOfMs": None}
    begin, end = request.get("fromMs"), request.get("toMs")
    for raw, market in rows:
        row = json.loads(raw)
        row.setdefault("market", market)
        if begin is not None:
            scope["fromMs"] = begin - intraday.LOOKAHEAD if row.get("interval") in ("1m", "5m") else begin
        scope["toMs"] = end + intraday.LOOKAHEAD if end is not None and row.get("interval") == "1m" else end
        if _sqlite_row_matches("intraday", row, scope, market):
            if any(row.get(k) is None for k in intraday.KEY):
                raise ValueError(intraday.REBUILD)
            yield row


def _sqlite_fallback(conn: sqlite3.Connection, generation_id: str, kind: str, request: dict[str, Any], limit: int, cursor: int, through: int) -> dict[str, Any]:
    if kind == "intraday" and request.get("view") == "bars":
        rows = _sqlite_bar_rows(conn, generation_id, request)
        return _bar_result(rows, generation_id, request, limit, cursor, through)
    raw_rows = conn.execute(
        "SELECT row_json,market FROM yahoo_partition_rows WHERE generation_id = ? AND dataset = ? ORDER BY row_key",
        (generation_id, QUERY_DATASETS[kind]),
    ).fetchall()
    candidates = ((json.loads(raw), market) for raw, market in raw_rows)
    if kind == "financials":
        from .partitions import _mark_conflicts
        # A conflicting counterpart may be unverified or stored in another
        # market. Resolve it before filtering either side out of the snapshot.
        financials = list(candidates)
        _mark_conflicts([row for row, _ in financials])
        candidates = iter(financials)
    as_of = request.get("asOfMs")
    if kind == "members" and as_of is None:
        candidates = ((row, market) for row, market in candidates if not row.get("completeUniverse"))
    if kind == "members" and as_of is not None:
        versions = {}
        boundaries = {}
        for row, market in candidates:
            if not _sqlite_row_matches(kind, row, {"asOfMs": as_of}, market):
                continue
            rank = (row.get("observedAt", row["availableAt"]), row.get("versionId") or "")
            market = row.get("market", market)
            if row.get("completeUniverse"):
                boundaries[market] = max(rank, boundaries.get(market, rank))
                continue
            key = (market, row.get("id", row["symbol"]))
            if key not in versions or rank > versions[key][0]:
                versions[key] = (rank, row, market)
        candidates = ((row, market) for rank, row, market in (versions[k] for k in sorted(versions))
                      if rank >= boundaries.get(market, rank)
                      and (row.get("validUntil") is None or row["validUntil"] > as_of))
    matches = [(row, market) for row, market in candidates if _sqlite_row_matches(kind, row, request, market)]
    decoded = [row for row, _ in matches]
    if kind in {"daily", "financials"}:
        versions = {}
        observations = {}
        sequences = {}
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
            if kind == "financials" and (sequence := re.fullmatch(r"(.*?)([0-9]+)", row.get("revision") or "")):
                digits = sequence[2].lstrip("0")
                order = len(digits), digits, rank
                series = key, sequence[1]
                if series not in sequences or order > sequences[series][0]:
                    sequences[series] = order, row
                continue
            if key not in versions or rank > versions[key][0]:
                versions[key] = (rank, row)
        for (key, _), ((_, _, rank), row) in sequences.items():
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


def _pending_commits(kind: str, request: dict[str, Any]) -> tuple[str, list[Any]]:
    """Count archive evidence missing from the head and all its ancestors."""
    symbols = [s.upper() for s in request.get("symbols") or []]
    if kind == "members":
        # Membership is frozen in members_json, independently of capture refs.
        market = str(request["market"]).upper() if request.get("market") else None
        return """
            SELECT COUNT(DISTINCT version_id) FROM (
                SELECT version_id,upper(market),id FROM yahoo_members
                WHERE (? IS NULL OR upper(market)=?)
                  AND (?=0 OR upper(symbol) IN (SELECT value FROM json_each(?)))
                UNION ALL
                SELECT id,upper(substr(scope_key,10)),NULL FROM yahoo_member_versions
                WHERE member_complete=1 AND total=matched AND scope_key LIKE 'universe:%'
                  AND instr(substr(scope_key,10),':')=0
                  AND (? IS NULL OR upper(substr(scope_key,10))=?)
                EXCEPT
                SELECT json_extract(j.value,'$.versionId'),json_extract(j.value,'$.market'),
                       json_extract(j.value,'$.id')
                FROM published p, json_each(p.members_json) j
            )
        """, [market, market, len(symbols), json.dumps(symbols), market, market]

    datasets = _capture_datasets(kind)
    filters = ["c.dataset IN (" + ",".join("?" for _ in datasets) + ")"]
    params = list(datasets)
    if symbols:
        filters.append("upper(c.scope_key) IN (SELECT value FROM json_each(?))")
        params.append(json.dumps(["SYMBOL:" + symbol for symbol in symbols]))
    if request.get("market") and kind not in {"daily", "intraday"}:
        # Chart exchange metadata can override region. An unknown market
        # cannot safely exclude an unpublished observation.
        filters.append("""coalesce(nullif(upper(trim(json_extract(c.query_json,'$.region'))),''),
                            nullif(upper(trim(json_extract(c.query_json,'$.market'))),''),?) = ?""")
        params.extend([str(request["market"]).upper()] * 2)
    if kind in {"daily", "intraday"}:
        # Without an explicit interval the extractor uses the archived body.
        interval = "json_extract(c.query_json,'$.interval')"
        allowed = "('1d')" if kind == "daily" else "('1m','2m','5m','15m','30m','60m','90m','1h')"
        filters.append(f"({interval} IS NULL OR {interval} IN {allowed})")
    return f"""
        SELECT COUNT(*) FROM (
            SELECT c.run_id,c.id,r.commit_index,r.object_digest,c.dataset
            FROM yahoo_captures c
            LEFT JOIN yahoo_capture_refs r ON c.run_id=r.run_id AND c.id=r.capture_id
            WHERE c.http_status=200 AND c.dataset NOT IN ('discovery-page','discovery-asset')
              AND coalesce(c.error,'')='' AND {" AND ".join(filters)}
            EXCEPT
            SELECT f.run_id,f.capture_id,f.seq,f.digest,f.dataset
            FROM published p JOIN yahoo_input_objects f ON f.input_id=p.id
            WHERE f.dataset IN ({",".join("?" for _ in datasets)})
        )
    """, [*params, *datasets]


def _capture_datasets(kind: str) -> tuple[str, ...]:
    return {
        "financials": ("series", "statements"), "daily": ("chart",), "intraday": ("chart",),
        "news": ("search", "news"), "options": ("options",),
    }[kind]


def _input_evidence(kind: str, request: dict) -> tuple[str, list]:
    """Match leases to their scope and freezes to evidence already in the lineage."""
    symbols = [s.upper() for s in request.get("symbols") or []]
    market = str(request["market"]).upper() if request.get("market") else None
    if kind == "members":
        # Complete boundaries apply even to a symbol absent from the new list.
        return """
            SELECT i.id, j.value AS evidence FROM local_inputs i, json_each(i.members_json) j
            WHERE (? IS NULL OR json_extract(j.value,'$.market')=?)
              AND (?=0 OR json_extract(j.value,'$.completeUniverse')=1 OR
                   upper(json_extract(j.value,'$.symbol')) IN (SELECT value FROM json_each(?)))
        """, [market, market, len(symbols), json.dumps(symbols)]
    datasets = _capture_datasets(kind)
    filters = ["f.dataset IN (" + ",".join("?" for _ in datasets) + ")"]
    args = list(datasets)
    if symbols:
        filters.append("""(f.metadata_json IS NULL OR
                         upper(json_extract(f.metadata_json,'$.scopeKey')) IN (SELECT value FROM json_each(?)))""")
        args.append(json.dumps(["SYMBOL:" + s for s in symbols]))
    if kind in {"daily", "intraday"}:
        intervals = "('1d')" if kind == "daily" else "('1m','2m','5m','15m','30m','60m','90m','1h')"
        filters.append(f"(json_extract(q,'$.interval') IS NULL OR json_extract(q,'$.interval') IN {intervals})")
    elif market:
        filters.append("""coalesce(nullif(upper(trim(json_extract(q,'$.region'))),''),
                                   nullif(upper(trim(json_extract(q,'$.market'))),''),?)=?""")
        args.extend([market, market])
    return f"""
        SELECT i.id,json_array(f.run_id,f.capture_id,f.seq,f.digest,f.dataset,f.metadata_json) AS evidence
        FROM local_inputs i JOIN (
            SELECT *,json_extract(metadata_json,'$.queryJson') AS q FROM yahoo_input_objects
        ) f ON f.input_id=i.id WHERE {" AND ".join(filters)}
    """, args


_REVOKED_FINANCIALS = """
    SELECT json_group_array(DISTINCT v.id)
    FROM published p JOIN scoped s ON s.id=p.id, json_each(p.versions_json) f
    JOIN yahoo_versions v ON v.id=json_extract(f.value,'$.id')
    WHERE v.is_projection=0 AND json_extract(f.value,'$.availableAt') IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM json_each(f.value,'$.flags')
                      WHERE value IN ('conflict','unverified','unconfirmed'))
      AND (v.available_at IS NULL OR EXISTS (
          SELECT 1 FROM json_each(v.flags_json) WHERE value IN ('conflict','unverified','unconfirmed')))
"""


def _pending_revocations(conn: sqlite3.Connection, generation_id: str, files: list[Path] | None,
                         request: dict, revoked: list[str]) -> int:
    # The live ledger affects freshness only. An ancestor's original freeze
    # can still be clean after a newer partition has applied the conflict.
    # Count only captures whose revoked version is still trusted by the head,
    # across the entire requested scope, independently of rank and pagination.
    if files is None:
        scope = {key: request.get(key) for key in ("market", "symbols")}
        ids = set(revoked)
        rows = conn.execute("SELECT row_json,market FROM yahoo_partition_rows WHERE generation_id=? AND dataset='financials'",
                            (generation_id,))
        return len({(row["runId"], row["captureId"]) for raw, market in rows
                    if (row := json.loads(raw)).get("versionId") in ids
                    and _sqlite_row_matches("financials", row, scope, market)})

    import duckdb

    if not files:
        return 0
    # Raw-only partitions have a null versionId column. Resolve the common
    # schema before applying the string-valued filter.
    filters = ["verified IS TRUE", "CAST(versionId AS VARCHAR) IN (SELECT unnest(?))"]
    args = [[str(path) for path in files], revoked]
    if request.get("market"):
        filters.append("upper(market)=?")
        args.append(str(request["market"]).upper())
    if request.get("symbols"):
        filters.append("upper(symbol) IN (SELECT unnest(?))")
        args.append([s.upper() for s in request["symbols"]])
    with duckdb.connect(":memory:") as con:
        return con.execute(f"""SELECT COUNT(DISTINCT ROW(runId,captureId))
            FROM read_parquet(?, union_by_name=true) WHERE {" AND ".join(filters)}""", args).fetchone()[0]


def query(conn: sqlite3.Connection, generation_id: str, request: dict[str, Any], *,
          readers: ExitStack | None = None) -> dict[str, Any]:
    kind, limit, raw_cursor, normalized = _parse_request(request)
    if readers is not None and (generation_id == "latest" or kind not in {"members", "daily"}
                                or "cursor" in request or "limit" in request):
        raise ValueError("Streaming requires an unpaged, pinned members or daily query")
    if generation_id == "latest":
        latest_row = conn.execute("SELECT id FROM yahoo_generations ORDER BY rowid DESC LIMIT 1").fetchone()
        if latest_row is None:
            return {
                **(intraday.bar_page([], normalized, limit, 0)[0] if normalized.get("view") == "bars" else {}),
                "generationId": None, "latestGenerationId": None, "requestedIsLatest": False,
                "state": "not_ready", "latestState": "not_ready", "gaps": ["not_ready"],
                "rows": [], "nextCursor": None, "excludedCount": 0,
                "missingCount": normalized.get("expectedCount") or 0, "sources": ["yahoo"],
                "sourceVersions": [],
                **({"view": normalized.get("view", "observations")} if kind == "intraday" else {}),
            }
        generation_id = str(latest_row[0])
    gen = conn.execute("SELECT id, input_id, through FROM yahoo_generations WHERE id = ?", (generation_id,)).fetchone()
    if gen is None:
        raise ValueError(f"generation not found: {generation_id}")
    input_id = str(gen[1])
    through = int(gen[2])
    try:
        manifest, root, _ = _load_manifest(conn, generation_id, through)
    except sqlite3.OperationalError as exc:
        if "no such table: yahoo_warehouse_manifests" not in str(exc) or conn.execute(
            "SELECT 1 FROM sqlite_master WHERE name='yahoo_library'"
        ).fetchone():
            raise
        manifest, root = {}, Path()
    if manifest and manifest.get("inputId") != input_id:
        raise ValueError("warehouse manifest input does not match generation")
    library = (conn.execute("SELECT library_id, through FROM yahoo_inputs WHERE id=?", (input_id,)).fetchone()
               if manifest or conn.execute("SELECT 1 FROM sqlite_master WHERE name='yahoo_inputs'").fetchone() else None)
    library_id = str(library[0]) if library is not None else None
    normalized.update(_library=library_id, _input=input_id)
    binding = _cursor_binding(kind, normalized)
    try:
        cursor = raw_cursor if isinstance(raw_cursor, int) else _decode_cursor(generation_id, raw_cursor, binding)
    except ValueError as exc:
        if kind == "intraday":
            raise ValueError(f"{exc}, restart pagination") from exc
        raise
    files = _partition_files(manifest, root, QUERY_DATASETS[kind]) if manifest else None
    if readers is not None and files is None:
        raise ValueError("Streaming requires a published warehouse generation")
    result = (
        _duckdb_query(generation_id, files, kind, normalized, limit, cursor, through, readers)
        if files is not None
        else _sqlite_fallback(conn, generation_id, kind, normalized, limit, cursor, through)
    )
    result.update({"inputId": input_id, "sources": ["yahoo"]})
    if kind == "intraday":
        result["view"] = normalized.get("view", "observations")
    try:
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
        archive = conn.execute("SELECT 1 FROM sqlite_master WHERE name='yahoo_capture_refs'").fetchone()
        commits, args = _pending_commits(kind, normalized) if archive else ("SELECT 0", [])
        financials = archive and kind == "financials"
        scope, scope_args = (_input_evidence(kind, normalized) if archive else
                             ("SELECT id,id AS evidence FROM local_inputs", []))
        revoked = _REVOKED_FINANCIALS if financials else "SELECT '[]'"
        latest = conn.execute(f"""
            WITH RECURSIVE head AS (
                SELECT id,through,input_id,parent_id FROM yahoo_generations ORDER BY rowid DESC LIMIT 1
            ), lineage(id,input_id,parent_id) AS (
                SELECT id,input_id,parent_id FROM head
                UNION
                SELECT g.id,g.input_id,g.parent_id FROM yahoo_generations g JOIN lineage ON g.id=lineage.parent_id
            ), local_inputs AS (
                SELECT * FROM yahoo_inputs WHERE library_id=?
            ), published AS (
                SELECT * FROM local_inputs WHERE id IN (SELECT input_id FROM lineage)
            ), refs AS ({scope}), scoped AS (
                SELECT DISTINCT id FROM refs
            ), covered AS (
                SELECT DISTINCT evidence FROM refs WHERE id IN (SELECT input_id FROM lineage)
            )
            SELECT head.id,head.through,
                (SELECT COUNT(*) FROM {jobs} j JOIN scoped i ON i.id=j.input_id),
                (SELECT COUNT(DISTINCT id) FROM refs WHERE evidence NOT IN (SELECT evidence FROM covered)),
                ({commits}), ({revoked})
            FROM head
        """, (library_id, *scope_args, *args)).fetchone()
        if latest is not None:
            latest_id, latest_through, pending_jobs, pending_inputs, pending_commits, invalid = latest
            if invalid != "[]":
                head_files = files
                if latest_id != generation_id and manifest:
                    head, head_root, _ = _load_manifest(conn, latest_id, latest_through)
                    head_files = _partition_files(head, head_root, "financials")
                pending_commits += _pending_revocations(conn, latest_id, head_files, normalized, json.loads(invalid))
            latest_ready = library_id is not None and not (pending_jobs or pending_inputs or pending_commits)
            result["pendingCommits"] = pending_commits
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
        if normalized.get("view") == "bars":
            result.update(intraday.bar_page([], normalized, limit, 0)[0])
        result["rows"] = []
        result["nextCursor"] = None
        result["state"] = "not_ready"
        result["gaps"] = list(dict.fromkeys([*result.get("gaps", []), "not_ready"]))
    return result
