from __future__ import annotations

import json
import sqlite3
from typing import Any

QUERY_DATASETS = {
    "members": "members",
    "daily": "daily",
    "financials": "financials",
    "options": "options",
}
ALLOWED_KEYS = {"query", "kind", "dataset", "market", "fromMs", "toMs", "asOfMs", "symbols", "cursor", "limit"}


def _row_matches(kind: str, row: dict[str, Any], request: dict[str, Any]) -> bool:
    symbols = request.get("symbols")
    if symbols and str(row.get("symbol", "")).upper() not in {str(s).upper() for s in symbols}:
        return False
    available_at = row.get("availableAt")
    if request.get("asOfMs") is not None and available_at is not None and int(available_at) > int(request["asOfMs"]):
        return False
    if kind == "daily" and row.get("closed") is False:
        return False
    if kind == "financials" and (row.get("verified") is False or row.get("conflicted") is True):
        return False
    if kind == "members":
        valid_until = row.get("validUntil")
        if request.get("asOfMs") is not None and valid_until is not None and int(valid_until) <= int(request["asOfMs"]):
            return False
    return True


def query(db: sqlite3.Connection, generation_id: str, request: dict[str, Any]) -> dict[str, Any]:
    if not isinstance(request, dict):
        raise ValueError("request must be an object")
    unknown = set(request) - ALLOWED_KEYS
    if unknown:
        raise ValueError(f"unsupported request fields: {sorted(unknown)}")
    kind = request.get("query") or request.get("kind") or request.get("dataset")
    if kind not in QUERY_DATASETS:
        raise ValueError("query must be one of members, daily, financials, options")
    gen = db.execute("SELECT id, through FROM yahoo_generations WHERE id = ?", (generation_id,)).fetchone()
    if gen is None:
        raise ValueError(f"generation not found: {generation_id}")
    limit = int(request.get("limit", 500))
    if limit < 1 or limit > 500:
        raise ValueError("limit must be between 1 and 500")
    offset = int(request.get("cursor") or 0)
    if offset < 0:
        raise ValueError("cursor must be non-negative")
    rows = db.execute(
        "SELECT row_json FROM yahoo_partition_rows WHERE generation_id = ? AND dataset = ? ORDER BY row_key",
        (generation_id, QUERY_DATASETS[kind]),
    ).fetchall()
    decoded: list[dict[str, Any]] = []
    for row in rows:
        value = json.loads(row[0])
        if _row_matches(kind, value, request):
            decoded.append(value)
    page = decoded[offset: offset + limit]
    next_cursor = str(offset + len(page)) if offset + len(page) < len(decoded) else None
    gaps: list[str] = []
    if kind == "daily" and not page:
        gaps.append("open_session")
    missing = 0
    expected = request.get("expectedCount")
    if expected is not None:
        missing = max(0, int(expected) - len(decoded))
    return {
        "generationId": generation_id,
        "through": int(gen[1]),
        "rows": page,
        "gaps": gaps,
        "missingCount": missing,
        "sourceVersions": ["2026-12-24.v1"],
        "nextCursor": next_cursor,
    }
