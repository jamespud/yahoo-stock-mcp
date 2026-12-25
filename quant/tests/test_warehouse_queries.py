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


def test_member_supersession_precedes_expiry_and_pagination():
    db = _db()
    for version, observed, available, until in [
        ("v2", 2, 3, None), ("v3", 2, 3, 4), ("v4", 5, 6, None),
    ]:
        row = {"id": "A", "symbol": "A", "versionId": version, "observedAt": observed,
               "availableAt": available, "validUntil": until, "timestampMs": observed}
        db.execute("INSERT INTO yahoo_partition_rows VALUES ('g1','members','US','2025-01',?,?)",
                   (version, json.dumps(row)))
    db.execute("""INSERT INTO yahoo_partition_rows VALUES
        ('g1','members','HK','2025-01','A','{"symbol":"A","id":"A","availableAt":1}')""")
    request = {"query": "members", "market": "US", "limit": 1, "expectedCount": 1}
    for at, expected in [(2, [None]), (3, ["v3"]), (4, []), (5, []), (6, ["v4"])]:
        page = query(db, "g1", {**request, "asOfMs": at})
        assert [r.get("versionId") for r in page["rows"]] == expected
        assert page["nextCursor"] is None
        assert page["missingCount"] == 1 - len(expected)
    assert query(db, "g1", {**request, "asOfMs": 4, "toMs": 2})["rows"] == []
    assert len(query(db, "g1", {"query": "members", "asOfMs": 4})["rows"]) == 1
    assert len(query(db, "g1", {"query": "members"})["rows"]) == 5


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


def test_financial_conflicts_use_all_frozen_regions_before_filtering_without_spreading_to_equal_values():
    db = _db()
    for market, run, stamp, value, verified in [
        ("US", "a", 3, "100", True), ("US", "a", 4, "100", True), ("HK", "b", 4, "110", False),
    ]:
        row = {"symbol": "XYZ", "identity": "assets", "observedAt": stamp, "runId": run,
               "value": value, "verified": verified, "conflicted": not verified,
               "availableAt": stamp if verified else None}
        db.execute("INSERT INTO yahoo_partition_rows VALUES ('g1','financials',?,'2025-01',?,?)",
                   (market, run + str(stamp), json.dumps(row)))
    request = {"query": "financials", "market": "US", "symbols": ["XYZ"]}
    for cutoff in (3, 4):
        rows = query(db, "g1", {**request, "asOfMs": cutoff})["rows"]
        assert [(r["observedAt"], r["value"]) for r in rows] == [(3, "100")]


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


def test_options_use_one_visible_capture_per_expiry_before_paging():
    db = _db()
    for key, contract, volume, capture in [
        ("a", "C1", 10, "old"), ("b", "C2", 8, "old"),
        ("c", "C1", 11, "new"), ("d", "C1", 11, "new"),
    ]:
        stamp = 3 if capture == "old" else 4
        row = {"symbol": "B", "contract": contract, "expiration": "2025-01-17",
               "volume": volume, "bid": 2, "ask": 3, "observedAt": stamp, "availableAt": stamp,
               "runId": "r", "captureId": capture}
        db.execute("INSERT INTO yahoo_partition_rows VALUES ('g1','options','US','2025-01',?,?)",
                   (key, json.dumps(row)))
    request = {"query": "options", "symbols": ["B"], "limit": 1}
    before = query(db, "g1", {**request, "asOfMs": 3, "expectedCount": 2})
    assert before["rows"][0]["expiryVolume"] == 18
    assert before["rows"][0]["expiryQuoteCoverage"] == 1
    assert before["missingCount"] == 0
    current = query(db, "g1", request)
    assert current["rows"][0]["expiryVolume"] == 11
    assert current["rows"][0]["expiryQuoteCoverage"] is None
    assert current["nextCursor"] is None
    assert current["missingCount"] == 1
    assert "missing-option-contracts" in current["gaps"]
    known = query(db, "g1", {**request, "expectedCount": 2})
    assert known["rows"][0]["expiryQuoteCoverage"] == 0.5
    assert known["missingCount"] == 1


def test_options_unknown_denominator_and_equal_time_captures_remain_separate():
    db = _db()
    for contract, run in [("C1", "a"), ("C2", "b")]:
        row = {"symbol": "B", "contract": contract, "expiry": "2025-01-17",
               "volume": 10, "bid": 2, "ask": 3, "observedAt": 3, "availableAt": 3,
               "runId": run, "captureId": "root"}
        db.execute("INSERT INTO yahoo_partition_rows VALUES ('g1','options','US','2025-01',?,?)",
                   (run, json.dumps(row)))
    result = query(db, "g1", {"query": "options", "symbols": ["B"]})
    assert len(result["rows"]) == 1
    assert result["rows"][0]["expiryVolume"] == 10
    assert result["rows"][0]["expiryQuoteCoverage"] is None


def test_options_request_total_is_not_a_per_expiry_denominator():
    db = _db()
    for expiry in ["2025-01-17", "2025-01-24"]:
        row = {"symbol": "B", "contract": expiry, "expiry": expiry, "volume": 1,
               "bid": 2, "ask": 3, "observedAt": 1, "availableAt": 1}
        db.execute("INSERT INTO yahoo_partition_rows VALUES ('g1','options','US','2025-01',?,?)",
                   (expiry, json.dumps(row)))
    result = query(db, "g1", {"query": "options", "symbols": ["B"], "expectedCount": 2, "limit": 1})
    assert result["rows"][0]["expiryQuoteCoverage"] is None
    assert result["missingCount"] == 0


def test_latest_requires_coverage_of_skipped_inputs_in_the_same_library():
    db = _db()
    db.executescript("""
        ALTER TABLE yahoo_generations ADD COLUMN parent_id TEXT;
        ALTER TABLE yahoo_generations ADD COLUMN created_at TEXT DEFAULT '2025-01-01';
        CREATE TABLE yahoo_generation_jobs(job_id, input_id, state);
        INSERT INTO yahoo_inputs VALUES ('other', 'lib-2', 200), ('i2', 'lib-1', 1), ('i3', 'lib-1', 9);
        INSERT INTO yahoo_generations VALUES ('g3', 'i3', 9, 'g1', '2025-01-03');
    """)
    request = {"query": "daily", "requireLatest": True}
    assert query(db, "latest", request)["state"] == "not_ready"
    db.execute("INSERT INTO yahoo_generations VALUES ('g2', 'i2', 1, 'g3', '2025-01-04')")
    assert query(db, "latest", request)["latestState"] == "ready"


def test_empty_expiry_marks_absent_contracts_without_exposing_a_placeholder():
    db = _db()
    row = {"symbol": "A", "expiry": "2025-01-17", "contract": None, "availableAt": 3, "observedAt": 3}
    db.execute("INSERT INTO yahoo_partition_rows VALUES ('g1','options','US','2025-01','empty',?)", (json.dumps(row),))
    current = query(db, "g1", {"query": "options"})
    assert current["rows"] == []
    assert current["missingCount"] == 2
    assert "missing-option-contracts" in current["gaps"]


def test_cursor_rejects_same_generation_in_another_library():
    request = {"query": "options", "limit": 1}
    cursor = query(_db(), "g1", request)["nextCursor"]
    other = _db()
    other.execute("UPDATE yahoo_inputs SET library_id='another'")
    with pytest.raises(ValueError, match="cursor"):
        query(other, "g1", {**request, "cursor": cursor})


def test_unpublished_latest_has_no_rows_or_cursor():
    db = _db()
    db.execute("DELETE FROM yahoo_generations")
    result = query(db, "latest", {"query": "daily", "requireLatest": True, "expectedCount": 2})
    assert result["state"] == result["latestState"] == "not_ready"
    assert result["missingCount"] == 2
    assert result["rows"] == [] and result["nextCursor"] is None
    with pytest.raises(ValueError, match="generation not found"):
        query(db, "unknown", {"query": "daily"})


def test_sqlite_asof_rejects_future_bar_and_respects_empty_directory():
    db = _db()
    db.execute("""UPDATE yahoo_partition_rows SET row_json=json_set(row_json,'$.timestampMs',3)
                  WHERE dataset='daily'""")
    db.execute("""INSERT INTO yahoo_partition_rows VALUES ('g1','members','US','all','empty',
               '{"completeUniverse":true,"versionId":"v2","observedAt":2,"availableAt":2}')""")
    assert not query(db, "g1", {"query": "daily", "asOfMs": 2})["rows"]
    assert not query(db, "g1", {"query": "members", "symbols": ["A"], "asOfMs": 2})["rows"]
    assert len(query(db, "g1", {"query": "members"})["rows"]) == 1


def test_sqlite_numeric_revision_precedence_with_delayed_availability():
    db = _db()
    for observed, available, revision in [(1, 3, "r10"), (2, 2, "r2"), (4, 4, "other1")]:
        row = {"symbol": "X", "identity": "assets", "revision": revision, "value": str(observed),
               "verified": True, "observedAt": observed, "availableAt": available}
        db.execute("INSERT INTO yahoo_partition_rows VALUES ('g1','financials','US','all',?,?)",
                   (revision, json.dumps(row)))
    for cutoff, expected in [(2, "r2"), (3, "r10"), (4, "other1")]:
        result = query(db, "g1", {"query": "financials", "symbols": ["X"], "asOfMs": cutoff})
        assert [row["revision"] for row in result["rows"]] == [expected]
