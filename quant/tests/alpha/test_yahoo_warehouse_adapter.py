from __future__ import annotations

import hashlib
import json
import sqlite3
from datetime import datetime, timezone
from pathlib import Path

from stock_quant.alpha.contracts import StockDatasetRequest, YahooV6Request
from stock_quant.alpha.jobs.requests import PrepareStockDatasetJob
from stock_quant.alpha.data.yahoo_stock_adapter import eligible_at
from stock_quant.alpha.data.yahoo_warehouse_adapter import YahooWarehouseAdapter


def test_same_evidence_both_readers():
    close_ms = 1_700_000_000_000
    no_evidence = {"close_ms": close_ms, "availableAt": close_ms + 300_000, "evidence": "none"}
    backfill = {"close_ms": close_ms, "availableAt": close_ms + 300_000, "evidence": "observed", "backfill": True}
    observed = {"close_ms": close_ms, "availableAt": close_ms + 300_000, "evidence": "observed"}
    assert eligible_at(no_evidence, close_ms + 300_000) is None
    assert eligible_at(backfill, close_ms) is None
    assert eligible_at(observed, close_ms + 300_000) == close_ms + 300_000


def test_warehouse_adapter_reads_duckdb_parquet_as_of(tmp_path: Path):
    import pyarrow as pa
    import pyarrow.parquet as pq

    generation_id = "gen-1"
    input_id = "input-1"
    library_id = "lib-1"
    root = tmp_path / "gen-1"
    partition = root / "partitions" / "daily" / "US" / "2024-01.parquet"
    partition.parent.mkdir(parents=True)
    observed_at = 1_704_400_000_000
    rows = [
        {
            "rowKey": "AAPL:1704153600000", "symbol": "AAPL", "market": "US", "date": "2024-01-02",
            "timestampMs": 1_704_153_600_000, "open": 10.0, "high": 12.0, "low": 9.0, "close": 11.0,
            "volume": 100, "currency": "USD", "adjustment": "price_return_unadjusted", "closed": True,
            "observedAt": observed_at, "availableAt": observed_at, "evidence": "observed",
            "source": "yahoo", "sourceVersion": "yahoo-archive-v6",
            "startAt": "2024-01-02T00:00:00Z", "endAt": "2024-01-03T00:00:00Z",
        },
        {
            "rowKey": "AAPL:1704240000000", "symbol": "AAPL", "market": "US", "date": "2024-01-03",
            "timestampMs": 1_704_240_000_000, "open": 11.0, "high": 13.0, "low": 10.0, "close": 12.0,
            "volume": 200, "currency": "USD", "adjustment": "price_return_unadjusted", "closed": True,
            "observedAt": observed_at, "availableAt": observed_at, "evidence": "observed",
            "source": "yahoo", "sourceVersion": "yahoo-archive-v6",
            "startAt": "2024-01-03T00:00:00Z", "endAt": "2024-01-04T00:00:00Z",
        },
    ]
    table = pa.Table.from_pylist(rows)
    pq.write_table(table, partition, compression="zstd")
    data = partition.read_bytes()
    digest = hashlib.sha256(data).hexdigest()
    schema = json.dumps({field.name: str(field.type) for field in table.schema}, sort_keys=True)
    manifest_digest = hashlib.sha256(f"daily/US/2024-01:{digest}".encode()).hexdigest()
    manifest = {
        "id": generation_id, "inputId": input_id, "libraryId": library_id, "through": 1, "schema": 1,
        "digest": manifest_digest, "state": "staged", "partitions": [{
            "dataset": "daily", "market": "US", "period": "2024-01", "rows": 2, "bytes": len(data),
            "digest": digest, "format": "parquet", "relativePath": "partitions/daily/US/2024-01.parquet", "schema": schema,
        }],
    }
    manifest_path = root / "manifest.json"
    manifest_path.write_text(json.dumps(manifest), encoding="utf-8")
    db_path = tmp_path / "warehouse.db"
    conn = sqlite3.connect(db_path)
    conn.executescript(
        """
        CREATE TABLE yahoo_inputs (id TEXT PRIMARY KEY, library_id TEXT NOT NULL, through INTEGER NOT NULL);
        CREATE TABLE yahoo_generations (id TEXT PRIMARY KEY, input_id TEXT NOT NULL, through INTEGER NOT NULL);
        CREATE TABLE yahoo_warehouse_manifests (
          generation_id TEXT PRIMARY KEY, input_id TEXT, root_path TEXT, manifest_path TEXT,
          manifest_json TEXT, manifest_digest TEXT, schema INTEGER, created_at TEXT
        );
        """
    )
    conn.execute("INSERT INTO yahoo_inputs VALUES (?,?,?)", (input_id, library_id, 1))
    conn.execute("INSERT INTO yahoo_generations VALUES (?,?,?)", (generation_id, input_id, 1))
    conn.execute(
        "INSERT INTO yahoo_warehouse_manifests VALUES (?,?,?,?,?,?,?,?)",
        (generation_id, input_id, str(root), str(manifest_path), json.dumps(manifest), manifest_digest, 1, "2026-01-01T00:00:00Z"),
    )
    conn.commit()
    conn.close()

    start = datetime(2024, 1, 1, tzinfo=timezone.utc)
    end = datetime(2024, 1, 5, tzinfo=timezone.utc)
    request = StockDatasetRequest(
        source="yahoo", symbols=["AAPL"], start=start, end=end,
        yahoo_v6={"version_id": generation_id, "as_of_ms": observed_at},
    )
    batch = YahooWarehouseAdapter(db_path).read(request)
    assert [row.close for row in batch.rows] == [11.0, 12.0]
    assert batch.quality["reader"] == "warehouse-duckdb"


def test_v6_contract_defaults_to_observed_and_reaches_prepare_job():
    start = datetime(2024, 1, 1, tzinfo=timezone.utc)
    end = datetime(2024, 1, 5, tzinfo=timezone.utc)
    request = StockDatasetRequest(
        source="yahoo", symbols=["AAPL"], start=start, end=end,
        yahoo_v6=YahooV6Request(version_id="gen-1", as_of_ms=1_704_400_000_000),
    )
    assert request.availability_policy == "observed"
    job = PrepareStockDatasetJob(
        kind="prepare_dataset", source="yahoo", symbols=["AAPL"], start=start, end=end,
        yahoo_v6=request.yahoo_v6,
    )
    assert job.yahoo_v6 == request.yahoo_v6
