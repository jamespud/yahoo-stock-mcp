"""Select native bars and compare intervals using only the pinned, ordered observations."""

import struct
from collections import OrderedDict
from dataclasses import dataclass
from itertools import groupby
from operator import itemgetter

KEY = ("market", "symbol", "timestampMs", "interval")
_PRICES = ("open", "high", "low", "close")
_NON_NULL = {*KEY, "observedAt", "verified", "regularSession", "closed", "comparisonEligible",
             "runId", "captureId"}
REQUIRED = {*_NON_NULL, *_PRICES, "volume", "currency", "exchange", "availableAt"}
REBUILD = "rebuild legacy intraday partitions for the bars view"
MINUTE = 60_000
LOOKAHEAD = 4 * MINUTE
GAP_LIMIT = 20
MAX_VOLUME = 2**53 - 1
_MAX_FLOAT32 = float.fromhex("0x1.fffffep+127")
_VALUES = (*_PRICES, "volume", "adjustedClose", "currency", "exchange", "adjustment", "source",
           "comparisonEligible")


@dataclass(slots=True)
class _Candidate:
    row: dict | None
    conflict: bool
    dispute: dict | None = None

    def resolve(self):
        # An edge key can be unrelated to every requested bar. Check ties
        # only when returning this key or consuming it as window evidence.
        if self.conflict:
            raise ValueError("conflicting intraday observations at the same observation time")
        return self.row


def _latest(history, as_of):
    winner = rank = None
    conflict = False
    for row in history:
        if not REQUIRED.issubset(row) or any(row[k] is None for k in _NON_NULL):
            raise ValueError(REBUILD)
        if (row["verified"] is not True or row["closed"] is not True or row["regularSession"] is not True
                or row.get("conflicted") or row.get("evidence", "observed") != "observed"):
            continue
        observed, available = row["observedAt"], row["availableAt"]
        if available is None or (as_of is not None and max(observed, available) > as_of):
            continue
        if row["timestampMs"] > observed or (row.get("close_ms") or 0) > observed:
            continue
        if winner is None or observed > winner["observedAt"]:
            conflict = False
        elif observed < winner["observedAt"]:
            continue
        elif any(row.get(k) != winner.get(k) for k in _VALUES):
            conflict = True
        # Capture identifiers only break ties between identical business values.
        order = (observed, available, row.get("runId") or "", row.get("captureId") or "")
        if winner is None or order > rank:
            winner, rank = row, order
    return _Candidate(winner, conflict)


def _comparable(row):
    volume = row.get("volume")
    return (row["comparisonEligible"] is True and bool(row["currency"]) and row["exchange"] is not None
            and row.get("source", "yahoo") == "yahoo"
            and row.get("adjustment", "price_return_unadjusted") == "price_return_unadjusted"
            and all(type(row.get(k)) in (float, int) and 0 < row[k] <= _MAX_FLOAT32
                    for k in _PRICES)
            and type(volume) in (float, int) and 0 <= volume <= MAX_VOLUME and int(volume) == volume)


def _quality(five, minutes):
    effective = int(max(five["observedAt"], five["availableAt"]))
    if not _comparable(five) or not all(minutes):
        return {"qualityStatus": "unconfirmed", "qualityEffectiveAt": effective, "differenceFields": []}

    if (any(not _comparable(m) or m["currency"] != five["currency"]
            or m.get("exchange") != five.get("exchange") for m in minutes)
            or (volume := sum(int(m["volume"]) for m in minutes)) > MAX_VOLUME):
        return {"qualityStatus": "unconfirmed", "qualityEffectiveAt": effective, "differenceFields": []}

    effective = int(max(effective, *(max(m["observedAt"], m["availableAt"]) for m in minutes)))
    aggregate = {
        "open": minutes[0]["open"], "high": max(m["high"] for m in minutes),
        "low": min(m["low"] for m in minutes), "close": minutes[-1]["close"],
    }
    # Compare Yahoo's single-precision prices, with no epsilon on share counts.
    differences = [k for k in _PRICES if struct.pack("!f", five[k]) != struct.pack("!f", aggregate[k])]
    if five["volume"] != volume:
        differences.append("volume")
    return {
        "qualityStatus": "disputed" if differences else "consistent",
        "qualityEffectiveAt": effective,
        "differenceFields": differences,
        "minuteEvidence": [{k: m.get(k) for k in ("timestampMs", "observedAt", "availableAt", "runId", "captureId")}
                           for m in minutes],
    }


def _assess(window, start, in_range, risk):
    five = window[start].get("5m")
    if not five or not five.row:
        return
    stamps = [start + i * MINUTE for i in range(5)]
    minutes = [window.get(t, {}).get("1m") for t in stamps]
    requested = [m for t, m in zip(stamps, minutes) if in_range(t) and m and m.row]
    # A hidden native start matters only through a requested minute.
    hidden = not in_range(start)
    if hidden and not any(_comparable(m.resolve()) for m in requested):
        return
    row = five.resolve()
    if hidden and not _comparable(row):
        return
    quality = _quality(row, [m.resolve() if m else None for m in minutes])
    row.update(quality)
    if quality["qualityStatus"] != "disputed" or not requested:
        return

    detail = {k: row[k] for k in ("market", "symbol", "differenceFields", "qualityEffectiveAt",
                                  "runId", "captureId")}
    detail["windowStartMs"] = int(start)
    risk["windowCount"] += 1
    if len(risk["windows"]) < GAP_LIMIT:
        risk["windows"].append(detail)
    else:
        risk["truncated"] = True
    for minute in requested:
        # Overlapping native windows count separately. A minute keeps the
        # earliest marker and contributes only once when its key is emitted.
        if minute.dispute is None:
            minute.dispute = detail


def _selected(rows, request, risk):
    """Assess native starts in key order, before emitting even the first minute."""
    begin, end = request.get("fromMs"), request.get("toMs")

    def in_range(t):
        return (begin is None or t >= begin) and (end is None or t < end)

    for _, instrument in groupby(rows, itemgetter("market", "symbol")):
        window = OrderedDict()

        def emit_first():
            start = next(iter(window))
            _assess(window, start, in_range, risk)
            _, bars = window.popitem(last=False)
            if in_range(start):
                for candidate in bars.values():
                    yield candidate.resolve(), candidate.dispute

        for stamp, batch in groupby(instrument, itemgetter("timestampMs")):
            while window and next(iter(window)) + LOOKAHEAD < stamp:
                yield from emit_first()
            window[stamp] = {interval: _latest(history, request.get("asOfMs"))
                             for interval, history in groupby(batch, itemgetter("interval"))}
        while window and (end is None or next(iter(window)) < end):
            yield from emit_first()


def bar_page(rows, request, limit, cursor):
    """Scan all keys for conflicts and totals, retaining only the requested page."""
    page, gaps, quality_gaps = [], [], []
    total = excluded = gap_count = 0
    risk = dict(affectedCount=0, windowCount=0, excludedCount=0, windows=[], truncated=False)
    for row, dispute in _selected(rows, request, risk):
        if row is None:
            excluded += 1
            continue
        status = row.get("qualityStatus") if row["interval"] == "5m" else None
        if dispute:
            risk["affectedCount"] += 1
            row["disputedWindowStartMs"] = dispute["windowStartMs"]
            if request.get("excludeDisputedMinutes"):
                risk["excludedCount"] += 1
                status = "disputed"
                row.update(qualityStatus=status, differenceFields=dispute["differenceFields"],
                           qualityEffectiveAt=dispute["qualityEffectiveAt"])
        if status == "disputed" or (status == "unconfirmed" and request.get("requireCorroboration")):
            gap_count += 1
            if gap_count <= GAP_LIMIT:
                quality_gaps.append({k: row[k] for k in (
                    *KEY, "currency", "exchange", "observedAt", "availableAt", "runId", "captureId",
                    "qualityStatus", "qualityEffectiveAt", "differenceFields", "minuteEvidence",
                    "disputedWindowStartMs",
                ) if k in row})
            reason = f"intraday-{row['interval']}-{status}"
            if reason not in gaps:
                gaps.append(reason)
            continue
        if cursor <= total < cursor + limit:
            page.append(row)
        total += 1
    if excluded:
        gaps.append("strict-as-of-excluded")
    return {
        "view": "bars", "rows": page, "gaps": gaps, "qualityGaps": quality_gaps, "minuteRisk": risk,
        "qualityGapCount": gap_count, "qualityGapsTruncated": gap_count > GAP_LIMIT,
        "excludedCount": excluded + gap_count,
        "missingCount": max(gap_count, (request.get("expectedCount") or 0) - total),
    }, total
