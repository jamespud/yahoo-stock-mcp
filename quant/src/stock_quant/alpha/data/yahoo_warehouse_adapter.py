from __future__ import annotations

import sqlite3
from datetime import datetime, timezone
from pathlib import Path

from ...warehouse.queries import query as warehouse_query
from .yahoo_stock_adapter import eligible_at

__all__ = ["eligible_at", "YahooWarehouseAdapter"]


class YahooWarehouseAdapter:
    """Read-only adapter over immutable v6 warehouse generation partitions."""

    def __init__(self, database_path: str | Path | None = None):
        self.database_path = Path(database_path) if database_path else None

    def eligible_at(self, row: dict, as_of_ms: int) -> int | None:
        return eligible_at(row, as_of_ms)

    def read(self, request):
        from ..errors import AlphaError, AlphaErrorCode
        from .partitions import StockBarRow
        from .stock_dataset import StockHistoryBatch

        if getattr(request, "source", None) != "yahoo":
            raise AlphaError(AlphaErrorCode.DATA_UNAVAILABLE, "YahooWarehouseAdapter only serves yahoo requests")
        v6 = getattr(request, "yahoo_v6", None)
        v6_data = v6.model_dump() if hasattr(v6, "model_dump") else v6
        if not v6_data or not v6_data.get("version_id"):
            raise AlphaError(AlphaErrorCode.DATA_UNAVAILABLE, "yahoo_v6 version contract is required")
        if v6_data.get("reader", "warehouse") != "warehouse":
            raise AlphaError(AlphaErrorCode.DATA_UNAVAILABLE, "YahooWarehouseAdapter requires reader=warehouse")
        if not self.database_path or not self.database_path.is_file():
            raise AlphaError(AlphaErrorCode.DATA_UNAVAILABLE, "Warehouse database is unavailable")
        version_id = str(v6_data["version_id"])
        as_of_ms = int(v6_data.get("as_of_ms") or request.end.timestamp() * 1000)
        start_ms = int(request.start.timestamp() * 1000)
        end_ms = int(request.end.timestamp() * 1000)
        symbols = [str(symbol).upper() for symbol in request.symbols]
        conn = sqlite3.connect(f"file:{self.database_path}?mode=ro", uri=True)
        records: list[dict] = []
        excluded = 0
        try:
            cursor: int | str | None = 0
            while cursor is not None:
                page = warehouse_query(
                    conn,
                    version_id,
                    {
                        "query": "daily",
                        "symbols": symbols,
                        "fromMs": start_ms,
                        "toMs": end_ms,
                        "asOfMs": as_of_ms,
                        "cursor": cursor,
                        "limit": 500,
                    },
                )
                records.extend(page.get("rows", []))
                excluded += int(page.get("excludedCount", 0))
                next_cursor = page.get("nextCursor")
                cursor = next_cursor if next_cursor is not None else None
        except ValueError as exc:
            raise AlphaError(AlphaErrorCode.DATA_UNAVAILABLE, str(exc)) from exc
        finally:
            conn.close()

        rows: list[StockBarRow] = []
        for raw in records:
            symbol = str(raw.get("symbol", "")).upper()
            if symbol not in symbols:
                continue
            if eligible_at(raw, as_of_ms) is None:
                excluded += 1
                continue
            close = raw.get("close")
            if not isinstance(close, (int, float)) or close <= 0:
                excluded += 1
                continue
            day = str(raw.get("date") or raw.get("trade_date") or "")
            start_at = raw.get("startAt") or raw.get("start_at")
            end_at = raw.get("endAt") or raw.get("end_at")
            if not start_at or not end_at:
                if not day:
                    excluded += 1
                    continue
                start_at = day + "T00:00:00+00:00"
                end_at = day + "T23:59:59+00:00"
            available_at = datetime.fromtimestamp(int(raw["availableAt"]) / 1000, tz=timezone.utc).isoformat()
            rows.append(
                StockBarRow(
                    instrument_id=symbol,
                    start_at=start_at,
                    end_at=end_at,
                    available_at=available_at,
                    open=float(raw.get("open", close)),
                    high=float(raw.get("high", close)),
                    low=float(raw.get("low", close)),
                    close=float(close),
                    volume=raw.get("volume"),
                    adjustment=str(raw.get("adjustment", "unknown")),
                    source=str(raw.get("source", "yahoo")),
                    source_version=str(raw.get("sourceVersion", "yahoo-warehouse-v6")),
                    currency=str(raw.get("currency", "USD")),
                )
            )
        quality = {"excluded": excluded, "reader": "warehouse-duckdb"}
        if v6_data.get("exploratory"):
            quality["modeled_delay_seconds"] = 300
        return StockHistoryBatch(
            rows=rows,
            calendar_version=request.calendar_version,
            source_version="yahoo-warehouse-v6",
            quality=quality,
        )
