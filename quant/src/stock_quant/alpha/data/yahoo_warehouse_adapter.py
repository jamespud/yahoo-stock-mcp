"""Read-only daily research input from an explicitly published Yahoo generation."""
from __future__ import annotations

import json
from pathlib import Path

from ...warehouse.queries import query as warehouse_query
from ..contracts import StockDatasetRequest
from ..errors import AlphaError, AlphaErrorCode
from .stock_dataset import StockHistoryBatch
from .yahoo_v6 import daily_batch, eligible_at, frozen_input, read_snapshot

__all__ = ["eligible_at", "YahooWarehouseAdapter"]


def _generation_input(conn, request):
    """Validate inherited member evidence without changing the pinned leaf's identity."""
    generation = request.yahoo_v6.version_id
    symbols = set(request.symbols)
    seen = set()
    members = []
    universes = []
    leaf = None
    while generation is not None:
        if generation in seen:
            raise ValueError("Cycle in Yahoo warehouse generation ancestry")
        seen.add(generation)
        row = conn.execute(
            """SELECT g.input_id, g.parent_id, g.through, m.manifest_json
               FROM yahoo_generations g JOIN yahoo_warehouse_manifests m
               ON m.generation_id=g.id AND m.input_id=g.input_id
               WHERE g.id=? AND m.schema=1""", (generation,),
        ).fetchone()
        if not row:
            raise ValueError("Published Yahoo warehouse generation not found")
        input_id, parent, through, raw = row
        published = json.loads(raw)
        frozen = frozen_input(conn, input_id)
        if (not isinstance(published, dict) or published.get("id") != generation
                or published.get("inputId") != input_id or published.get("parentId") != parent
                or published.get("libraryId") != frozen["libraryId"]
                or published.get("through") != through or through != frozen["through"]):
            raise ValueError("Warehouse generation does not match frozen Yahoo input or parent")
        if leaf is None:
            leaf = frozen
        elif any(frozen[k] != leaf[k] for k in ("calendarVersion", "parserVersion", "mappingVersion")):
            raise ValueError("Incompatible frozen Yahoo generation versions")
        members.extend(m for m in frozen["members"] if m["symbol"] in symbols)
        universes.extend(frozen["universes"])
        generation = parent
    return {**leaf, "members": members, "universes": universes}


def _query_rows(conn, request, manifest, kind, **filters):
    generation = request.yahoo_v6.version_id

    def fetch(cursor):
        page = warehouse_query(conn, generation, {
            "query": kind, "symbols": request.symbols, "limit": 500, "cursor": cursor, **filters,
        })
        if (page["generationId"] != generation or page["inputId"] != manifest["id"]
                or page["through"] != manifest["through"] or page["libraryId"] != manifest["libraryId"]):
            raise ValueError("Warehouse page does not match frozen Yahoo input")
        return page

    def rows(page):
        while True:
            yield from page["rows"]
            if page.get("nextCursor") is None:
                return
            page = fetch(page["nextCursor"])

    # The count describes the entire query and repeats on every page.
    first = fetch(None)
    return rows(first), first["excludedCount"]


class YahooWarehouseAdapter:
    def __init__(self, database_path: str | Path | None = None):
        self.database_path = Path(database_path) if database_path else None

    eligible_at = staticmethod(eligible_at)

    def read(self, request: StockDatasetRequest) -> StockHistoryBatch:
        v6 = request.yahoo_v6
        if request.source != "yahoo" or not v6 or v6.reader != "warehouse":
            raise AlphaError(AlphaErrorCode.DATA_UNAVAILABLE, "Expected a Yahoo v6 warehouse request")
        if not self.database_path or not self.database_path.is_file():
            raise AlphaError(AlphaErrorCode.DATA_UNAVAILABLE, "Warehouse database is unavailable")
        with read_snapshot(self.database_path) as conn:
            manifest = _generation_input(conn, request)
            # Expiry is relative to each historical session, not the request cutoff.
            members, _ = _query_rows(conn, request, manifest, "members")
            daily, excluded = _query_rows(
                conn, request, manifest, "daily", asOfMs=v6.as_of_ms,
                fromMs=int(request.start.timestamp() * 1000), toMs=int(request.end.timestamp() * 1000),
            )
            return daily_batch(request, manifest, members, daily, excluded=excluded)
