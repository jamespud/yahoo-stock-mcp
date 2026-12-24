from __future__ import annotations

import gzip
import hashlib
import json
import math
import os
import re
import shutil
import sqlite3
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Iterable

from .inputs import open_input, verify_object

SAFE_SEGMENT_RE = re.compile(r"[^A-Za-z0-9_.-]+")
MARKET_BY_SUFFIX = {".HK": "HK", ".T": "JP", ".L": "UK", ".TO": "CA", ".AX": "AU"}
MARKET_BY_CURRENCY = {
    "USD": "US", "HKD": "HK", "JPY": "JP", "GBP": "UK", "EUR": "DE",
    "CAD": "CA", "AUD": "AU", "CNY": "CN", "RMB": "CN", "KRW": "KR",
}


def _finite(value: Any) -> float | None:
    if isinstance(value, bool) or value is None:
        return None
    if isinstance(value, (int, float)):
        result = float(value)
    elif isinstance(value, str):
        try:
            result = float(value)
        except ValueError:
            return None
    else:
        return None
    return result if math.isfinite(result) else None


def _iso_ms(value: str | None) -> int | None:
    if not value:
        return None
    try:
        return int(datetime.fromisoformat(value.replace("Z", "+00:00")).timestamp() * 1000)
    except ValueError:
        return None


def _safe(value: str) -> str:
    return SAFE_SEGMENT_RE.sub("_", value.strip()) or "unknown"


def _market(meta: dict[str, Any], symbol: str, scope: str, query: dict[str, Any]) -> str:
    explicit = str(query.get("region") or query.get("market") or "").strip().upper()
    if explicit:
        return explicit
    for prefix in ("market:", "universe:"):
        if scope.startswith(prefix) and ":" in scope[len(prefix):]:
            candidate = scope[len(prefix):].split(":", 1)[0].strip().upper()
            if candidate:
                return candidate
    upper_symbol = symbol.upper()
    for suffix, market in MARKET_BY_SUFFIX.items():
        if upper_symbol.endswith(suffix):
            return market
    currency = str(meta.get("currency") or "").upper()
    return MARKET_BY_CURRENCY.get(currency, "US")


def _timestamp(value: Any) -> int | None:
    number = _finite(value)
    if number is None or number <= 0:
        return None
    return int(number * 1000) if number < 10_000_000_000 else int(number)


def _json_object(text: str) -> dict[str, Any] | None:
    try:
        parsed = json.loads(text)
    except (TypeError, ValueError):
        return None
    return parsed if isinstance(parsed, dict) else None


def _record(dataset: str, market: str, period: str, row_key: str, row: dict[str, Any]) -> dict[str, Any]:
    period = period or "all"
    return {
        "dataset": dataset,
        "market": market.upper(),
        "period": period,
        "rowKey": row_key,
        "row": row,
    }


def _extract_chart(capture: dict[str, Any], body: dict[str, Any]) -> list[dict[str, Any]]:
    result = body.get("chart", {}).get("result", [{}])[0]
    if not isinstance(result, dict):
        return []
    meta = result.get("meta") if isinstance(result.get("meta"), dict) else {}
    symbol = str(meta.get("symbol") or "").upper()
    if not symbol and capture["scope_key"].startswith("symbol:"):
        symbol = capture["scope_key"][7:].upper()
    timestamps = result.get("timestamp")
    quotes = (result.get("indicators", {}).get("quote") or [{}])[0]
    if not symbol or not isinstance(timestamps, list) or not isinstance(quotes, dict):
        return []
    adj = (result.get("indicators", {}).get("adjclose") or [{}])[0].get("adjclose", [])
    query = capture["query"]
    interval = str(query.get("interval") or "1d")
    daily = interval in {"1d", "5d", "1wk", "1mo", "3mo"}
    dataset = "daily" if daily else "intraday"
    market = _market(meta, symbol, str(capture["scope_key"]), query)
    currency = str(meta.get("currency") or "USD").upper()
    observed_at = _iso_ms(capture.get("fetched_at")) or 0
    records: list[dict[str, Any]] = []
    duration_ms = {"1m": 60_000, "2m": 120_000, "5m": 300_000, "15m": 900_000,
                   "30m": 1_800_000, "60m": 3_600_000, "1h": 3_600_000}.get(interval, 0)
    for index, raw_ts in enumerate(timestamps):
        ts_ms = _timestamp(raw_ts)
        if ts_ms is None:
            continue
        close = _finite(quotes.get("close", [None] * (index + 1))[index] if index < len(quotes.get("close", [])) else None)
        if close is None or close <= 0:
            continue
        open_value = _finite(quotes.get("open", [None] * (index + 1))[index] if index < len(quotes.get("open", [])) else None)
        high = _finite(quotes.get("high", [None] * (index + 1))[index] if index < len(quotes.get("high", [])) else None)
        low = _finite(quotes.get("low", [None] * (index + 1))[index] if index < len(quotes.get("low", [])) else None)
        volume = _finite(quotes.get("volume", [None] * (index + 1))[index] if index < len(quotes.get("volume", [])) else None)
        adjusted = _finite(adj[index]) if index < len(adj) else None
        dt = datetime.fromtimestamp(ts_ms / 1000, tz=timezone.utc)
        day = dt.date().isoformat()
        start_at = dt.isoformat().replace("+00:00", "Z")
        if daily:
            start_ms = int(datetime(dt.year, dt.month, dt.day, tzinfo=timezone.utc).timestamp() * 1000)
            end_ms = start_ms + 86_400_000
        else:
            start_ms = ts_ms
            end_ms = ts_ms + (duration_ms or 86_400_000)
        start_iso = datetime.fromtimestamp(start_ms / 1000, tz=timezone.utc).isoformat().replace("+00:00", "Z")
        end_iso = datetime.fromtimestamp(end_ms / 1000, tz=timezone.utc).isoformat().replace("+00:00", "Z")
        row = {
            "symbol": symbol,
            "market": market,
            "date": day,
            "period": day[:7],
            "interval": interval,
            "timestampMs": ts_ms,
            "startAt": start_iso,
            "endAt": end_iso,
            "open": open_value if open_value is not None else close,
            "high": high if high is not None else close,
            "low": low if low is not None else close,
            "close": close,
            "volume": int(volume) if volume is not None and volume >= 0 else None,
            "adjustedClose": adjusted,
            "currency": currency,
            "adjustment": "split_and_dividend_adjusted" if adjusted is not None else "price_return_unadjusted",
            "closed": end_ms <= observed_at,
            "observedAt": observed_at,
            "availableAt": observed_at,
            "evidence": "observed",
            "source": "yahoo",
            "sourceVersion": "yahoo-archive-v6",
        }
        records.append(_record(dataset, market, day[:7], f"{symbol}:{ts_ms}", row))
    return records


def _extract_options(capture: dict[str, Any], body: dict[str, Any]) -> list[dict[str, Any]]:
    result = body.get("optionChain", {}).get("result", [{}])[0]
    if not isinstance(result, dict):
        return []
    symbol = str(result.get("underlyingSymbol") or "").upper()
    if not symbol and capture["scope_key"].startswith("symbol:"):
        symbol = capture["scope_key"][7:].upper()
    if not symbol:
        return []
    observed_at = _iso_ms(capture.get("fetched_at")) or 0
    currency = str((result.get("quote", {}) or {}).get("currency") or "USD").upper()
    market = _market({"currency": currency}, symbol, str(capture["scope_key"]), capture["query"])
    records: list[dict[str, Any]] = []
    for chain in result.get("options") or []:
        expiration_ms = _timestamp(chain.get("expirationDate"))
        if expiration_ms is None:
            continue
        expiration = datetime.fromtimestamp(expiration_ms / 1000, tz=timezone.utc).date().isoformat()
        for option_type, key in (("CALL", "calls"), ("PUT", "puts")):
            for leg in chain.get(key) or []:
                strike = _finite(leg.get("strike"))
                contract = str(leg.get("contractSymbol") or "")
                if not contract or strike is None:
                    continue
                row = {
                    "symbol": symbol,
                    "market": market,
                    "expiration": expiration,
                    "expirationMs": expiration_ms,
                    "optionType": option_type,
                    "contract": contract,
                    "strike": strike,
                    "lastPrice": _finite(leg.get("lastPrice")),
                    "bid": _finite(leg.get("bid")),
                    "ask": _finite(leg.get("ask")),
                    "quoteCoverage": _finite(leg.get("bid")) is not None and _finite(leg.get("ask")) is not None,
                    "volume": int(_finite(leg.get("volume")) or 0) if _finite(leg.get("volume")) is not None else None,
                    "openInterest": int(_finite(leg.get("openInterest")) or 0) if _finite(leg.get("openInterest")) is not None else None,
                    "impliedVolatility": _finite(leg.get("impliedVolatility")),
                    "inTheMoney": bool(leg.get("inTheMoney")) if leg.get("inTheMoney") is not None else None,
                    "currency": str(leg.get("currency") or currency).upper(),
                    "timestampMs": expiration_ms,
                    "observedAt": observed_at,
                    "availableAt": observed_at,
                    "evidence": "observed",
                    "source": "yahoo",
                }
                records.append(_record("options", market, expiration[:7], f"{symbol}:{contract}:{expiration}", row))
    return records


def _extract_financials(capture: dict[str, Any], body: dict[str, Any]) -> list[dict[str, Any]]:
    observed_at = _iso_ms(capture.get("fetched_at")) or 0
    scope_symbol = capture["scope_key"][7:].upper() if capture["scope_key"].startswith("symbol:") else ""
    raw_results = body.get("timeseries", {}).get("result")
    if not isinstance(raw_results, list):
        raw_results = []
    records: list[dict[str, Any]] = []
    for result in raw_results:
        if not isinstance(result, dict):
            continue
        meta = result.get("meta") if isinstance(result.get("meta"), dict) else {}
        symbol = str((meta.get("symbol") or [""])[0] if isinstance(meta.get("symbol"), list) else meta.get("symbol") or scope_symbol).upper()
        if not symbol:
            continue
        currency_meta = str((meta.get("currencyCode") or (meta.get("currencyCode") or [None])[0] if isinstance(meta.get("currencyCode"), list) else "") or "")
        for type_name, observations in result.items():
            if type_name == "meta" or not isinstance(observations, list):
                continue
            for item in observations:
                if not isinstance(item, dict):
                    continue
                period_end = str(item.get("asOfDate") or "")
                if not re.match(r"^\d{4}-\d{2}-\d{2}$", period_end):
                    continue
                reported = _finite((item.get("reportedValue") or {}).get("raw"))
                restated = _finite((item.get("restatedValue") or {}).get("raw"))
                value = restated if restated is not None else reported
                if value is None:
                    continue
                value_text = str(int(value)) if float(value).is_integer() else str(value)
                basis = "restated" if restated is not None else "reported"
                currency = str(item.get("currencyCode") or currency_meta or "USD").upper()
                period_type = str(item.get("periodType") or ("3M" if type_name.endswith("_3M") else "12M" if type_name.endswith("_12M") else "ANN"))
                market = _market({"currency": currency}, symbol, str(capture["scope_key"]), capture["query"])
                period_ms = _iso_ms(period_end + "T00:00:00Z") or 0
                identity = (symbol, type_name, period_end, period_type, currency, basis)
                row = {
                    "identity": "|".join(identity),
                    "symbol": symbol,
                    "market": market,
                    "field": type_name,
                    "periodEnd": period_end,
                    "periodType": period_type,
                    "value": value_text,
                    "numericValue": value,
                    "currency": currency,
                    "valueBasis": basis,
                    "verified": True,
                    "conflicted": False,
                    "timestampMs": period_ms,
                    "observedAt": observed_at,
                    "availableAt": observed_at,
                    "evidence": "observed",
                    "source": "yahoo",
                }
                records.append(_record("financials", market, period_end[:7], row["identity"], row))
    conflicts: dict[str, set[str]] = {}
    for record in records:
        row = record["row"]
        conflicts.setdefault(row["identity"], set()).add(row["value"])
    for record in records:
        if len(conflicts.get(record["row"]["identity"], set())) > 1:
            record["row"]["conflicted"] = True
    return records


def _extract_news(capture: dict[str, Any], body: dict[str, Any]) -> list[dict[str, Any]]:
    observed_at = _iso_ms(capture.get("fetched_at")) or 0
    items = body.get("news") if isinstance(body.get("news"), list) else []
    if not items:
        return []
    scope_symbol = capture["scope_key"][7:].upper() if capture["scope_key"].startswith("symbol:") else ""
    records: list[dict[str, Any]] = []
    for item in items:
        if not isinstance(item, dict):
            continue
        title = str(item.get("title") or "")
        if not title:
            continue
        published_ms = _timestamp(item.get("providerPublishTime")) or observed_at
        identifier = str(item.get("uuid") or item.get("link") or f"{scope_symbol}:{title}")[:256]
        day = datetime.fromtimestamp(published_ms / 1000, tz=timezone.utc).date().isoformat()
        row = {
            "id": identifier,
            "symbol": scope_symbol,
            "market": _market({}, scope_symbol, str(capture["scope_key"]), capture["query"]),
            "title": title,
            "link": item.get("link"),
            "publisher": item.get("publisher"),
            "publishedAt": day,
            "newsType": item.get("type"),
            "timestampMs": published_ms,
            "observedAt": observed_at,
            "availableAt": observed_at,
            "evidence": "observed",
            "source": "yahoo",
        }
        records.append(_record("news", row["market"], day[:7], identifier, row))
    return records


def _members(
    conn: sqlite3.Connection,
    run_ids: list[str],
    frozen: list[dict[str, Any]] | None = None,
) -> list[dict[str, Any]]:
    records: list[dict[str, Any]] = []
    if frozen is not None:
        source = [
            {
                "version_id": item.get("versionId"),
                "id": item.get("id"),
                "symbol": item.get("symbol"),
                "market": item.get("market"),
                "exchange": item.get("exchange"),
                "asset": item.get("asset"),
                "first_seen": item.get("firstSeen"),
                "valid_until": item.get("validUntil"),
                "created_at": item.get("observedAt"),
            }
            for item in frozen
            if isinstance(item, dict)
        ]
    else:
        if not run_ids:
            return []
        placeholders = ",".join("?" for _ in run_ids)
        source = [
            {
                "version_id": row[0],
                "id": row[1],
                "symbol": row[2],
                "market": row[3],
                "exchange": row[4],
                "asset": row[5],
                "first_seen": row[6],
                "valid_until": row[7],
                "created_at": row[8],
            }
            for row in conn.execute(
                f"""SELECT m.version_id,m.id,m.symbol,m.market,m.exchange,m.asset,m.first_seen,m.valid_until,
                           v.created_at
                    FROM yahoo_members m
                    JOIN yahoo_member_versions v ON v.id = m.version_id
                    WHERE v.run_id IN ({placeholders})""",
                run_ids,
            ).fetchall()
        ]
    for member in source:
        first_seen = int(member["first_seen"] or 0)
        observed_at = _iso_ms(str(member.get("created_at") or "")) or first_seen
        row = {
            "id": str(member.get("id") or ""),
            "symbol": str(member.get("symbol") or "").upper(),
            "market": str(member.get("market") or "").upper(),
            "exchange": str(member.get("exchange") or ""),
            "asset": str(member.get("asset") or "EQUITY").upper(),
            "firstSeen": first_seen,
            "validUntil": int(member["valid_until"]) if member.get("valid_until") is not None else None,
            "timestampMs": first_seen,
            "observedAt": observed_at,
            "availableAt": observed_at,
            "evidence": "observed",
            "source": "yahoo",
            "versionId": str(member.get("version_id") or ""),
        }
        if not row["id"] or not row["symbol"] or not row["market"]:
            continue
        records.append(_record("members", row["market"], "all", f"{row['market']}:{row['id']}", row))
    return records


def _warehouse_root(db_path: str) -> Path:
    configured = os.environ.get("YAHOO_STOCK_MCP_WAREHOUSE_ROOT")
    if configured:
        return Path(configured).resolve()
    path = Path(db_path).resolve()
    return path.with_name(path.name + "-warehouse")


def extract_records(conn: sqlite3.Connection, input_id: str, manifest: dict[str, Any] | None = None) -> list[dict[str, Any]]:
    if manifest is None:
        row = conn.execute("SELECT library_id FROM yahoo_inputs WHERE id = ?", (input_id,)).fetchone()
        if row is None:
            raise ValueError(f"input manifest not found: {input_id}")
        manifest = open_input(conn, str(row[0]), input_id)
    records: list[dict[str, Any]] = []
    for obj in manifest["objects"]:
        capture_row = conn.execute(
            """SELECT run_id,id,dataset,scope_key,variant,http_status,fetched_at,query_json
               FROM yahoo_captures WHERE run_id = ? AND id = ?""",
            (obj["runId"], obj["captureId"]),
        ).fetchone()
        if capture_row is None:
            raise ValueError(f"capture metadata missing: {obj['runId']}/{obj['captureId']}")
        status = int(capture_row[5] or 0)
        if status < 200 or status >= 300:
            continue
        path = verify_object(conn, obj["digest"])
        body = _json_object(gzip.decompress(path.read_bytes()).decode("utf-8"))
        if body is None:
            continue
        capture = {
            "run_id": str(capture_row[0]),
            "capture_id": str(capture_row[1]),
            "dataset": str(capture_row[2]),
            "scope_key": str(capture_row[3]),
            "variant": str(capture_row[4]),
            "http_status": status,
            "fetched_at": str(capture_row[6]),
            "query": _json_object(str(capture_row[7] or "{}")) or {},
            "digest": obj["digest"],
        }
        dataset = capture["dataset"]
        if dataset == "chart":
            records.extend(_extract_chart(capture, body))
        elif dataset == "options":
            records.extend(_extract_options(capture, body))
        elif dataset in {"series", "statements"}:
            records.extend(_extract_financials(capture, body))
        elif dataset in {"search", "news"}:
            records.extend(_extract_news(capture, body))
    records.extend(_members(conn, manifest["runIds"], manifest.get("members")))
    return records


def _parent_manifest(conn: sqlite3.Connection, parent_id: str | None) -> dict[str, Any]:
    if not parent_id:
        return {}
    try:
        row = conn.execute(
            "SELECT manifest_json FROM yahoo_warehouse_manifests WHERE generation_id = ?",
            (parent_id,),
        ).fetchone()
    except sqlite3.Error:
        return {}
    if row is None:
        return {}
    try:
        parsed = json.loads(str(row[0]))
    except (TypeError, ValueError):
        return {}
    return parsed if isinstance(parsed, dict) else {}


def build(job_id: str, input_id: str, conn: sqlite3.Connection | None = None, parent_id: str | None = None) -> dict[str, Any]:
    """Build immutable Parquet files from a frozen input into a staging root.

    Partitions whose source rows are unchanged from the parent generation are
    copied and verified instead of rebuilt.
    """
    db_path = os.environ.get("YAHOO_STOCK_MCP_SQLITE_PATH")
    own_conn = conn is None
    if own_conn:
        if not db_path:
            raise ValueError("YAHOO_STOCK_MCP_SQLITE_PATH is required")
        conn = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True)
    try:
        assert conn is not None
        manifest_row = conn.execute("SELECT library_id FROM yahoo_inputs WHERE id = ?", (input_id,)).fetchone()
        if manifest_row is None:
            raise ValueError(f"input manifest not found: {input_id}")
        frozen = open_input(conn, str(manifest_row[0]), input_id)
        parent = _parent_manifest(conn, parent_id)
        parent_root = Path(str(parent.get("rootPath") or "")) if parent.get("rootPath") else None
        parent_parts = {
            (str(item.get("dataset")), str(item.get("market")), str(item.get("period"))): item
            for item in parent.get("partitions", [])
            if isinstance(item, dict)
        }
        extracted = extract_records(conn, input_id, frozen)
        if db_path is None:
            db_path = conn.execute("PRAGMA database_list").fetchone()[2]
        root = _warehouse_root(str(db_path)) / ".staging" / _safe(job_id)
        root.mkdir(parents=True, exist_ok=False)
        try:
            import pyarrow as pa
            import pyarrow.parquet as pq
        except ImportError as exc:
            raise RuntimeError("warehouse extra requires pyarrow") from exc
        groups: dict[tuple[str, str, str], list[dict[str, Any]]] = {}
        for record in extracted:
            key = (str(record["dataset"]), str(record["market"]).upper(), str(record["period"]))
            groups.setdefault(key, []).append(record)
        partitions: list[dict[str, Any]] = []
        digest_lines: list[str] = []
        for (dataset, market, period), items in sorted(groups.items()):
            items.sort(key=lambda item: str(item["rowKey"]))
            rows = [item["row"] for item in items]
            source_digest = hashlib.sha256(
                json.dumps(rows, ensure_ascii=False, sort_keys=True, separators=(",", ":")).encode("utf-8")
            ).hexdigest()
            relative = Path("partitions") / _safe(dataset) / _safe(market) / f"{_safe(period)}.parquet"
            target = root / relative
            target.parent.mkdir(parents=True, exist_ok=True)
            reused = False
            parent_part = parent_parts.get((dataset, market, period))
            if (
                parent_root is not None
                and parent_part
                and parent_part.get("sourceDigest") == source_digest
                and parent_part.get("format") == "parquet"
            ):
                source_path = (parent_root / str(parent_part.get("relativePath") or "")).resolve()
                if parent_root.resolve() in source_path.parents and source_path.is_file():
                    source_data = source_path.read_bytes()
                    if (
                        hashlib.sha256(source_data).hexdigest() == parent_part.get("digest")
                        and len(source_data) == int(parent_part.get("bytes", -1))
                    ):
                        shutil.copyfile(source_path, target)
                        reused = True
            if not reused:
                table = pa.Table.from_pylist(rows)
                pq.write_table(table, target, compression="zstd")
            data = target.read_bytes()
            digest = hashlib.sha256(data).hexdigest()
            schema = json.dumps({k: str(v) for k, v in json.loads(str(parent_part.get("schema", "{}"))).items()}, sort_keys=True) if reused and parent_part else None
            if schema is None or schema == "{}":
                table = pa.Table.from_pylist(rows)
                schema = json.dumps({field.name: str(field.type) for field in table.schema}, sort_keys=True)
            partitions.append({
                "dataset": dataset,
                "market": market,
                "period": period,
                "rows": len(rows),
                "bytes": len(data),
                "digest": digest,
                "format": "parquet",
                "relativePath": relative.as_posix(),
                "schema": schema,
                "sourceDigest": source_digest,
                "reused": reused,
            })
            digest_lines.append(f"{dataset}/{market}/{period}:{digest}")
        # Carry forward every unaffected parent partition. A child input often
        # contains only the newly revised scope; dropping the rest would make
        # the new generation silently lose older markets and periods.
        for (dataset, market, period), parent_part in sorted(parent_parts.items()):
            if (dataset, market, period) in groups:
                continue
            if parent_root is None or parent_part.get("format") != "parquet":
                raise ValueError(f"parent partition is unavailable: {dataset}/{market}/{period}")
            relative = Path(str(parent_part.get("relativePath") or ""))
            if not relative.parts or relative.is_absolute() or ".." in relative.parts:
                raise ValueError(f"parent partition path is unsafe: {relative}")
            source_path = (parent_root / relative).resolve()
            if parent_root.resolve() not in source_path.parents or not source_path.is_file():
                raise ValueError(f"parent partition is missing: {relative}")
            source_data = source_path.read_bytes()
            if (
                hashlib.sha256(source_data).hexdigest() != parent_part.get("digest")
                or len(source_data) != int(parent_part.get("bytes", -1))
            ):
                raise ValueError(f"parent partition is corrupt: {relative}")
            target = (root / relative).resolve()
            if root.resolve() not in target.parents:
                raise ValueError(f"parent partition escapes staging root: {relative}")
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(source_path, target)
            digest = hashlib.sha256(target.read_bytes()).hexdigest()
            partitions.append({
                "dataset": dataset,
                "market": market,
                "period": period,
                "rows": int(parent_part.get("rows", 0)),
                "bytes": len(source_data),
                "digest": digest,
                "format": "parquet",
                "relativePath": relative.as_posix(),
                "schema": str(parent_part.get("schema") or "{}"),
                "sourceDigest": parent_part.get("sourceDigest"),
                "reused": True,
            })
            digest_lines.append(f"{dataset}/{market}/{period}:{digest}")
        manifest_digest = hashlib.sha256("\n".join(sorted(digest_lines)).encode("utf-8")).hexdigest()
        manifest = {
            "id": job_id,
            "inputId": input_id,
            "libraryId": frozen["libraryId"],
            "through": frozen["through"],
            "parentId": parent_id,
            "schema": 1,
            "stagingRoot": str(root),
            "digest": manifest_digest,
            "state": "staged",
            "partitions": partitions,
        }
        (root / "manifest.json").write_text(
            json.dumps(manifest, ensure_ascii=False, indent=2, sort_keys=True) + "\n",
            encoding="utf-8",
        )
        return manifest
    finally:
        if own_conn and conn is not None:
            conn.close()
