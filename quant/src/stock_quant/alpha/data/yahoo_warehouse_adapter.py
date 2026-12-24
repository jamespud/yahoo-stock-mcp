from __future__ import annotations

import json
import sqlite3
from datetime import datetime, timezone
from pathlib import Path

from .yahoo_stock_adapter import eligible_at

__all__ = ["eligible_at", "YahooWarehouseAdapter"]


def _ms(value: object) -> int | None:
    if isinstance(value, (int, float)):
        return int(value)
    if isinstance(value, str) and value:
        try:
            return int(datetime.fromisoformat(value.replace("Z", "+00:00")).timestamp() * 1000)
        except ValueError:
            return None
    return None


class YahooWarehouseAdapter:
    """Read-only adapter over immutable v6 warehouse generation partitions."""

    def __init__(self, database_path: str | Path | None = None):
        self.database_path = Path(database_path) if database_path else None

    def eligible_at(self, row: dict, as_of_ms: int) -> int | None:
        return eligible_at(row, as_of_ms)

    def read(self, request):
        from ..contracts import StockDatasetRequest
        from ..errors import AlphaError, AlphaErrorCode
        from .partitions import StockBarRow
        from .stock_dataset import StockHistoryBatch

        if getattr(request, "source", None) != "yahoo":
            raise AlphaError(AlphaErrorCode.DATA_UNAVAILABLE, "YahooWarehouseAdapter only serves yahoo requests")
        v6 = getattr(request, "yahoo_v6", None)
        if not v6 or not v6.get("version_id"):
            raise AlphaError(AlphaErrorCode.DATA_UNAVAILABLE, "yahoo_v6 version contract is required")
        if not self.database_path or not self.database_path.is_file():
            raise AlphaError(AlphaErrorCode.DATA_UNAVAILABLE, "Warehouse database is unavailable")
        version_id = str(v6["version_id"])
        as_of_ms = int(v6.get("as_of_ms") or request.end.timestamp() * 1000)
        conn = sqlite3.connect(f"file:{self.database_path}?mode=ro", uri=True)
        conn.row_factory = sqlite3.Row
        try:
            generation = conn.execute("SELECT id FROM yahoo_generations WHERE id = ?", (version_id,)).fetchone()
            if generation is None:
                raise AlphaError(AlphaErrorCode.DATA_UNAVAILABLE, f"generation not found: {version_id}")
            records = conn.execute(
                "SELECT row_json FROM yahoo_partition_rows WHERE generation_id = ? AND dataset = 'daily' ORDER BY row_key",
                (version_id,),
            ).fetchall()
        finally:
            conn.close()

        symbols = {symbol.upper() for symbol in request.symbols}
        start_ms = int(request.start.timestamp() * 1000)
        end_ms = int(request.end.timestamp() * 1000)
        rows: list[StockBarRow] = []
        excluded = 0
        for record in records:
            raw = json.loads(record[0])
            symbol = str(raw.get("symbol", "")).upper()
            if symbol not in symbols:
                continue
            date = str(raw.get("date") or raw.get("trade_date") or "")
            day = int(datetime.fromisoformat(date).replace(tzinfo=timezone.utc).timestamp() * 1000) if date else None
            if day is None or day < start_ms or day >= end_ms:
                continue
            if eligible_at(raw, as_of_ms) is None:
                excluded += 1
                continue
            close = raw.get("close")
            if not isinstance(close, (int, float)) or close <= 0:
                excluded += 1
                continue
            start_at = raw.get("start_at")
            end_at = raw.get("end_at")
            available_at = raw.get("available_at")
            if not start_at or not end_at or not available_at:
                start_at = datetime.fromtimestamp((day - 3_600_000) / 1000, tz=timezone.utc).isoformat()
                end_at = datetime.fromtimestamp(day / 1000, tz=timezone.utc).isoformat()
                available_at = datetime.fromtimestamp(int(raw.get("availableAt", as_of_ms)) / 1000, tz=timezone.utc).isoformat()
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
                    source_version=str(raw.get("source_version", "yahoo-warehouse-v6")),
                    currency=str(raw.get("currency", "USD")),
                )
            )
        quality = {"excluded": excluded, "reader": "warehouse"}
        if v6.get("exploratory"):
            quality["modeled_delay_seconds"] = 300
        return StockHistoryBatch(
            rows=rows,
            calendar_version=request.calendar_version,
            source_version="yahoo-warehouse-v6",
            quality=quality,
        )
