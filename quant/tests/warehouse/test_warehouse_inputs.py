import sqlite3

from stock_quant.warehouse.inputs import open_input, iter_rows


def test_open_input_and_iter_rows(tmp_path):
    db_path = tmp_path / "inputs.db"
    conn = sqlite3.connect(db_path)
    conn.executescript(
        """
        CREATE TABLE yahoo_inputs (
          id TEXT PRIMARY KEY,
          library_id TEXT NOT NULL,
          through INTEGER NOT NULL,
          schema INTEGER NOT NULL DEFAULT 1,
          run_ids_json TEXT NOT NULL,
          calendar_version TEXT NOT NULL,
          parser_version TEXT NOT NULL,
          mapping_version TEXT NOT NULL,
          created_at TEXT NOT NULL
        );
        CREATE TABLE yahoo_input_objects (
          input_id TEXT NOT NULL REFERENCES yahoo_inputs(id) ON DELETE CASCADE,
          run_id TEXT NOT NULL,
          capture_id TEXT NOT NULL,
          digest TEXT NOT NULL,
          seq INTEGER NOT NULL,
          dataset TEXT NOT NULL,
          created_at TEXT NOT NULL,
          PRIMARY KEY (input_id, run_id, capture_id)
        );
        INSERT INTO yahoo_inputs
        VALUES ('input-1','lib-1',1,1,'["run-1"]','2026-12-24.v1','2026-12-24.v1','2026-12-24.v1','2026-01-01T00:00:00Z');
        INSERT INTO yahoo_input_objects
        VALUES ('input-1','run-1','c1','d1',1,'quote','2026-01-01T00:00:00Z');
        """
    )
    conn.commit()
    manifest = open_input(conn, "lib-1", "input-1")
    assert manifest["id"] == "input-1"
    assert manifest["through"] == 1
    rows = list(iter_rows(conn, "input-1", 0))
    assert [row["capture_id"] for row in rows] == ["c1"]
    conn.close()
