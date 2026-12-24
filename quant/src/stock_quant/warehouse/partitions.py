from __future__ import annotations

import hashlib
import json
import os
import sqlite3
from pathlib import Path
from typing import Any, Iterable



def partition_key(dataset: str, market: str, period: str) -> str:
    return f"{dataset}/{market}/{period}"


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


def _warehouse_root(db_path: str) -> Path:
    configured = os.environ.get("YAHOO_STOCK_MCP_WAREHOUSE_ROOT")
    if configured:
        return Path(configured)
    p = Path(db_path)
    return p.with_name(p.name + "-warehouse")


def build(job_id: str, input_id: str) -> dict[str, Any]:
    """Build immutable Parquet partitions for a frozen warehouse input."""
    db_path = os.environ.get("YAHOO_STOCK_MCP_SQLITE_PATH")
    if not db_path:
        raise ValueError("YAHOO_STOCK_MCP_SQLITE_PATH is required")
    root = _warehouse_root(db_path) / input_id
    root.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True)
    conn.row_factory = sqlite3.Row
    try:
        rows = conn.execute(
            "SELECT dataset,market,period,row_key,row_json FROM yahoo_partition_rows"
            " WHERE generation_id = ? ORDER BY dataset,market,period,row_key",
            (input_id,),
        ).fetchall()
    except sqlite3.Error:
        rows = []
    finally:
        conn.close()

    groups: dict[tuple[str, str, str], list[dict[str, Any]]] = {}
    for row in rows:
        key = (str(row["dataset"]), str(row["market"]), str(row["period"]))
        groups.setdefault(key, []).append(
            {
                "row_key": str(row["row_key"]),
                "row": json.loads(str(row["row_json"])),
            }
        )
    partitions: list[dict[str, Any]] = []
    digest_parts: list[str] = []
    try:
        import pyarrow as pa
        import pyarrow.parquet as pq
    except ImportError:
        pa = None
        pq = None
    for (dataset, market, period), records in groups.items():
        target_dir = root / "partitions" / dataset / market
        target_dir.mkdir(parents=True, exist_ok=True)
        if pq is not None:
            target = target_dir / f"{period}.parquet"
            table = pa.Table.from_pylist(records)
            pq.write_table(table, target, compression="zstd")
            file_format = "parquet"
        else:
            target = target_dir / f"{period}.json"
            target.write_text(json.dumps(records, ensure_ascii=False), encoding="utf-8")
            file_format = "json"
        file_digest = hashlib.sha256(target.read_bytes()).hexdigest()
        digest_parts.append(f"{dataset}/{market}/{period}:{file_digest}")
        partitions.append(
            {
                "dataset": dataset,
                "market": market,
                "period": period,
                "rows": len(records),
                "digest": file_digest,
                "path": str(target),
                "format": file_format,
            }
        )
    manifest = {
        "id": job_id,
        "inputId": input_id,
        "state": "complete",
        "digest": hashlib.sha256("\n".join(digest_parts).encode("utf-8")).hexdigest(),
        "partitions": partitions,
    }
    (root / "manifest.json").write_text(json.dumps(manifest, ensure_ascii=False, indent=2), encoding="utf-8")
    return manifest
