from __future__ import annotations

import gzip
import hashlib
import json
import sqlite3

from stock_quant.warehouse.inputs import input_id_for
from stock_quant.warehouse.partitions import build


def _db(tmp_path):
    conn = sqlite3.connect(tmp_path / "warehouse.db")
    conn.executescript(
        """
        CREATE TABLE yahoo_inputs (
          id TEXT PRIMARY KEY, library_id TEXT NOT NULL, through INTEGER NOT NULL,
          schema INTEGER NOT NULL DEFAULT 1, run_ids_json TEXT NOT NULL,
          calendar_version TEXT NOT NULL, parser_version TEXT NOT NULL,
          mapping_version TEXT NOT NULL, created_at TEXT NOT NULL,
          members_json TEXT NOT NULL DEFAULT '[]'
        );
        CREATE TABLE yahoo_input_objects (
          input_id TEXT NOT NULL, run_id TEXT NOT NULL, capture_id TEXT NOT NULL,
          digest TEXT NOT NULL, seq INTEGER NOT NULL, dataset TEXT NOT NULL,
          created_at TEXT NOT NULL, PRIMARY KEY (input_id, run_id, capture_id)
        );
        CREATE TABLE yahoo_objects (
          digest TEXT PRIMARY KEY, bytes INTEGER NOT NULL, kind TEXT NOT NULL,
          root_path TEXT NOT NULL, created_at TEXT NOT NULL
        );
        CREATE TABLE yahoo_captures (
          run_id TEXT NOT NULL, id TEXT NOT NULL, dataset TEXT NOT NULL,
          scope_key TEXT NOT NULL, variant TEXT NOT NULL, http_status INTEGER NOT NULL,
          fetched_at TEXT NOT NULL, query_json TEXT NOT NULL, PRIMARY KEY (run_id, id)
        );
        CREATE TABLE yahoo_warehouse_manifests (
          generation_id TEXT PRIMARY KEY, input_id TEXT, root_path TEXT, manifest_path TEXT,
          manifest_json TEXT, manifest_digest TEXT, schema INTEGER, created_at TEXT
        );
        """
    )
    return conn


def _capture(conn, root, run_id: str, capture_id: str, symbol: str, close: float) -> tuple[str, int]:
    body = json.dumps({
        "chart": {"result": [{
            "meta": {"symbol": symbol, "currency": "USD" if symbol == "AAPL" else "JPY"},
            "timestamp": [1704153600],
            "indicators": {"quote": [{"open": [close - 1], "high": [close + 1], "low": [close - 2], "close": [close], "volume": [100]}]},
        }]}
    }).encode("utf-8")
    digest = hashlib.sha256(body).hexdigest()
    (root / "objects").mkdir(parents=True, exist_ok=True)
    (root / "objects" / f"{digest}.gz").write_bytes(gzip.compress(body))
    conn.execute(
        "INSERT OR IGNORE INTO yahoo_objects VALUES (?,?,?,?,?)",
        (digest, len(body), "body", str(root), "2026-01-01T00:00:00Z"),
    )
    conn.execute(
        "INSERT INTO yahoo_captures VALUES (?,?,?,?,?,?,?,?)",
        (run_id, capture_id, "chart", f"symbol:{symbol}", "history:1d", 200,
         "2026-01-01T00:00:00Z", json.dumps({"interval": "1d"})),
    )
    return digest, len(body)


def _freeze(conn, input_id: str, run_id: str, objects: list[tuple[str, str, str, int]]) -> None:
    conn.execute(
        "INSERT INTO yahoo_inputs VALUES (?,?,?,?,?,?,?,?,?,?)",
        (input_id, "lib-1", max(item[3] for item in objects), 1, json.dumps([run_id]),
         "2026-12-24.v1", "2026-12-24.v1", "2026-12-24.v1", "2026-01-01T00:00:00Z", "[]"),
    )
    for capture_id, digest, dataset, seq in objects:
        conn.execute(
            "INSERT INTO yahoo_input_objects VALUES (?,?,?,?,?,?,?)",
            (input_id, run_id, capture_id, digest, seq, dataset, "2026-01-01T00:00:00Z"),
        )


def test_incremental_build_carries_forward_unaffected_parent_partitions(tmp_path, monkeypatch):
    monkeypatch.setenv("YAHOO_STOCK_MCP_WAREHOUSE_ROOT", str(tmp_path / "warehouse"))
    conn = _db(tmp_path)
    root = tmp_path / "objects"
    us_digest, _ = _capture(conn, root, "run-1", "c-us", "AAPL", 10.0)
    jp_digest, _ = _capture(conn, root, "run-1", "c-jp", "7203.T", 2500.0)
    objects1 = [
        {"captureId": "c-us", "runId": "run-1", "digest": us_digest, "seq": 1, "dataset": "chart"},
        {"captureId": "c-jp", "runId": "run-1", "digest": jp_digest, "seq": 2, "dataset": "chart"},
    ]
    input1 = input_id_for("lib-1", 2, 1, objects1)
    _freeze(conn, input1, "run-1", [("c-us", us_digest, "chart", 1), ("c-jp", jp_digest, "chart", 2)])
    first = build("gen-1", input1, conn)
    conn.execute(
        "INSERT INTO yahoo_warehouse_manifests VALUES (?,?,?,?,?,?,?,?)",
        ("gen-1", input1, first["stagingRoot"], str(tmp_path / "first-manifest.json"),
         json.dumps({**first, "rootPath": first["stagingRoot"]}), first["digest"], 1, "2026-01-01T00:00:00Z"),
    )

    changed_digest, _ = _capture(conn, root, "run-2", "c-us-2", "AAPL", 12.0)
    objects2 = [{"captureId": "c-us-2", "runId": "run-2", "digest": changed_digest, "seq": 1, "dataset": "chart"}]
    input2 = input_id_for("lib-1", 1, 1, objects2)
    _freeze(conn, input2, "run-2", [("c-us-2", changed_digest, "chart", 1)])
    second = build("gen-2", input2, conn, "gen-1")

    by_market = {(item["dataset"], item["market"], item["period"]): item for item in second["partitions"]}
    assert ("daily", "US", "2024-01") in by_market
    assert ("daily", "JP", "2024-01") in by_market
    assert by_market[("daily", "US", "2024-01")]["reused"] is False
    assert by_market[("daily", "JP", "2024-01")]["reused"] is True
    conn.close()
