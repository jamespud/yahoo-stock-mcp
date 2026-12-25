import json
import sqlite3

import pytest

from stock_quant.warehouse.queries import _encode_cursor, query


def _db():
    db = sqlite3.connect(":memory:")
    db.row_factory = sqlite3.Row
    db.executescript(
        """
        CREATE TABLE yahoo_generations (
          id TEXT PRIMARY KEY,
          input_id TEXT NOT NULL,
          through INTEGER NOT NULL
        );
        CREATE TABLE yahoo_inputs (id TEXT PRIMARY KEY, library_id TEXT, through INTEGER);
        CREATE TABLE yahoo_partition_rows (
          generation_id TEXT NOT NULL,
          dataset TEXT NOT NULL,
          market TEXT NOT NULL,
          period TEXT NOT NULL,
          row_key TEXT NOT NULL,
          row_json TEXT NOT NULL,
          PRIMARY KEY (generation_id, dataset, market, period, row_key)
        );
        INSERT INTO yahoo_generations VALUES ('g1', 'input-8', 8);
        INSERT INTO yahoo_inputs VALUES ('input-8', 'lib-1', 8);
        INSERT INTO yahoo_partition_rows VALUES
          ('g1','members','US','2025-01','A','{"symbol":"A","id":"A","availableAt":1}'),
          ('g1','daily','US','2025-01','A','{"symbol":"A","date":"2025-01-02","close":10,"closed":true,"availableAt":1}'),
          ('g1','daily','US','2025-01','B','{"symbol":"B","date":"2025-01-03","close":20,"closed":false}'),
          ('g1','financials','US','2025-01','A','{"symbol":"A","value":"101.25","verified":true,"availableAt":1}'),
          ('g1','financials','US','2025-01','A2','{"symbol":"A","value":"999","verified":true,"availableAt":9999999999999}'),
          ('g1','options','US','2025-01','A1','{"symbol":"A","expiry":"2025-01-17","contract":"C1","volume":12,"observedAt":1,"availableAt":1}'),
          ('g1','options','US','2025-01','A2','{"symbol":"A","expiry":"2025-01-17","contract":"C1","volume":13,"observedAt":2,"availableAt":2}'),
          ('g1','options','US','2025-01','B1','{"symbol":"A","expiry":"2025-01-17","contract":"C2","volume":5,"observedAt":2,"availableAt":2}');
        """
    )
    return db


def test_daily_conflict_checked_after_visibility_before_pagination():
    db = _db()
    for key, volume, available in [("1", 100, 2), ("2", 100, 2), ("3", 101, 3)]:
        row = {"symbol": "Z", "date": "2025-01-02", "closed": True, "close": 10, "volume": volume,
               "observedAt": 2, "availableAt": available, "captureId": key}
        db.execute("INSERT INTO yahoo_partition_rows VALUES ('g1','daily','US','2025-01',?,?)",
                   (key, json.dumps(row)))
    assert [r["symbol"] for r in query(db, "g1", {"query": "daily", "asOfMs": 2})["rows"]] == ["A", "Z"]
    with pytest.raises(ValueError, match="Conflicting Yahoo revisions"):
        query(db, "g1", {"query": "daily", "asOfMs": 3, "limit": 1})


def test_daily_observations_respect_partition_market_and_verification():
    db = _db()
    for key, market, close, verified in [("a", "HK", 25, True), ("b", "US", 30, False)]:
        row = {"symbol": "A", "date": "2025-01-02", "closed": True, "close": close,
               "observedAt": 1, "availableAt": 1, "verified": verified}
        db.execute("INSERT INTO yahoo_partition_rows VALUES ('g1','daily',?,'2025-01',?,?)",
                   (market, key, json.dumps(row)))
    assert sorted(r["close"] for r in query(db, "g1", {"query": "daily"})["rows"]) == [10, 25]


def test_four_queries_respect_evidence():
    db = _db()
    common = {"market": "US", "fromMs": 0, "toMs": 9_999_999_999_999, "asOfMs": 10_000}
    members = query(db, "g1", {**common, "query": "members"})
    assert members["rows"] == [{"symbol": "A", "id": "A", "availableAt": 1}]
    daily = query(db, "g1", {**common, "query": "daily"})
    assert [row["symbol"] for row in daily["rows"]] == ["A"]
    financials = query(db, "g1", {**common, "query": "financials"})
    assert [row["value"] for row in financials["rows"]] == ["101.25"]
    options = query(db, "g1", {**common, "query": "options"})
    assert [(row["expiry"], row["volume"]) for row in options["rows"]] == [("2025-01-17", 13), ("2025-01-17", 5)]
    assert all(row["expiryVolume"] == 18 for row in options["rows"])
    first_page = query(db, "g1", {**common, "query": "options", "limit": 1})
    assert first_page["nextCursor"]
    with pytest.raises(ValueError, match="query filters"):
        query(db, "g1", {**common, "query": "options", "limit": 1, "market": "HK", "cursor": first_page["nextCursor"]})
    with pytest.raises(ValueError):
        query(db, "g1", {**common, "query": "members", "sql": "select 1"})
    with pytest.raises(ValueError):
        query(db, "g1", {**common, "query": "options", "cursor": _encode_cursor("g2", 1)})
