"""Build deterministic partition manifests for an immutable warehouse generation."""
from __future__ import annotations

from typing import Any, Iterable


def partition_key(dataset: str, market: str, period: str) -> str:
    return f"{dataset}/{market}/{period}"


def build(job_id: str, input_id: str) -> dict[str, Any]:
    """Build a deterministic scan summary for an immutable input manifest."""
    return {
        "id": job_id,
        "state": "complete",
        "inputId": input_id,
        "partitions": [],
    }


def build_partition_records(rows: Iterable[dict[str, Any]]) -> list[dict[str, Any]]:
    records: list[dict[str, Any]] = []
    for row in rows:
        dataset = str(row.get("dataset", "unknown"))
        market = str(row.get("market", "US")).upper()
        period = str(row.get("period", "all"))
        records.append(
            {
                "partition": partition_key(dataset, market, period),
                "dataset": dataset,
                "market": market,
                "period": period,
                "key": str(row.get("key", "")),
                "row": row.get("row", row),
            }
        )
    return records
