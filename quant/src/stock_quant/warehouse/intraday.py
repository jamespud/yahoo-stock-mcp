"""Select native bars and compare intervals using only the pinned, ordered observations."""

import struct
from collections import OrderedDict
from itertools import groupby
from operator import itemgetter

KEY = ("market", "symbol", "timestampMs", "interval")
REQUIRED = {*KEY, "observedAt", "availableAt", "verified", "regularSession", "closed"}
REBUILD = "rebuild legacy intraday partitions for the bars view"
MINUTE = 60_000
LOOKAHEAD = 4 * MINUTE
GAP_LIMIT = 20
MAX_VOLUME = 2**53 - 1
_MAX_FLOAT32 = float.fromhex("0x1.fffffep+127")
_NON_NULL = REQUIRED - {"availableAt"}
_PRICES = ("open", "high", "low", "close")
_VALUES = (*_PRICES, "volume", "adjustedClose", "currency", "exchange", "adjustment", "source",
           "comparisonEligible")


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
    if conflict:
        raise ValueError("conflicting intraday observations at the same observation time")
    return winner


def _comparable(row):
    volume = row.get("volume")
    return (row.get("comparisonEligible") is True and bool(row.get("currency"))
            and row.get("adjustment", "price_return_unadjusted") == "price_return_unadjusted"
            and all(type(row.get(k)) in (float, int) and 0 < row[k] <= _MAX_FLOAT32
                    for k in _PRICES)
            and type(volume) in (float, int) and 0 <= volume <= MAX_VOLUME and int(volume) == volume)


def _quality(five, window):
    start = five["timestampMs"]
    minutes = [window.get(start + i * MINUTE, {}).get("1m") for i in range(5)]
    effective = max(five["observedAt"], five["availableAt"])
    if not _comparable(five) or not all(minutes):
        return {"qualityStatus": "unconfirmed", "qualityEffectiveAt": effective, "differenceFields": []}

    if (any(not _comparable(m) or m["currency"] != five["currency"]
            or m.get("exchange") != five.get("exchange") for m in minutes)
            or (volume := sum(int(m["volume"]) for m in minutes)) > MAX_VOLUME):
        return {"qualityStatus": "unconfirmed", "qualityEffectiveAt": effective, "differenceFields": []}

    effective = max(effective, *(max(m["observedAt"], m["availableAt"]) for m in minutes))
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


def _selected(rows, request):
    """Keep four minutes of lookahead per instrument, even across page and partition boundaries."""
    end = request.get("toMs")
    for _, instrument in groupby(rows, itemgetter("market", "symbol")):
        window = OrderedDict()

        def emit_first():
            _, bars = next(iter(window.items()))
            for interval, row in bars.items():
                if row and interval == "5m":
                    row.update(_quality(row, window))
                yield row
            window.popitem(last=False)

        for stamp, batch in groupby(instrument, itemgetter("timestampMs")):
            while window and next(iter(window)) + LOOKAHEAD < stamp:
                yield from emit_first()
            if end is not None and stamp >= end:
                # Only consume out-of-range minutes actually needed by a visible 5m.
                if not any(bars.get("5m") and (stamp - t) % MINUTE == 0 for t, bars in window.items()):
                    continue
            window[stamp] = {interval: _latest(history, request.get("asOfMs"))
                             for interval, history in groupby(batch, itemgetter("interval"))}
        while window and (end is None or next(iter(window)) < end):
            yield from emit_first()


def bar_page(rows, request, limit, cursor):
    """Scan all keys for conflicts and totals, retaining only the requested page."""
    page, gaps, quality_gaps = [], [], []
    total = excluded = gap_count = 0
    for row in _selected(rows, request):
        if row is None:
            excluded += 1
            continue
        status = row.get("qualityStatus") if row["interval"] == "5m" else None
        if status == "disputed" or (status == "unconfirmed" and request.get("requireCorroboration")):
            gap_count += 1
            if gap_count <= GAP_LIMIT:
                quality_gaps.append({k: row[k] for k in (
                    *KEY, "currency", "exchange", "observedAt", "availableAt", "runId", "captureId",
                    "qualityStatus", "qualityEffectiveAt", "differenceFields", "minuteEvidence",
                ) if k in row})
            reason = f"intraday-5m-{status}"
            if reason not in gaps:
                gaps.append(reason)
            continue
        if cursor <= total < cursor + limit:
            page.append(row)
        total += 1
    if excluded:
        gaps.append("strict-as-of-excluded")
    return {
        "view": "bars", "rows": page, "gaps": gaps, "qualityGaps": quality_gaps,
        "qualityGapCount": gap_count, "qualityGapsTruncated": gap_count > GAP_LIMIT,
        "excludedCount": excluded + gap_count,
        "missingCount": max(gap_count, (request.get("expectedCount") or 0) - total),
    }, total
