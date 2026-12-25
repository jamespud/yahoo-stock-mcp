from __future__ import annotations

import gzip
import hashlib
import json
import math
import os
import re
import shutil
import sqlite3
from datetime import date, datetime, time, timezone
from functools import lru_cache
from pathlib import Path
from typing import Any
from zoneinfo import ZoneInfo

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
        observed = datetime.fromisoformat(value.replace("Z", "+00:00"))
        return int(observed.timestamp() * 1000) if observed.tzinfo else None
    except ValueError:
        return None


def _safe(value: str) -> str:
    if not value or value in {".", ".."} or SAFE_SEGMENT_RE.search(value):
        raise ValueError("unsafe partition key")
    return value


def _validate_job_id(value: str) -> None:
    if (not isinstance(value, str) or not re.fullmatch(r"[A-Za-z0-9_-][A-Za-z0-9._-]{0,127}", value)
            or value.endswith(".") or value.lower() == "latest"
            or re.match(r"(?i)^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)", value)):
        raise ValueError("invalid warehouse job id")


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


MARKET_CALENDARS = {"US": "XNYS", "HK": "XHKG", "JP": "XTKS", "UK": "XLON",
                    "CA": "XTSE", "AU": "XASX", "DE": "XFRA", "KR": "XKRX", "CN": "XSHG"}
EXCHANGE_MARKETS = {
    "NMS": "US", "NYQ": "US", "NGM": "US", "NCM": "US", "ASE": "US", "PCX": "US",
    "NASDAQ": "US", "NYSE": "US", "XNAS": "US", "HKG": "HK", "JPX": "JP", "TYO": "JP",
    "LSE": "UK", "TOR": "CA", "ASX": "AU", "GER": "DE", "KSC": "KR", "SHH": "CN",
    **{name: market for market, name in MARKET_CALENDARS.items()},
}


@lru_cache(maxsize=64)
def _sessions(name: str, year: int):
    from ..calendar import generate_calendar

    try:
        schedule = generate_calendar(calendar_name=name, exchange=name, start_date=date(year, 1, 1),
                                     end_date=date(year, 12, 31))
    except (ValueError, OverflowError):
        return None, {}
    return schedule.timezone, {session.date: session.intervals for session in schedule.sessions}


def _daily_bounds(dt: datetime, name: str | None, zone: str | None):
    if not name:
        return dt.date(), None, None, None
    timezone_name, sessions = _sessions(name, dt.year)
    if not timezone_name or (zone and zone != timezone_name):
        return dt.date(), None, None, None
    # Some archives use UTC midnight as a date label instead of an open timestamp.
    day = dt.date() if dt.time() == time.min else dt.astimezone(ZoneInfo(timezone_name)).date()
    if day.year != dt.year:
        _, sessions = _sessions(name, day.year)
    intervals = sessions.get(day)
    if not intervals:
        return day, timezone_name, None, None
    return day, timezone_name, intervals[0].start, intervals[-1].end


def _session_fields(day: date, zone: str | None, start: datetime | None, end: datetime | None,
                    calendar: str | None, observed_at: int | None) -> dict:
    end_ms = int(end.timestamp() * 1000) if end else None
    return {
        "date": day.isoformat(), "period": day.isoformat()[:7],
        "startAt": start.isoformat().replace("+00:00", "Z") if start else None,
        "endAt": end.isoformat().replace("+00:00", "Z") if end else None,
        "close_ms": end_ms, "timezone": zone, "calendar": calendar if end else None,
        "closed": end_ms is not None and observed_at is not None and end_ms <= observed_at,
    }


def _in_window(query: dict, timestamp_ms: int) -> bool:
    # Yahoo request bounds are UTC seconds, including an explicit epoch 0.
    for field in ("period1", "period2"):
        if field not in query:
            continue
        bound = _finite(query[field])
        if bound is None or not bound.is_integer():
            return False
        limit = int(bound) * 1000
        if field == "period1" and timestamp_ms < limit:
            return False
        if field == "period2" and timestamp_ms >= limit:
            return False
    return True


def _extract_chart(capture: dict[str, Any], body: dict[str, Any]) -> list[dict[str, Any]]:
    chart = body.get("chart") or {}
    results = chart.get("result")
    if chart.get("error") or not isinstance(results, list) or not results or not isinstance(results[0], dict):
        return []
    result = results[0]
    meta = result.get("meta") if isinstance(result.get("meta"), dict) else {}
    symbol = str(meta.get("symbol") or "").upper()
    scope = capture["scope_key"]
    if not symbol or not scope.startswith("symbol:") or scope[7:].upper() != symbol:
        return []
    timestamps = result.get("timestamp")
    quotes = (result.get("indicators", {}).get("quote") or [{}])[0]
    if not symbol or not isinstance(timestamps, list) or not isinstance(quotes, dict):
        return []
    adj = (result.get("indicators", {}).get("adjclose") or [{}])[0].get("adjclose", [])
    query = capture["query"]
    interval = str(query.get("interval") or meta.get("dataGranularity") or "")
    granularity = meta.get("dataGranularity")
    if granularity and granularity != interval and (interval, granularity) != ("60m", "1h"):
        return []
    daily = interval == "1d"
    dataset = "daily" if daily else "intraday"
    market = _market(meta, symbol, str(capture["scope_key"]), query)
    exchange = str(meta.get("exchangeName") or "").upper()
    if exchange:
        market = EXCHANGE_MARKETS.get(exchange, market)
    calendar = MARKET_CALENDARS.get(market)
    if exchange and exchange not in EXCHANGE_MARKETS:
        calendar = None
    if not exchange and not (query.get("market") or query.get("region") or symbol.endswith(tuple(MARKET_BY_SUFFIX))
                             or str(meta.get("currency") or "").upper() in MARKET_BY_CURRENCY):
        calendar = None
    currency = str(meta.get("currency") or "USD").upper()
    observed_at = _iso_ms(capture.get("fetched_at"))
    records: list[dict[str, Any]] = []
    duration_ms = {"1m": 60_000, "2m": 120_000, "5m": 300_000, "15m": 900_000,
                   "30m": 1_800_000, "60m": 3_600_000, "90m": 5_400_000, "1h": 3_600_000}.get(interval, 0)
    if not daily and not duration_ms:
        return []
    def point(values, index):
        return _finite(values[index]) if isinstance(values, list) and index < len(values) else None

    for index, raw_ts in enumerate(timestamps):
        ts_ms = _timestamp(raw_ts)
        if ts_ms is None or not _in_window(query, ts_ms):
            continue
        close = point(quotes.get("close"), index)
        if close is None or close <= 0:
            continue
        open_value = point(quotes.get("open"), index)
        high = point(quotes.get("high"), index)
        low = point(quotes.get("low"), index)
        volume = point(quotes.get("volume"), index)
        adjusted = point(adj, index)
        dt = datetime.fromtimestamp(ts_ms / 1000, tz=timezone.utc)
        if daily:
            session_day, zone, start, end = _daily_bounds(dt, calendar, meta.get("exchangeTimezoneName"))
        else:
            session_day = dt.date()
            zone = meta.get("exchangeTimezoneName")
            start = dt
            end = datetime.fromtimestamp((ts_ms + duration_ms) / 1000, tz=timezone.utc)
        session = _session_fields(session_day, zone, start, end, calendar if daily else None, observed_at)
        complete = all(v is not None and v > 0 for v in (open_value, high, low))
        verified = complete and session["closed"]
        row = {
            **session,
            "symbol": symbol,
            "market": market,
            "interval": interval,
            "timestampMs": ts_ms,
            "open": open_value,
            "high": high,
            "low": low,
            "close": close,
            "volume": int(volume) if volume is not None and volume >= 0 else None,
            "adjustedClose": adjusted,
            "currency": currency,
            "adjustment": "price_return_unadjusted",
            "verified": verified,
            "observedAt": observed_at,
            "availableAt": observed_at if verified else None,
            "evidence": "observed" if verified else "none",
            "source": "yahoo",
            "sourceVersion": "yahoo-archive-v6",
        }
        records.append(_record(dataset, market, row["period"], f"{symbol}:{ts_ms}", row))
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


def _mark_conflicts(rows: list[dict]) -> None:
    # A run can contain overlapping captures with slightly different fetch
    # times. Equal-time disagreements across runs are ambiguous as well.
    for clock in ("runId", "observedAt"):
        groups: dict[tuple, list[dict]] = {}
        for row in rows:
            if row.get(clock) is None:
                continue
            key = (row.get("market"), row.get("source"), row["symbol"], row[clock])
            if "field" in row:
                key += tuple(row.get(k) for k in ("field", "periodEnd", "periodType", "currency", "unit", "valueBasis"))
            else:
                key += (row.get("identity"),)
            groups.setdefault(key, []).append(row)
        for group in groups.values():
            if len({row["value"] for row in group}) > 1 or any(row.get("conflicted") for row in group):
                for row in group:
                    row["conflicted"] = True


def _financial_history(records: list[dict], versions: list[dict]) -> list[dict]:
    """Use only the ledger entries frozen for the series present in this input."""
    by_entity: dict[str, list[dict]] = {}
    for version in versions:
        if _finite(version.get("valueText")) is not None:
            by_entity.setdefault(version["entityKey"], []).append(version)
    result = []
    groups: dict[str, list[dict]] = {}
    for record in records:
        row = record["row"]
        if not row["validObservation"]:
            result.append(record)
            continue
        groups.setdefault(row["identity"], []).append(record)
    for group in groups.values():
        template = group[0]
        history = by_entity.get(template["row"]["entityKey"], [])
        captures = {(r["row"]["observedAt"], r["row"]["revision"]): r for r in group}
        # An unrelated ledger entry must not upgrade an unversioned body.
        keys = {(v.get("observedAt"), v.get("revision"), _finite(v.get("valueText"))) for v in history}
        unmatched = [r for r in group if (r["row"]["observedAt"], r["row"]["revision"],
                                         r["row"]["numericValue"]) not in keys]
        if len(unmatched) == len(group):
            result.extend(group)
            continue
        result.extend(unmatched)
        for version in history:
            value = _finite(version.get("valueText"))
            if value is None:
                continue
            observed = version.get("observedAt")
            available = version.get("availableAt")
            flags = version.get("flags") or []
            capture = captures.get((observed, version.get("revision")))
            row = (capture or template)["row"]
            conflict = "conflict" in flags or (capture is not None and value != row["numericValue"])
            verified = (not conflict and bool(version.get("id")) and bool(version.get("revision"))
                        and all(type(t) is int and t >= 0 for t in (observed, available))
                        and not {"unverified", "unconfirmed"}.intersection(flags))
            revision = {
                **row, "observedAt": observed, "availableAt": available if verified else None,
                "verified": verified, "evidence": "observed" if verified else "none",
                "revision": version.get("revision"), "versionId": version.get("id"),
                "value": version["valueText"], "numericValue": value, "conflicted": conflict,
                "runId": row["runId"] if capture else None, "captureId": row["captureId"] if capture else None,
            }
            result.append({**template, "row": revision})
    _mark_conflicts([record["row"] for record in result])
    return result


def _valid_series_item(field: str, item: dict, period: str) -> bool:
    # Match readObservations / matchesDataId in yahoo-observations.ts.
    eq = re.fullmatch(r"(EQ[A-Z0-9]+)_(\d+M|TTM)", field)
    data_id = item.get("dataIdV2")
    if eq:
        return item.get("periodType") == eq[2] and data_id in (None, eq[1])
    for prefix, expected in (("annual", "12M"), ("quarterly", "3M"), ("trailing", "TTM")):
        if field.startswith(prefix):
            return period == expected and (field != prefix + "TotalRevenue" or data_id in (None, "EQT07"))
    return False


def _extract_financials(capture: dict[str, Any], body: dict[str, Any]) -> list[dict[str, Any]]:
    observed_at = _iso_ms(capture.get("fetched_at"))
    scope_symbol = capture["scope_key"][7:].upper() if capture["scope_key"].startswith("symbol:") else ""
    path = capture.get("path", "")
    records = []
    series = body.get("timeseries") or {}
    query = capture["query"]
    requested = set(str(query.get("type") or "").split(","))
    for result in series.get("result") or []:
        if not isinstance(result, dict):
            continue
        meta = result.get("meta") or {}
        symbol = meta.get("symbol") or scope_symbol
        symbol = str(symbol[0] if isinstance(symbol, list) else symbol).upper()
        if not symbol or (scope_symbol and symbol != scope_symbol):
            continue
        currency_meta = meta.get("currencyCode") or ""
        if isinstance(currency_meta, list):
            currency_meta = currency_meta[0]
        for field, observations in result.items():
            if not isinstance(observations, list):
                continue
            for item in observations:
                if not isinstance(item, dict):
                    continue
                period_end = str(item.get("asOfDate") or "")
                period_ms = _iso_ms(period_end + "T00:00:00Z")
                if period_ms is None or not re.fullmatch(r"\d{4}-\d{2}-\d{2}", period_end):
                    continue
                currency = str(item.get("currencyCode") or currency_meta or "").upper()
                unit = str(item.get("unit") or "")
                default_period = next((period for prefix, period in (
                    ("annual", "12M"), ("quarterly", "3M"), ("trailing", "TTM")
                ) if field.startswith(prefix)), field.split("_")[-1])
                period = str(item.get("periodType") or default_period)
                market = _market({"currency": currency}, symbol, capture["scope_key"], capture["query"])
                for basis in ("restated", "reported"):
                    raw = item.get(basis + "Value")
                    value = _finite(raw.get("raw")) if isinstance(raw, dict) else None
                    if value is None:
                        continue
                    value_text = str(int(value)) if value.is_integer() else str(value)
                    entity = "|".join((symbol, path, field, period_end, period, currency, basis))
                    identity = entity + "|" + unit
                    valid = (not series.get("error") and capture.get("task_status") in (None, "complete")
                             and observed_at is not None and bool(path) and bool(capture.get("digest"))
                             and meta.get("symbol") == [symbol] and symbol == scope_symbol
                             and field in requested and isinstance(meta.get("type"), list) and field in meta["type"]
                             and _valid_series_item(field, item, period) and _in_window(query, period_ms))
                    # A raw observation, even if structurally valid, has no
                    # verified availability until joined to the frozen ledger.
                    row = {
                        "identity": identity, "symbol": symbol, "market": market, "field": field,
                        "periodEnd": period_end, "periodType": period, "unit": unit, "currency": currency,
                        "value": value_text, "numericValue": value, "valueBasis": basis,
                        "validObservation": valid, "verified": False, "conflicted": False, "timestampMs": period_ms,
                        "observedAt": observed_at, "availableAt": None, "entityKey": entity,
                        "evidence": "none", "source": "yahoo",
                        "sourcePath": path, "runId": capture.get("run_id"), "captureId": capture.get("capture_id"),
                        "revision": capture.get("digest"),
                    }
                    records.append(_record("financials", market, period_end[:7], identity, row))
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
                "available_at": item.get("availableAt"),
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
        observed_at = member["created_at"] if frozen is not None else _iso_ms(member["created_at"])
        available_at = member.get("available_at", observed_at)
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
            "availableAt": available_at,
            "evidence": "observed" if observed_at is not None and available_at is not None else "none",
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
    financials = []
    columns = {col[1] for col in conn.execute("PRAGMA table_info(yahoo_captures)")}
    path_column = "path" if "path" in columns else "''"
    # Legacy imports may have no task table or task row. A known failed
    # task, however, must never be promoted just because HTTP returned 200.
    task_status = "NULL"
    if "task_key" in columns and conn.execute("PRAGMA table_info(yahoo_tasks)").fetchone():
        task_status = """(SELECT t.status FROM yahoo_tasks t
                          WHERE t.run_id = yahoo_captures.run_id AND t.task_key = yahoo_captures.task_key)"""
    for obj in manifest["objects"]:
        capture_row = conn.execute(
            f"""SELECT run_id,id,dataset,scope_key,variant,http_status,fetched_at,query_json,{path_column},{task_status}
               FROM yahoo_captures WHERE run_id = ? AND id = ?""",
            (obj["runId"], obj["captureId"]),
        ).fetchone()
        if capture_row is None:
            raise ValueError(f"capture metadata missing: {obj['runId']}/{obj['captureId']}")
        status = int(capture_row[5] or 0)
        if status < 200 or status >= 300:
            continue
        if capture_row[2] == "chart" and capture_row[9] not in (None, "complete"):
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
            "path": str(capture_row[8]),
            "task_status": capture_row[9],
            "digest": obj["digest"],
        }
        dataset = capture["dataset"]
        if dataset == "chart":
            records.extend(_extract_chart(capture, body))
        elif dataset == "options":
            records.extend(_extract_options(capture, body))
        elif dataset in {"series", "statements"}:
            financials.extend(_extract_financials(capture, body))
        elif dataset in {"search", "news"}:
            records.extend(_extract_news(capture, body))
    records.extend(_financial_history(financials, manifest.get("versions", [])))
    records.extend(_members(conn, manifest["runIds"], manifest.get("members")))
    return records


def _parent_manifest(conn: sqlite3.Connection, parent_id: str, library_id: str) -> dict[str, Any]:
    row = conn.execute(
        "SELECT manifest_json,manifest_digest,root_path FROM yahoo_warehouse_manifests WHERE generation_id = ?",
        (parent_id,),
    ).fetchone()
    if row is None:
        raise ValueError("parent warehouse manifest missing")
    parent = json.loads(row[0])
    if (parent.get("id") != parent_id or parent.get("libraryId") != library_id
            or parent.get("rootPath") != row[2] or parent.get("schema") != 1):
        raise ValueError("parent warehouse manifest identity mismatch")
    lines = sorted(f"{p['dataset']}/{p['market']}/{p['period']}:{p['digest']}" for p in parent["partitions"])
    if parent["digest"] != row[1] or hashlib.sha256("\n".join(lines).encode()).hexdigest() != row[1]:
        raise ValueError("parent warehouse manifest digest mismatch")
    return parent


def _parent_bytes(parent: dict, part: dict, relative: Path) -> bytes:
    root = Path(parent["rootPath"]).resolve()
    path = root / relative
    if (part["format"] != "parquet" or part["relativePath"] != relative.as_posix()
            or path.resolve() != path or not path.is_file()):
        raise ValueError(f"parent partition unsafe or missing: {relative}")
    data = path.read_bytes()
    if len(data) != part["bytes"] or hashlib.sha256(data).hexdigest() != part["digest"]:
        raise ValueError(f"parent partition is corrupt: {relative}")
    return data


def _canonical(row: Any) -> str:
    return json.dumps(row, ensure_ascii=False, sort_keys=True, separators=(",", ":"), allow_nan=False)


def _replay_legacy(conn: sqlite3.Connection, parent: dict, extracted: list[dict]) -> set[str]:
    # Older builders fabricated OHLC values and treated capture time as
    # financial availability. Replay the frozen ancestry once, since these
    # fields cannot be repaired from the projected values alone.
    rebuild = set()
    for part in parent.get("partitions", []):
        dataset = part["dataset"]
        fields = json.loads(part["schema"])
        if dataset == "financials" and "validObservation" not in fields:
            rebuild.add(dataset)
        if dataset in {"daily", "intraday"} and "verified" not in fields and (
            dataset == "intraday" or "close_ms" in fields or "adjustment" in fields
        ):
            rebuild.update(("daily", "intraday"))
    if not rebuild:
        return rebuild
    visited, inputs = set(), set()
    while parent:
        if parent["id"] in visited:
            raise ValueError("cyclic warehouse ancestry")
        visited.add(parent["id"])
        input_id = parent["inputId"]
        if input_id not in inputs:
            frozen = open_input(conn, parent["libraryId"], input_id)
            extracted.extend(r for r in extract_records(conn, input_id, frozen) if r["dataset"] in rebuild)
            inputs.add(input_id)
        if not parent.get("parentId"):
            break
        parent = _parent_manifest(conn, parent["parentId"], parent["libraryId"])
    return rebuild


def _write_partitions(root: Path, parent: dict, extracted: list[dict], rebuild: set[str]) -> list[dict]:
    import pyarrow as pa
    import pyarrow.parquet as pq

    parents = {(p["dataset"], p["market"], p["period"]): p for p in parent.get("partitions", [])}
    if len(parents) != len(parent.get("partitions", [])):
        raise ValueError("duplicate parent partition")
    groups: dict[tuple[str, str, str], list[dict]] = {}
    for record in extracted:
        key = (record["dataset"], record["market"], record["period"])
        groups.setdefault(key, []).append(record["row"])
    partitions = []
    for key in sorted(groups.keys() | parents.keys()):
        dataset, market, period = key
        relative = Path("partitions") / _safe(dataset) / _safe(market) / f"{_safe(period)}.parquet"
        target = root / relative
        target.parent.mkdir(parents=True, exist_ok=True)
        part = parents.get(key)
        data = _parent_bytes(parent, part, relative) if part else None
        if dataset in rebuild:
            if key not in groups:
                continue
            part = data = None
        upgrade_daily = dataset == "daily" and part and "close_ms" not in json.loads(part["schema"])
        if key in groups or upgrade_daily:
            # Each input can cover only a subset of this business month. Keep
            # every observation, collapsing only exact replays of the same row.
            rows = groups.get(key, [])
            if data is not None:
                previous = pq.read_table(pa.BufferReader(data)).to_pylist()
                if upgrade_daily:
                    # Older builders classified weekly/monthly bars as daily
                    # and used UTC midnight as the close. Re-evaluate the
                    # archived trading date before combining schema versions.
                    previous = [row for row in previous if row.get("interval") == "1d"]
                    calendar = MARKET_CALENDARS.get(market)
                    for row in previous:
                        label = datetime.fromisoformat(row["date"]).replace(tzinfo=timezone.utc)
                        bounds = _daily_bounds(label, calendar, None)
                        row.update(_session_fields(*bounds, calendar, row.get("observedAt")))
                        # A calendar alone cannot establish the provenance
                        # of prices from a minimal legacy projection.
                        row.update(verified=False, availableAt=None, evidence="none")
                rows.extend(previous)
            if not rows:
                continue
            if dataset == "financials":
                _mark_conflicts(rows)
            unique = {_canonical(row): row for row in rows}
            ordered = sorted(unique)
            rows = [unique[k] for k in ordered]
            source_digest = hashlib.sha256(("[" + ",".join(ordered) + "]").encode()).hexdigest()
            if not part or part.get("sourceDigest") != source_digest:
                # Include fields added after an older parent was written.
                names = sorted({name for row in rows for name in row})
                table = pa.table({name: [row.get(name) for row in rows] for name in names})
                pq.write_table(table, target, compression="zstd")
                data = target.read_bytes()
                partitions.append({
                    "dataset": dataset, "market": market, "period": period, "rows": len(rows),
                    "bytes": len(data), "digest": hashlib.sha256(data).hexdigest(),
                    "format": "parquet", "relativePath": relative.as_posix(),
                    "schema": json.dumps({field.name: str(field.type) for field in table.schema}, sort_keys=True),
                    "sourceDigest": source_digest, "reused": False,
                })
                continue
        assert data is not None and part is not None
        target.write_bytes(data)
        partitions.append({**part, "reused": True})
    return partitions


def build(job_id: str, input_id: str, conn: sqlite3.Connection | None = None, parent_id: str | None = None) -> dict[str, Any]:
    """Merge frozen observations with a verified parent in a private staging directory."""
    _validate_job_id(job_id)
    if parent_id is not None:
        _validate_job_id(parent_id)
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
        parent = _parent_manifest(conn, parent_id, frozen["libraryId"]) if parent_id else {}
        extracted = extract_records(conn, input_id, frozen)
        rebuild = _replay_legacy(conn, parent, extracted)
        db_path = db_path or conn.execute("PRAGMA database_list").fetchone()[2]
        staging = _warehouse_root(str(db_path)) / ".staging"
        if staging.is_symlink() or staging.resolve() != staging:
            raise ValueError("unsafe warehouse staging directory")
        root = staging / job_id
        root.mkdir(mode=0o700, parents=True, exist_ok=False)
        owned = root.stat()
        try:
            partitions = _write_partitions(root, parent, extracted, rebuild)
            lines = sorted(f"{p['dataset']}/{p['market']}/{p['period']}:{p['digest']}" for p in partitions)
            manifest = {
                "id": job_id, "inputId": input_id, "libraryId": frozen["libraryId"],
                "through": frozen["through"], "parentId": parent_id, "schema": 1,
                "stagingRoot": str(root), "digest": hashlib.sha256("\n".join(lines).encode()).hexdigest(),
                "state": "staged", "partitions": partitions,
            }
            (root / "manifest.json").write_text(
                json.dumps(manifest, ensure_ascii=False, indent=2, sort_keys=True) + "\n", encoding="utf-8",
            )
            return manifest
        except BaseException:
            if root.resolve() == root and root.exists() and os.path.samestat(owned, root.stat()):
                shutil.rmtree(root)
            raise
    finally:
        if own_conn and conn is not None:
            conn.close()
