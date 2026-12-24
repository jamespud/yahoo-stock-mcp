from __future__ import annotations

from .yahoo_stock_adapter import eligible_at

__all__ = ["eligible_at", "YahooWarehouseAdapter"]


class YahooWarehouseAdapter:
    """Minimal adapter boundary for warehouse-backed read plans."""

    def eligible_at(self, row: dict, as_of_ms: int) -> int | None:
        return eligible_at(row, as_of_ms)
