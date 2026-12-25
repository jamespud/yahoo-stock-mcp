"""Point-in-time checks shared by the frozen Yahoo input and Parquet readers."""
from __future__ import annotations

import sqlite3
from bisect import bisect_right
from collections import defaultdict
from contextlib import closing, contextmanager
from datetime import datetime, timezone
from itertools import accumulate
from pathlib import Path
from typing import Iterable, Iterator

from ...calendar import XNYS_DAILY_BOUNDS_VERSION, CalendarShardManifest, generate_long_calendar
from ...warehouse.inputs import open_input, read_input_manifest
from ...warehouse.queries import check_daily_observation
from ..contracts import StockDatasetRequest
from ..errors import AlphaError, AlphaErrorCode
from .exchange_mapping import build_exchange_mapping
from .partitions import StockBarRow
from .stock_dataset import StockHistoryBatch


def _millis(value) -> bool:
    return type(value) is int and value >= 0


def _valid(row: dict) -> bool:
    flags = row.get("flags") or []
    return (row.get("verified", True) is True and row.get("revisionVerified", True) is True
            and row.get("calendarVerified", True) is True and not row.get("conflicted")
            and isinstance(flags, list)
            and "conflict" not in flags and "unverified" not in flags)


def eligible_at(row: dict, as_of_ms: int) -> int | None:
    """Use the latest of actual observation, availability and revision visibility."""
    close = row.get("close_ms")
    observed = row.get("observedAt")
    available = row.get("availableAt", row.get("available_at_ms"))
    if (row.get("closed") is not True or row.get("evidence") != "observed" or not _valid(row)
            or not all(_millis(t) for t in (close, observed, available, as_of_ms))):
        return None
    if not close <= observed <= as_of_ms or not close <= available <= as_of_ms:
        return None
    stamp = row.get("timestampMs")
    if stamp is not None and (not _millis(stamp) or stamp > observed):
        return None
    revision = row.get("revisionAt")
    if revision is not None and (not _millis(revision) or revision > as_of_ms):
        return None
    since, until = row.get("validFrom", 0), row.get("validUntil")
    if not _millis(since) or since > as_of_ms:
        return None
    if until is not None and (not _millis(until) or until <= as_of_ms):
        return None
    return max(observed, available, revision or 0, since)


@contextmanager
def read_snapshot(path: Path) -> Iterator[sqlite3.Connection]:
    """Pin the manifest and every page of both queries to one SQLite snapshot."""
    try:
        with closing(sqlite3.connect(path.resolve().as_uri() + "?mode=ro", uri=True)) as conn:
            conn.execute("BEGIN")
            yield conn
    except (sqlite3.Error, ValueError, OSError, KeyError, TypeError, OverflowError) as error:
        raise AlphaError(AlphaErrorCode.DATA_UNAVAILABLE, str(error)) from error


def frozen_input(conn: sqlite3.Connection, input_id: str, *, extracting: bool = False) -> dict:
    library = conn.execute("SELECT library_id FROM yahoo_library WHERE id=1").fetchone()
    if not library or not library[0]:
        raise ValueError("Missing Yahoo library identity")
    manifest = (read_input_manifest if extracting else open_input)(conn, library[0], input_id)
    if not manifest["calendarVersion"].strip() or manifest["calendarVersion"].lower() in {"unknown", "none"}:
        raise ValueError("Missing frozen calendar version")
    runs = set(manifest["runIds"])
    if any(obj["seq"] > manifest["through"] or obj["runId"] not in runs
           for obj in manifest["objects"]):
        raise ValueError("Object outside frozen input")
    return manifest


def _member_key(row):
    return tuple(row.get(field) for field in ("symbol", "market", "id", "versionId"))


def _members(request, manifest, published):
    """A generation must carry the same identities and intervals as its frozen input."""
    symbols = set(request.symbols)
    frozen = {}
    for ref in manifest["members"]:
        if ref["symbol"] in symbols and frozen.setdefault(_member_key(ref), ref) != ref:
            raise ValueError("Conflicting frozen Yahoo member version")
    by_symbol = defaultdict(list)
    for member in published:
        if member["symbol"] not in symbols:
            continue
        ref = frozen.pop(_member_key(member), None)
        fields = ("exchange", "asset", "firstSeen", "validUntil", "observedAt", "availableAt")
        if ref is None or any(member.get(k) != ref.get(k) for k in fields):
            raise ValueError("Member identity differs from frozen input")
        if (not all(_member_key(ref)) or ref["asset"] != "EQUITY" or not ref["exchange"]
                or member.get("source") != "yahoo" or member.get("evidence") != "observed"
                or not _valid(ref) or not _valid(member)):
            continue
        times = [ref["firstSeen"], ref.get("observedAt"), ref.get("availableAt")]
        until = ref["validUntil"]
        if not all(_millis(t) for t in times) or (until is not None and not _millis(until)):
            continue
        if max(times) <= request.yahoo_v6.as_of_ms:
            by_symbol[ref["symbol"]].append((max(times), ref))
    if frozen:
        raise ValueError("Missing frozen members in generation")
    return by_symbol


def _calendar(request, members, manifest):
    mappings = {}
    bounds = request.calendar_version == XNYS_DAILY_BOUNDS_VERSION
    dates = dict(start_date=request.start.date(), end_date=request.end.date(), xnys_daily_bounds=bounds)
    for symbol, versions in members.items():
        identities = {(m["market"], m["id"], m["exchange"]) for _, m in versions}
        if len(identities) != 1:
            raise ValueError("Ambiguous historical member identity")
        mapping = build_exchange_mapping(symbol, versions[0][1]["exchange"], **dates)
        if mapping["calendar_mapping_status"] not in {"VERIFIED", "PROXY_ONLY"}:
            raise ValueError("Missing exchange calendar for Yahoo member")
        mappings[symbol] = mapping
    names = {m["calendar_name"] for m in mappings.values()}
    if len(names) != 1:
        raise ValueError("Yahoo v6 requires a single evidenced trading calendar")
    name = names.pop()
    calendar = generate_long_calendar(calendar_name=name, exchange=name, **dates)
    if any(m["calendar_version"] != calendar.version for m in mappings.values()):
        raise ValueError("Yahoo member calendar version mismatch")
    if request.calendar_version not in {"caller-supplied", manifest["calendarVersion"], calendar.version,
                                        XNYS_DAILY_BOUNDS_VERSION}:
        raise ValueError("Requested calendar version mismatch")
    return calendar, mappings


def _matches_session(row, session, name, zone):
    if not session or row.get("calendar") != name or row.get("timezone") != zone:
        return False
    try:
        start = datetime.fromisoformat(row.get("startAt"))
        end = datetime.fromisoformat(row.get("endAt"))
    except (TypeError, ValueError):
        return False
    return (start == session.intervals[0].start and end == session.intervals[-1].end
            and row.get("close_ms") == int(end.timestamp() * 1000))


def daily_batch(request: StockDatasetRequest, manifest: dict, members: Iterable[dict],
                daily: Iterable[dict], *, excluded: int = 0) -> StockHistoryBatch:
    v6 = request.yahoo_v6
    by_symbol = _members(request, manifest, members)
    boundaries = defaultdict(set)
    for cut in manifest.get("universes", []):
        visible = max(cut["observedAt"], cut["availableAt"])
        boundaries[cut["market"]].add((visible, (cut["observedAt"], cut["versionId"])))
    # Availability gates visibility. An older snapshot arriving late cannot
    # supersede a newer observation or exclude its own listings.
    timelines = {}
    for market, cuts in boundaries.items():
        times, ranks = zip(*sorted(cuts))
        timelines[market] = times, list(accumulate(ranks, max))
    calendar, mappings = _calendar(request, by_symbol, manifest)
    timezone_name = calendar.shards[0].timezone if isinstance(calendar, CalendarShardManifest) else calendar.timezone
    sessions = {s.date.isoformat(): s for s in calendar.sessions}
    start, end = int(request.start.timestamp() * 1000), int(request.end.timestamp() * 1000)
    symbols = set(request.symbols)
    delay_seconds = 300 if request.availability_policy == "modeled_bar_end_plus_delay" else None
    selected = {}
    observations = {}
    for row in daily:
        symbol = row["symbol"]
        stamp = row.get("timestampMs")
        if symbol not in symbols or (_millis(stamp) and not start <= stamp < end):
            continue
        session = sessions.get(row.get("date"))
        if (row.get("interval") != "1d" or not _millis(stamp) or stamp > v6.as_of_ms
                or not _matches_session(row, session, calendar.calendar_name, timezone_name)
                or datetime.fromtimestamp(stamp / 1000, timezone.utc).date() != session.date):
            excluded += 1
            continue
        close = session.intervals[-1].end
        close_ms = row["close_ms"]
        available = eligible_at(row, v6.as_of_ms)
        if available is None:
            excluded += 1
            continue
        # Expiry ends the latest known state. It never restores a superseded listing.
        member = max(
            (m for since, m in by_symbol.get(symbol, ()) if since <= close_ms),
            key=lambda m: (m["observedAt"], m["versionId"]), default=None,
        )
        if member is None or (member["validUntil"] is not None and close_ms >= member["validUntil"]):
            excluded += 1
            continue
        # A later complete directory can remove a listing without an explicit expiry.
        times, ranks = timelines.get(member["market"], ((), ()))
        pos = bisect_right(times, close_ms)
        if pos and (member["observedAt"], member["versionId"]) < ranks[pos - 1]:
            excluded += 1
            continue
        if (row.get("source") != "yahoo" or row.get("market") != member["market"]
                or row.get("memberVersion", member["versionId"]) != member["versionId"]):
            raise ValueError("Yahoo daily bar identity does not match membership")
        if delay_seconds is not None:
            available = max(available, close_ms + delay_seconds * 1000)
            if available > v6.as_of_ms:
                excluded += 1
                continue
        check_daily_observation(observations, row)
        bar = StockBarRow(
            instrument_id=symbol, start_at=session.intervals[0].start, end_at=close,
            available_at=datetime.fromtimestamp(available / 1000, timezone.utc),
            open=row["open"], high=row["high"], low=row["low"], close=row["close"],
            volume=row.get("volume"), adjustment=row["adjustment"], currency=row["currency"],
            source=row["source"], source_version=row["sourceVersion"],
        )
        key = symbol, session.date
        rank = row["observedAt"], row.get("availableAt", available)
        if key in selected:
            excluded += 1
            if selected[key][2] >= rank:
                continue
        selected[key] = bar, member["versionId"], rank
    if not selected:
        raise ValueError("No eligible Yahoo daily bars at requested as-of time")
    rows = [selected[key][0] for key in sorted(selected)]
    versions = {bar.source_version for bar in rows}
    if len(versions) != 1:
        raise ValueError("Mixed Yahoo source versions")
    return StockHistoryBatch(
        rows=rows, source_version=versions.pop(), calendar_version=calendar.version, calendar_id=calendar.id,
        calendar_session_dates=[s.date for s in sessions.values()], exchange_mappings=mappings,
        quality={
            "reader": "warehouse-duckdb" if v6.reader == "warehouse" else "sqlite",
            "version_id": v6.version_id, "as_of_ms": v6.as_of_ms, "excluded": excluded,
            "input_id": manifest["id"], "library_id": manifest["libraryId"], "through": manifest["through"],
            "member_versions": sorted({version for _, version, _ in selected.values()}),
            "frozen_calendar_version": manifest["calendarVersion"], "timezone": timezone_name,
            "calendar_provider": calendar.provider, "calendar_provider_version": calendar.provider_version,
            "calendar_shards": list(calendar.long_calendar_shards),
            "price_basis_declared": request.price_basis, "price_basis_unverified": True,
            "price_attestation_status": "BLOCKED", "execution_validity_status": "BLOCKED",
            "corporate_action_coverage_status": "UNVERIFIED",
            **({"exploratory": True} if v6.exploratory else {}),
            **({"modeled_delay_seconds": delay_seconds} if delay_seconds is not None else {}),
        },
    )
