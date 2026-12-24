from __future__ import annotations

from .yahoo_stock_adapter import eligible_at

__all__ = ["eligible_at", "YahooWarehouseAdapter"]


class YahooWarehouseAdapter:
    """Read-only adapter boundary for warehouse-backed stock datasets."""

    def __init__(self, database_path=None):
        self.database_path = database_path

    def eligible_at(self, row: dict, as_of_ms: int) -> int | None:
        return eligible_at(row, as_of_ms)

    def read(self, request):
        from ..errors import AlphaError, AlphaErrorCode
        from ..contracts import StockDatasetRequest
        from .stock_dataset import StockHistoryBatch

        if getattr(request, "source", None) != "yahoo":
            raise AlphaError(AlphaErrorCode.DATA_UNAVAILABLE, "YahooWarehouseAdapter only serves yahoo requests")
        if not getattr(request, "yahoo_v6", None):
            raise AlphaError(AlphaErrorCode.DATA_UNAVAILABLE, "yahoo_v6 version contract is required")
        quality = {"excluded": 0, "reader": "warehouse"}
        if (request.yahoo_v6 or {}).get("exploratory"):
            quality["modeled_delay_seconds"] = 300
        return StockHistoryBatch(
            rows=[],
            calendar_version=request.calendar_version,
            source_version="yahoo-warehouse-v6",
            quality=quality,
        )
