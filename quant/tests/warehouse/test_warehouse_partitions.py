from __future__ import annotations

import gzip
import hashlib
import json
import sqlite3
from datetime import datetime
from pathlib import Path

import pytest

from stock_quant.warehouse.inputs import input_id_for
from stock_quant.warehouse.partitions import _extract_chart, _extract_options, build, extract_records
from stock_quant.warehouse.queries import query


def _db(tmp_path):
    conn = sqlite3.connect(tmp_path / "warehouse.db")
    conn.executescript(
        """
        CREATE TABLE yahoo_inputs (
          id TEXT PRIMARY KEY, library_id TEXT NOT NULL, through INTEGER NOT NULL,
          schema INTEGER NOT NULL DEFAULT 1, run_ids_json TEXT NOT NULL,
          calendar_version TEXT NOT NULL, parser_version TEXT NOT NULL,
          mapping_version TEXT NOT NULL, created_at TEXT NOT NULL,
          members_json TEXT NOT NULL DEFAULT '[]', versions_json TEXT NOT NULL DEFAULT '[]'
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
          fetched_at TEXT NOT NULL, query_json TEXT NOT NULL, path TEXT DEFAULT '/fixture', PRIMARY KEY (run_id, id)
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
    digest = _object(conn, root, body)
    conn.execute(
        "INSERT INTO yahoo_captures VALUES (?,?,?,?,?,?,?,?,?)",
        (run_id, capture_id, "chart", f"symbol:{symbol}", "history:1d", 200,
         "2026-01-01T00:00:00Z", json.dumps({"interval": "1d"}), "/chart"),
    )
    return digest, len(body)


def _object(conn, root, body):
    digest = hashlib.sha256(body).hexdigest()
    (root / "objects").mkdir(parents=True, exist_ok=True)
    (root / "objects" / f"{digest}.gz").write_bytes(gzip.compress(body))
    conn.execute(
        "INSERT OR IGNORE INTO yahoo_objects VALUES (?,?,?,?,?)",
        (digest, len(body), "body", str(root), "2026-01-01T00:00:00Z"),
    )
    return digest


def _freeze(conn, input_id: str, run_id: str, objects: list[tuple[str, str, str, int]], versions=None) -> None:
    conn.execute(
        "INSERT INTO yahoo_inputs VALUES (?,?,?,?,?,?,?,?,?,?,?)",
        (input_id, "lib-1", max(item[3] for item in objects), 1, json.dumps([run_id]),
         "2026-12-24.v1", "2026-12-24.v1", "2026-12-24.v1", "2026-01-01T00:00:00Z", "[]", json.dumps(versions or [])),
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


def _chart(interval="1d", stamp="2024-07-03T13:30:00Z", fetched="2024-07-03T17:00:00Z", **meta):
    return _extract_chart(
        {"scope_key": "symbol:" + meta.get("symbol", "AAPL"), "query": {"interval": interval}, "fetched_at": fetched},
        {"chart": {"result": [{
            "meta": {"symbol": "AAPL", "currency": "USD", **meta},
            "timestamp": [int(datetime.fromisoformat(stamp).timestamp())],
            "indicators": {"quote": [{"open": [11], "high": [13], "low": [10], "close": [12]}]},
        }]}},
    )


@pytest.mark.parametrize("interval", ["5d", "1wk", "1mo", "3mo"])
def test_daily_excludes_other_intervals(interval):
    assert not _chart(interval)
    assert not _chart(dataGranularity=interval)


def test_daily_uses_actual_session_bounds_and_observation_time():
    row = _chart()[0]["row"]
    assert (row["startAt"], row["endAt"]) == ("2024-07-03T13:30:00Z", "2024-07-03T17:00:00Z")
    assert row["closed"] is True
    assert _chart(fetched="2024-07-03T16:59:59Z")[0]["row"]["closed"] is False
    assert _chart(stamp="2024-01-02T14:30:00Z", fetched="2024-01-02T20:59:59Z")[0]["row"]["closed"] is False
    assert _chart(stamp="2024-01-02T14:30:00Z")[0]["row"]["endAt"] == "2024-01-02T21:00:00Z"
    assert _chart(stamp="2024-07-03T01:30:00Z", symbol="0700.HK", currency="HKD")[0]["row"]["endAt"] == "2024-07-03T08:00:00Z"
    assert _chart("5m")[0]["dataset"] == "intraday"


def test_holidays_unknown_calendar_and_invalid_observation_never_close():
    for records in (_chart(stamp="2024-07-04T13:30:00Z", fetched="2024-07-07T00:00:00Z"),
                    _chart(currency="XYZ", fetched="2024-07-07T00:00:00Z"),
                    _chart(exchangeName="UNKNOWN", fetched="2024-07-07T00:00:00Z"),
                    _chart(fetched="invalid")):
        assert not any(item["row"]["closed"] for item in records)


def _one_input(conn, tmp_path):
    digest, _ = _capture(conn, tmp_path, "r", "c", "AAPL", 12)
    objects = [{"captureId": "c", "runId": "r", "digest": digest, "seq": 1, "dataset": "chart"}]
    input_id = input_id_for("lib-1", 1, 1, objects)
    _freeze(conn, input_id, "r", [("c", digest, "chart", 1)])
    return input_id


@pytest.mark.parametrize("job", [".", "..", "../escape", "a/b", "bad:id", "latest", "x.", ""])
def test_worker_rejects_unsafe_job_ids_before_staging(tmp_path, monkeypatch, job):
    root = tmp_path / "warehouse"
    monkeypatch.setenv("YAHOO_STOCK_MCP_WAREHOUSE_ROOT", str(root))
    conn = _db(tmp_path)
    with pytest.raises(ValueError, match="invalid warehouse job id"):
        build(job, _one_input(conn, tmp_path), conn)
    assert not root.exists()


def test_worker_rejects_staging_symlink(tmp_path, monkeypatch):
    monkeypatch.setenv("YAHOO_STOCK_MCP_WAREHOUSE_ROOT", str(tmp_path))
    outside = tmp_path / "other"
    outside.mkdir()
    (tmp_path / ".staging").symlink_to(outside, target_is_directory=True)
    conn = _db(tmp_path)
    with pytest.raises(ValueError, match="staging"):
        build("job", _one_input(conn, tmp_path), conn)
    assert not list(outside.iterdir())


def _register(conn, manifest):
    root = Path(manifest["stagingRoot"])
    conn.execute("CREATE TABLE IF NOT EXISTS yahoo_generations(id TEXT PRIMARY KEY,input_id TEXT,through INTEGER)")
    conn.execute("INSERT INTO yahoo_generations VALUES (?,?,?)",
                 (manifest["id"], manifest["inputId"], manifest["through"]))
    conn.execute(
        "INSERT INTO yahoo_warehouse_manifests VALUES (?,?,?,?,?,?,?,?)",
        (manifest["id"], manifest["inputId"], str(root), str(root / "manifest.json"),
         json.dumps({**manifest, "rootPath": str(root)}), manifest["digest"], 1, "2026-01-01T00:00:00Z"),
    )


@pytest.mark.parametrize("dataset", ["daily", "financials"])
def test_replay_reads_verified_parent_bytes_without_background_dataset_scans(tmp_path, monkeypatch, dataset):
    import pyarrow.parquet as pq

    monkeypatch.setenv("YAHOO_STOCK_MCP_WAREHOUSE_ROOT", str(tmp_path))
    conn = _db(tmp_path)
    frozen = (_one_input(conn, tmp_path) if dataset == "daily" else
              _financial_input(conn, tmp_path, "r", [("2024-01-02T21:00:00Z", 100)]))
    parent = build("first", frozen, conn)
    _register(conn, parent)

    def reject_scan(*args, **kwargs):
        pytest.fail("dataset scans may leave background tasks alive after staging")

    monkeypatch.setattr(pq, "read_table", reject_scan)
    child = build("child", frozen, conn, "first")
    assert child["digest"] == parent["digest"]
    assert child["partitions"][0]["dataset"] == dataset
    conn.close()


def test_corrupt_touched_parent_fails_and_only_cleans_owned_staging(tmp_path, monkeypatch):
    monkeypatch.setenv("YAHOO_STOCK_MCP_WAREHOUSE_ROOT", str(tmp_path))
    conn = _db(tmp_path)
    input_id = _one_input(conn, tmp_path)
    first = build("first", input_id, conn)
    _register(conn, first)
    parent_file = Path(first["stagingRoot"]) / first["partitions"][0]["relativePath"]
    parent_file.write_bytes(b"corrupt")
    with pytest.raises(ValueError, match="corrupt|mismatch"):
        build("child", input_id, conn, "first")
    assert parent_file.read_bytes() == b"corrupt"
    assert not (tmp_path / ".staging" / "child").exists()


def _financial_input(conn, tmp_path, run, observations, versions=None, *, item=None, query_changes=None):
    objects = []
    request = {"type": "EQT07_12M", "period1": "0", "period2": "1704067200", **(query_changes or {})}
    for seq, (stamp, value) in enumerate(observations, 1):
        capture_id = f"c{seq}"
        body = json.dumps({"timeseries": {"result": [{
            "meta": {"symbol": ["AAPL"], "type": ["EQT07_12M"], "currencyCode": ["USD"]},
            "EQT07_12M": [{"asOfDate": "2023-12-31", "periodType": "12M", "currencyCode": "USD",
                           "restatedValue": {"raw": value}, "dataIdV2": "EQT07", **(item or {})}],
        }]}}).encode()
        new_digest = _object(conn, tmp_path, body)
        conn.execute("INSERT INTO yahoo_captures VALUES (?,?,?,?,?,?,?,?,?)",
                     (run, capture_id, "series", "symbol:AAPL", "series", 200, stamp, json.dumps(request), "/fixture"))
        objects.append({"captureId": capture_id, "runId": run, "digest": new_digest, "seq": seq, "dataset": "series"})
    if versions is None:
        versions = []
        for obj, (stamp, value) in zip(objects, observations):
            observed = int(datetime.fromisoformat(stamp).timestamp() * 1000)
            versions.append({
                "id": run + obj["captureId"], "entityKey": "AAPL|/fixture|EQT07_12M|2023-12-31|12M|USD|restated",
                "revision": "source-" + run, "observedAt": observed, "availableAt": observed,
                "valueText": str(value), "flags": [],
            })
    for obj, version in zip(objects, versions):
        version.update({k: obj[k] for k in ("runId", "captureId", "digest", "seq")})
    input_id = input_id_for("lib-1", len(objects), 1, objects, versions=versions)
    _freeze(conn, input_id, run, [(r["captureId"], r["digest"], "series", r["seq"]) for r in objects], versions)
    return input_id


def test_financial_revisions_survive_increment_conflict_and_late_arrival(tmp_path, monkeypatch):
    monkeypatch.setenv("YAHOO_STOCK_MCP_WAREHOUSE_ROOT", str(tmp_path))
    conn = _db(tmp_path)
    dates = [f"2024-01-0{i}T21:00:00Z" for i in range(1, 6)]
    parent = None
    for run, observations in [
        ("old", [(dates[0], 100)]), ("new", [(dates[2], 110)]),
        ("late", [(dates[1], 105)]), ("conflict", [(dates[3], 120), (dates[4], 130)]),
    ]:
        input_id = _financial_input(conn, tmp_path, run, observations)
        _register(conn, build(run, input_id, conn, parent))
        parent = run
    for stamp, expected in zip(dates, ["100", "105", "110", "110", "110"]):
        result = query(conn, "conflict", {"query": "financials", "asOfMs": int(datetime.fromisoformat(stamp).timestamp()*1000)})
        assert [row["value"] for row in result["rows"]] == [expected]
    assert all(item["row"]["conflicted"] for item in extract_records(conn, input_id))


def test_financial_frozen_version_overrides_raw_capture_availability(tmp_path, monkeypatch):
    monkeypatch.setenv("YAHOO_STOCK_MCP_WAREHOUSE_ROOT", str(tmp_path))
    conn = _db(tmp_path)
    stamp = "2024-01-02T21:00:00Z"
    observed = int(datetime.fromisoformat(stamp).timestamp()*1000)
    version = {"id": "v1", "entityKey": "AAPL|/fixture|EQT07_12M|2023-12-31|12M|USD|restated",
               "observedAt": observed, "availableAt": observed + 1000,
               "valueText": "100", "flags": []}
    frozen = _financial_input(conn, tmp_path, "r", [(stamp, 100)], [version])
    _register(conn, build("delayed", frozen, conn))
    assert not query(conn, "delayed", {"query": "financials", "asOfMs": observed})["rows"]
    assert query(conn, "delayed", {"query": "financials", "asOfMs": observed + 1000})["rows"][0]["value"] == "100"


@pytest.mark.parametrize("flags,available", [(["unverified"], 1), (["conflict"], 1), ([], None)])
def test_financial_flags_and_missing_availability_are_not_verified(tmp_path, monkeypatch, flags, available):
    monkeypatch.setenv("YAHOO_STOCK_MCP_WAREHOUSE_ROOT", str(tmp_path))
    conn = _db(tmp_path)
    stamp = "2024-01-02T21:00:00Z"
    observed = int(datetime.fromisoformat(stamp).timestamp() * 1000)
    version = {"id": "v1", "entityKey": "AAPL|/fixture|EQT07_12M|2023-12-31|12M|USD|restated",
               "observedAt": observed, "availableAt": available, "valueText": "100", "flags": flags}
    frozen = _financial_input(conn, tmp_path, "r", [(stamp, 100)], [version])
    _register(conn, build("g1", frozen, conn))
    assert not query(conn, "g1", {"query": "financials", "asOfMs": observed})["rows"]


def test_frozen_member_availability_is_not_backdated_to_first_seen():
    member = {"id": "a", "symbol": "AAPL", "market": "US", "firstSeen": 10,
              "observedAt": 20, "availableAt": 30, "versionId": "mv"}
    records = extract_records(sqlite3.connect(":memory:"), "id", {"runIds": [], "objects": [], "members": [member]})
    assert (records[0]["row"]["observedAt"], records[0]["row"]["availableAt"]) == (20, 30)


def test_conflicting_financial_snapshots_cannot_win_a_tie(tmp_path, monkeypatch):
    monkeypatch.setenv("YAHOO_STOCK_MCP_WAREHOUSE_ROOT", str(tmp_path))
    conn = _db(tmp_path)
    stamp = "2024-01-02T21:00:00Z"
    first = _financial_input(conn, tmp_path, "one", [(stamp, 100)])
    _register(conn, build("one", first, conn))
    second = _financial_input(conn, tmp_path, "two", [(stamp, 101)])
    _register(conn, build("two", second, conn, "one"))
    assert not query(conn, "two", {"query": "financials"})["rows"]
    assert query(conn, "one", {"query": "financials"})["rows"][0]["value"] == "100"


def test_sqlite_fallback_filters_intervals_and_selects_only_visible_revision():
    conn = sqlite3.connect(":memory:")
    conn.executescript("""
        CREATE TABLE yahoo_generations(id,input_id,through);
        INSERT INTO yahoo_generations VALUES ('g','i',1);
        CREATE TABLE yahoo_partition_rows(generation_id,dataset,market,row_key,row_json);
    """)
    rows = [
        ("daily", {"date": "2024-01-03", "interval": "1wk", "close": 9, "closed": True}),
        ("daily", {"date": "2024-01-03", "interval": "1d", "close": 10, "closed": True}),
        ("daily", {"date": "2024-01-03", "interval": "1d", "close": 11, "closed": True}),
        ("financials", {"identity": "a", "value": "10", "verified": True}),
        ("financials", {"identity": "a", "value": "11", "verified": True}),
        ("financials", {"identity": "a", "value": "12", "verified": True, "observedAt": 7}),
    ]
    for index, (kind, row) in enumerate(rows, 1):
        data = {"symbol": "AAPL", "availableAt": index, "observedAt": index, **row}
        conn.execute("INSERT INTO yahoo_partition_rows VALUES ('g',?,'US',?,?)", (kind, index, json.dumps(data)))
    assert [r["close"] for r in query(conn, "g", {"query": "daily", "asOfMs": 6})["rows"]] == [11]
    assert [r["value"] for r in query(conn, "g", {"query": "financials", "asOfMs": 6})["rows"]] == ["11"]


def test_financial_versions_without_matching_bodies_never_borrow_a_capture(tmp_path, monkeypatch):
    monkeypatch.setenv("YAHOO_STOCK_MCP_WAREHOUSE_ROOT", str(tmp_path))
    conn = _db(tmp_path)
    stamp = "2024-01-03T21:00:00Z"
    observed = int(datetime.fromisoformat(stamp).timestamp() * 1000)
    versions = [
        {"id": version, "entityKey": "AAPL|/fixture|EQT07_12M|2023-12-31|12M|USD|restated",
         "revision": version, "observedAt": at, "availableAt": at + 100, "valueText": value, "flags": []}
        for version, at, value in [("a", observed, "110"), ("b", observed - 1000, "100"), ("c", observed + 1000, "120")]
    ]
    frozen = _financial_input(conn, tmp_path, "r", [(stamp, 110)], versions)
    _register(conn, build("g1", frozen, conn))
    assert not query(conn, "g1", {"query": "financials", "asOfMs": observed})["rows"]
    for cutoff in (observed + 100, observed + 1100):
        rows = query(conn, "g1", {"query": "financials", "asOfMs": cutoff})["rows"]
        assert [(row["value"], row["runId"], row["captureId"]) for row in rows] == [("110", "r", "c1")]


def test_ninety_minute_bars_stay_intraday():
    bar = _chart("90m")[0]
    assert bar["dataset"] == "intraday"
    assert bar["row"]["endAt"] == "2024-07-03T15:00:00Z"


def test_increment_keeps_legacy_daily_rows_but_rechecks_calendar_and_granularity(tmp_path, monkeypatch):
    import pyarrow as pa
    import pyarrow.parquet as pq

    monkeypatch.setenv("YAHOO_STOCK_MCP_WAREHOUSE_ROOT", str(tmp_path))
    conn = _db(tmp_path)
    frozen = _one_input(conn, tmp_path)
    parent = build("original", frozen, conn)
    part = parent["partitions"][0]
    path = Path(parent["stagingRoot"]) / part["relativePath"]
    # A pre-fix partition used UTC midnight bounds and carried weekly bars.
    legacy = {"symbol": "MSFT", "market": "US", "date": "2024-01-02", "timestampMs": 1704153600000,
              "availableAt": 1704229200000, "observedAt": 1704229200000, "closed": False, "close": 23.0}
    table = pa.Table.from_pylist([{**legacy, "interval": "1d"}, {**legacy, "interval": "1wk", "closed": True}])
    pq.write_table(table, path)
    part.update(rows=2, schema=json.dumps({f.name: str(f.type) for f in table.schema}),
                bytes=path.stat().st_size, digest=hashlib.sha256(path.read_bytes()).hexdigest(), sourceDigest=None)
    parent["digest"] = hashlib.sha256(f"daily/US/2024-01:{part['digest']}".encode()).hexdigest()
    _register(conn, parent)
    child = build("increment", frozen, conn, "original")
    _register(conn, child)
    assert child["partitions"][0]["rows"] == 2
    rows = pq.read_table(Path(child["stagingRoot"]) / child["partitions"][0]["relativePath"]).to_pylist()
    raw = next(r for r in rows if r["symbol"] == "MSFT")
    assert raw["closed"] and raw["interval"] == "1d" and raw["close"] == 23
    assert raw["verified"] is False and raw["availableAt"] is None and raw["evidence"] == "none"
    assert [(r["symbol"], r["interval"]) for r in query(conn, "increment", {"query": "daily"})["rows"]] == [
        ("AAPL", "1d"),
    ]


def test_fallback_financial_conflicts_do_not_hide_unrelated_fields():
    conn = sqlite3.connect(":memory:")
    conn.executescript("""
        CREATE TABLE yahoo_generations(id,input_id,through);
        INSERT INTO yahoo_generations VALUES ('g','i',1);
        CREATE TABLE yahoo_partition_rows(generation_id,dataset,market,row_key,row_json);
    """)
    for key, value in [("revenue", "10"), ("revenue", "11"), ("earnings", "5")]:
        data = {"symbol": "AAPL", "identity": key, "value": value, "observedAt": 1, "availableAt": 1, "verified": True}
        conn.execute("INSERT INTO yahoo_partition_rows VALUES ('g','financials','US',?,?)", (key, json.dumps(data)))
    rows = query(conn, "g", {"query": "financials", "asOfMs": 1})["rows"]
    assert [(row["identity"], row["value"]) for row in rows] == [("earnings", "5")]


def _two_bars(symbol="AAPL", **quote_fields):
    quote = {"open": [90, 91], "high": [105, 106], "low": [85, 86], "close": [100, 101], **quote_fields}
    return {"chart": {"result": [{
        "meta": {"symbol": symbol, "currency": "USD", "dataGranularity": "1d"},
        "timestamp": [1704153600, 1704240000],
        "indicators": {"quote": [quote], "adjclose": [{"adjclose": [80, 81]}]},
    }]}}


def _request(**params):
    return {"scope_key": "symbol:AAPL", "query": {"interval": "1d", **params},
            "fetched_at": "2024-01-05T00:00:00Z"}


def test_chart_requires_matching_symbol_and_half_open_request_window():
    capture = _request(period1="1704153600", period2="1704240000")
    assert [r["row"]["close"] for r in _extract_chart(capture, _two_bars())] == [100]
    assert not _extract_chart(capture, _two_bars("MSFT"))
    assert not _extract_chart(capture, _two_bars(""))
    assert not _extract_chart(_request(period1="bad"), _two_bars())
    assert not _extract_chart(_request(period1=1704240001), _two_bars())


def test_failed_chart_task_cannot_publish_successful_http_capture(tmp_path):
    conn = _db(tmp_path)
    frozen = _one_input(conn, tmp_path)
    conn.executescript("""
        ALTER TABLE yahoo_captures ADD COLUMN task_key TEXT DEFAULT 'chart';
        CREATE TABLE yahoo_tasks(run_id TEXT,task_key TEXT,status TEXT);
        INSERT INTO yahoo_tasks VALUES ('r','chart','failed'),('other','chart','complete');
    """)
    assert not extract_records(conn, frozen)
    conn.execute("UPDATE yahoo_tasks SET status='complete' WHERE run_id='r'")
    assert len(extract_records(conn, frozen)) == 1


def test_adjusted_close_does_not_relabel_or_fill_raw_prices():
    row = _extract_chart(_request(), _two_bars())[0]["row"]
    assert (row["close"], row["adjustedClose"], row["adjustment"]) == (100, 80, "price_return_unadjusted")
    incomplete = _extract_chart(_request(), _two_bars(open=[], low=[None], high=[]))[0]["row"]
    assert [incomplete[k] for k in ("open", "high", "low", "close", "adjustedClose")] == [None, None, None, 100, 80]
    assert incomplete["verified"] is False and incomplete["availableAt"] is None
    missing_time = _extract_chart({**_request(), "fetched_at": ""}, _two_bars())[0]["row"]
    assert missing_time["close"] == 100 and missing_time["verified"] is False
    assert missing_time["availableAt"] is None and missing_time["evidence"] == "none"


def test_hourly_alias_preserves_requested_interval():
    records = _chart("60m", dataGranularity="1h")
    assert len(records) == 1
    assert records[0]["dataset"] == "intraday"
    assert records[0]["row"]["interval"] == "60m"
    assert records[0]["row"]["endAt"] == "2024-07-03T14:30:00Z"
    assert not _chart("30m", dataGranularity="1h")


@pytest.mark.parametrize("item,request_changes,versions", [
    ({}, {}, []),
    ({"periodType": "3M"}, {}, None),
    ({"dataIdV2": "EQ2CG"}, {}, None),
    ({}, {"period2": 1703980800}, None),
    ({}, {"period1": 1703980801}, None),
    ({}, {"type": "EQ2CG_12M"}, None),
])
def test_invalid_or_unversioned_financials_remain_raw_only(tmp_path, monkeypatch, item, request_changes, versions):
    import pyarrow.parquet as pq

    monkeypatch.setenv("YAHOO_STOCK_MCP_WAREHOUSE_ROOT", str(tmp_path))
    conn = _db(tmp_path)
    frozen = _financial_input(conn, tmp_path, "r", [("2024-01-02T21:00:00Z", 100)], versions,
                              item=item, query_changes=request_changes)
    generation = build("raw", frozen, conn)
    _register(conn, generation)
    rows = pq.read_table(Path(generation["stagingRoot"]) / generation["partitions"][0]["relativePath"]).to_pylist()
    assert len(rows) == 1 and rows[0]["value"] == "100"
    assert rows[0]["verified"] is False and rows[0]["evidence"] == "none"
    assert rows[0]["availableAt"] is None
    assert not query(conn, "raw", {"query": "financials"})["rows"]


def test_null_ledger_value_does_not_erase_captured_number(tmp_path):
    conn = _db(tmp_path)
    stamp = "2024-01-02T21:00:00Z"
    observed = int(datetime.fromisoformat(stamp).timestamp() * 1000)
    version = {"id": "v1", "entityKey": "AAPL|/fixture|EQT07_12M|2023-12-31|12M|USD|restated",
               "observedAt": observed, "availableAt": observed, "valueText": None, "flags": []}
    frozen = _financial_input(conn, tmp_path, "r", [(stamp, 100)], [version])
    rows = [r["row"] for r in extract_records(conn, frozen)]
    assert [(row["value"], row["verified"]) for row in rows] == [("100", False)]


def test_increment_rechecks_pre_fix_financial_evidence_from_frozen_input(tmp_path, monkeypatch):
    import pyarrow as pa
    import pyarrow.parquet as pq

    monkeypatch.setenv("YAHOO_STOCK_MCP_WAREHOUSE_ROOT", str(tmp_path))
    conn = _db(tmp_path)
    frozen = _financial_input(conn, tmp_path, "financial", [("2024-01-02T21:00:00Z", 100)], [])
    parent = build("original", frozen, conn)
    part = parent["partitions"][0]
    path = Path(parent["stagingRoot"]) / part["relativePath"]
    row = pq.read_table(path).to_pylist()[0]
    row.pop("validObservation", None)
    row.update(verified=True, evidence="observed", availableAt=row["observedAt"])
    table = pa.Table.from_pylist([row])
    pq.write_table(table, path)
    part.update(schema=json.dumps({f.name: str(f.type) for f in table.schema}),
                bytes=path.stat().st_size, digest=hashlib.sha256(path.read_bytes()).hexdigest(), sourceDigest=None)
    parent["digest"] = hashlib.sha256(f"financials/US/2023-12:{part['digest']}".encode()).hexdigest()
    _register(conn, parent)
    child = build("increment", _one_input(conn, tmp_path), conn, "original")
    _register(conn, child)
    assert not query(conn, "increment", {"query": "financials"})["rows"]
    assert query(conn, "increment", {"query": "financials"})["excludedCount"] == 1
    assert pq.read_table(path).to_pylist()[0]["verified"] is True


@pytest.mark.parametrize("change", [
    {"runId": "another"}, {"captureId": "other"}, {"seq": 2}, {"digest": "other"},
    {"valueText": "9007199254740992"}, {"valueText": "9007199254740993.0"}, {"flags": ["unconfirmed"]},
])
def test_evidence_must_match_the_precise_original_value_and_capture(tmp_path, change):
    from stock_quant.warehouse.inputs import open_input

    conn = _db(tmp_path)
    frozen = _financial_input(conn, tmp_path, "r", [("2024-01-02T21:00:00Z", 9007199254740993)])
    manifest = open_input(conn, "lib-1", frozen)
    original = extract_records(conn, frozen, manifest)[0]["row"]
    assert (original["value"], original["verified"]) == ("9007199254740993", True)
    assert original["numericValue"] is None  # never expose an adjacent, rounded value
    manifest["versions"][0].update(change)
    rows = [record["row"] for record in extract_records(conn, frozen, manifest)]
    assert [(r["value"], r["verified"]) for r in rows] == [("9007199254740993", False)]


def test_equivalent_financial_tokens_survive_conflict_check_and_increment(tmp_path, monkeypatch):
    monkeypatch.setenv("YAHOO_STOCK_MCP_WAREHOUSE_ROOT", str(tmp_path))
    conn = _db(tmp_path)
    stamps = [f"2024-01-0{i}T21:00:00Z" for i in range(1, 4)]
    first = _financial_input(conn, tmp_path, "A", [(stamps[0], 100), (stamps[1], 100.0)])
    rows = [item["row"] for item in extract_records(conn, first)]
    assert [(r["value"], r["captureId"], r["verified"]) for r in rows] == [
        ("100", "c1", True), ("100.0", "c2", True)]
    _register(conn, build("A", first, conn, None))
    observed = int(datetime.fromisoformat(stamps[2]).timestamp() * 1000)
    version = {"id": "B", "entityKey": rows[0]["entityKey"], "observedAt": observed,
               "availableAt": observed, "valueText": "100", "flags": [], "revision": None}
    second = _financial_input(conn, tmp_path, "B", [(stamps[2], 100)], [version])
    _register(conn, build("B", second, conn, "A"))
    visible = query(conn, "B", {"query": "financials"})["rows"]
    assert [(r["value"], r["runId"]) for r in visible] == [("100", "B")]


@pytest.mark.parametrize("left,right,equal", [
    ("100.0", "1e2", True), ("-0", "0.0", True),
    ("9007199254740992", "9007199254740993", False),
    ("1_00", "100", False), (" 100", "100", False), ("", "0", False), ("foo", "bar", False),
])
def test_financial_conflicts_compare_only_exact_json_numbers(left, right, equal):
    from stock_quant.warehouse.partitions import _mark_conflicts

    rows = [{"identity": "assets", "symbol": "AAPL", "observedAt": 1, "value": v} for v in (left, right)]
    _mark_conflicts(rows)
    assert [row.get("conflicted", False) for row in rows] == [not equal, not equal]


def test_digest_only_change_cannot_become_a_revision_on_increment(tmp_path, monkeypatch):
    monkeypatch.setenv("YAHOO_STOCK_MCP_WAREHOUSE_ROOT", str(tmp_path))
    conn = _db(tmp_path)
    for run, day, value, parent in [("A", 2, 100, None), ("B", 3, 110, "A"), ("C", 4, 110, "B")]:
        stamp = f"2024-01-0{day}T21:00:00Z"
        observed = int(datetime.fromisoformat(stamp).timestamp() * 1000)
        version = {"id": run, "entityKey": "AAPL|/fixture|EQT07_12M|2023-12-31|12M|USD|restated",
                   "revision": None, "observedAt": observed, "availableAt": observed,
                   "valueText": str(value), "flags": []}
        frozen = _financial_input(conn, tmp_path, run, [(stamp, value)], [version])
        _register(conn, build(run, frozen, conn, parent))
    rows = query(conn, "C", {"query": "financials"})["rows"]
    assert [(r["value"], r["runId"]) for r in rows] == [("100", "A")]


@pytest.mark.parametrize("interval,variant,prepost,status,terminal,expected", [
    ("1m", "1m:extended:w1", "false", "complete", None, []),
    ("1m", "history", "true", "complete", None, []),
    ("1m", "1m:regular:w1", "false", "complete", None, [12]),
    ("1d", "history", "false", "limited", "partial-chart", [12]),
    ("1d", "history", "false", "limited", None, []),
    ("1d", "history", "false", "failed", "partial-chart", []),
])
def test_chart_sessions_and_partial_ranges(tmp_path, interval, variant, prepost, status, terminal, expected):
    conn = _db(tmp_path)
    body = {"chart": {"result": [{
        "meta": {"symbol": "AAPL", "currency": "USD", "dataGranularity": interval},
        "timestamp": [1704205800, 1704292200],
        "indicators": {"quote": [{"open": [11, 11], "high": [13, 10], "low": [10, 9], "close": [12, 11]}]},
    }]}}
    digest = _object(conn, tmp_path, json.dumps(body).encode())
    meta = {"scopeKey": "symbol:AAPL", "variant": variant, "httpStatus": 200,
            "fetchedAt": "2024-01-10T00:00:00Z", "path": "/chart", "error": None,
            "queryJson": json.dumps({"interval": interval, "includePrePost": prepost}),
            "taskStatus": status, "taskTerminal": terminal}
    obj = {"captureId": "c", "runId": "r", "digest": digest, "seq": 1, "dataset": "chart", "metadata": meta}
    records = extract_records(conn, "fixture", {"objects": [obj], "runIds": []})
    assert [r["row"]["close"] for r in records] == expected
    conn.close()


def test_chart_admission_uses_hashed_snapshot_even_after_capture_metadata_drift(tmp_path):
    conn = _db(tmp_path)
    digest, _ = _capture(conn, tmp_path, "r", "c", "AAPL", 99)
    metadata = {"scopeKey": "symbol:AAPL", "variant": "history:1d", "httpStatus": 200,
                "fetchedAt": "2024-01-10T00:00:00Z", "queryJson": '{"interval":"1d"}',
                "path": "/chart", "taskStatus": None, "error": None}
    obj = {"captureId": "c", "runId": "r", "digest": digest, "seq": 1, "dataset": "chart", "metadata": metadata}
    frozen = input_id_for("lib-1", 1, 1, [obj])
    _freeze(conn, frozen, "r", [("c", digest, "chart", 1)])
    conn.execute("ALTER TABLE yahoo_input_objects ADD COLUMN metadata_json TEXT")
    conn.execute("UPDATE yahoo_input_objects SET metadata_json=?", (json.dumps(metadata),))
    conn.execute("UPDATE yahoo_captures SET fetched_at='2024-01-04T00:00:00Z'")
    bar = extract_records(conn, frozen)[0]["row"]
    assert bar["availableAt"] == 1704844800000
    conn.execute("UPDATE yahoo_input_objects SET metadata_json=?", (json.dumps({**metadata, "taskStatus": "failed"}),))
    with pytest.raises(ValueError, match="id mismatch"):
        extract_records(conn, frozen)


def _option_snapshot(conn, root, seq=1, *, status="complete", scope="symbol:AAPL", variant="root",
                     request=None, underlying="AAPL", quote="AAPL", listed=None, leg=None, error=None):
    expiry = 1737072000
    call = {"contractSymbol": "AAPL250117C00100000", "strike": 100, "volume": 10, "expiration": expiry}
    body = {"optionChain": {"error": error, "result": [{
        "underlyingSymbol": underlying, "quote": {"symbol": quote},
        "expirationDates": [expiry] if listed is None else listed,
        "options": [{"expirationDate": expiry, "calls": [{**call, **(leg or {})}], "puts": []}],
    }]}}
    digest = _object(conn, root, json.dumps(body).encode())
    metadata = {"scopeKey": scope, "variant": variant, "httpStatus": 200,
                "fetchedAt": f"2025-01-0{seq}T00:00:00Z", "queryJson": json.dumps(request or {}),
                "path": "/v7/finance/options/AAPL", "taskStatus": status, "error": None}
    return {"captureId": f"c{seq}", "runId": "r", "digest": digest, "seq": seq, "dataset": "options",
            "metadata": metadata}


@pytest.mark.parametrize("change", [
    {"status": "failed", "underlying": "MSFT", "quote": "MSFT", "leg": {"contractSymbol": "MSFT250117C00100000"}},
    {"status": "failed"}, {"status": "limited"}, {"scope": "market:US"}, {"scope": "symbol:MSFT"},
    {"underlying": "MSFT"}, {"underlying": None}, {"quote": "MSFT"}, {"error": {"code": "bad"}},
    {"variant": "expiry:1737676800", "request": {"date": "1737676800"}},
    {"variant": "expiry:1737676800", "request": {"date": 1737072000}},
    {"request": {"date": 1737676800}}, {"listed": [1737676800]},
    {"leg": {"expiration": 1737676800}}, {"leg": {"contractSymbol": "MSFT250117C00100000"}},
    {"leg": {"contractSymbol": "AAPL250124C00100000"}}, {"leg": {"contractSymbol": "AAPL250117P00100000"}},
])
def test_option_capture_rejects_failed_or_mismatched_evidence(tmp_path, change):
    conn = _db(tmp_path)
    obj = _option_snapshot(conn, tmp_path, **change)
    records = extract_records(conn, "unused", {"objects": [obj], "runIds": ["r"], "members": []})
    assert not [r for r in records if r["row"]["contract"] is not None]
    assert all(r["row"]["symbol"] == "AAPL" for r in records)


@pytest.mark.parametrize("contract,strike,valid", [
    ("AAPL250117C00010000", 10, True),
    ("AAPL250117C00010001", 10.001, True),
    ("MSFT250117C00010000 ", 10, False),
    ("AAPL250117C00010000 ", 10, False),
    ("AAPL250117C00010000", 777, False),
    ("AAPL250117C00010000", 10.0001, False),
    ("AAPL250117C00000000", 0, False),
    ("AAPL250117C00010000", -10, False),
    ("AAPL250117C00010000", "10", False),
    ("AAPL250117C00010000", None, False),
])
def test_option_contract_identity_and_strike(tmp_path, contract, strike, valid):
    conn = _db(tmp_path)
    obj = _option_snapshot(conn, tmp_path, leg={"contractSymbol": contract, "strike": strike})
    records = extract_records(conn, "unused", {"objects": [obj], "runIds": ["r"], "members": []})
    assert [r["row"]["contract"] for r in records] == [contract if valid else None]
    if valid:
        assert records[0]["row"]["strike"] == strike


def test_option_legacy_root_allows_opaque_ids_but_checks_decodable_strikes():
    capture = {"scope_key": "symbol:AAPL", "fetched_at": "2025-01-01T00:00:00Z", "query": {}}
    chain = {"expirationDate": 1737072000, "calls": [
        {"contractSymbol": "C0", "strike": 1},
        {"contractSymbol": "AAPL250117C00010000", "strike": 777},
    ]}
    body = {"optionChain": {"result": [{"underlyingSymbol": "AAPL", "options": [chain]}]}}
    assert [r["row"]["contract"] for r in _extract_options(capture, body)] == ["C0"]
    capture["query"] = {"date": 1737072000}
    assert [r["row"]["contract"] for r in _extract_options(capture, body)] == [None]


@pytest.mark.parametrize("bad", [
    {"leg": {"contractSymbol": "MSFT250117C00100000 "}},
    {"leg": {"strike": 777}},
    {"leg": {"expiration": 1737676800, "volume": 99}},
    {"status": "failed", "underlying": "MSFT", "quote": "MSFT"},
    {"underlying": "MSFT", "quote": "MSFT"},
    {"listed": [1737676800]},
])
def test_option_rejection_preserves_requested_gap_and_earlier_asof(tmp_path, monkeypatch, bad):
    monkeypatch.setenv("YAHOO_STOCK_MCP_WAREHOUSE_ROOT", str(tmp_path / "warehouse"))
    conn = _db(tmp_path)
    objects = [
        _option_snapshot(conn, tmp_path, status=None),
        _option_snapshot(conn, tmp_path, 2, variant="expiry:1737072000", request={"date": "1737072000"}, **bad),
    ]
    frozen = input_id_for("lib-1", 2, 1, objects)
    _freeze(conn, frozen, "r", [(o["captureId"], o["digest"], "options", o["seq"]) for o in objects])
    conn.execute("ALTER TABLE yahoo_input_objects ADD COLUMN metadata_json TEXT")
    conn.executemany("UPDATE yahoo_input_objects SET metadata_json=? WHERE seq=?",
                     [(json.dumps(o["metadata"]), o["seq"]) for o in objects])
    _register(conn, build("options", frozen, conn))
    earlier = query(conn, "options", {"query": "options", "asOfMs": 1735689600000})
    assert [(r["symbol"], r["expiryVolume"]) for r in earlier["rows"]] == [("AAPL", 10)]
    latest = query(conn, "options", {"query": "options"})
    assert latest["rows"] == []
    assert latest["missingCount"] == 1
    assert "missing-option-contracts" in latest["gaps"]


def test_option_matching_complete_expiry_is_admitted(tmp_path):
    conn = _db(tmp_path)
    obj = _option_snapshot(conn, tmp_path, variant="expiry:1737072000", request={"date": 1737072000})
    rows = extract_records(conn, "unused", {"objects": [obj], "runIds": ["r"], "members": []})
    assert [(r["row"]["symbol"], r["row"]["contract"], r["row"]["expiration"]) for r in rows] == [
        ("AAPL", "AAPL250117C00100000", "2025-01-17")
    ]


def test_numeric_revision_precedence_after_asof_filter(tmp_path, monkeypatch):
    monkeypatch.setenv("YAHOO_STOCK_MCP_WAREHOUSE_ROOT", str(tmp_path))
    conn = _db(tmp_path)
    parent = None
    for day, revision in [(1, "rev1"), (2, "rev10"), (3, "rev2")]:
        stamp = f"2024-01-0{day}T21:00:00Z"
        observed = int(datetime.fromisoformat(stamp).timestamp() * 1000)
        version = {"id": revision, "entityKey": "AAPL|/fixture|EQT07_12M|2023-12-31|12M|USD|restated",
                   "revision": revision, "observedAt": observed, "availableAt": observed,
                   "valueText": str(day), "flags": []}
        frozen = _financial_input(conn, tmp_path, revision, [(stamp, day)], [version])
        _register(conn, build(revision, frozen, conn, parent))
        parent = revision
    for day, expected in [(1, "rev1"), (2, "rev10"), (3, "rev10")]:
        cutoff = int(datetime.fromisoformat(f"2024-01-0{day}T21:00:00Z").timestamp() * 1000)
        result = query(conn, parent, {"query": "financials", "asOfMs": cutoff})
        assert [row["revision"] for row in result["rows"]] == [expected]


def test_same_measure_different_currency_conflicts_across_markets(tmp_path, monkeypatch):
    monkeypatch.setenv("YAHOO_STOCK_MCP_WAREHOUSE_ROOT", str(tmp_path))
    conn = _db(tmp_path)
    stamp = "2024-01-02T21:00:00Z"
    observed = int(datetime.fromisoformat(stamp).timestamp() * 1000)
    first = _financial_input(conn, tmp_path, "us", [(stamp, 100)])
    _register(conn, build("us", first, conn))
    version = {"id": "eu", "entityKey": "AAPL|/fixture|EQT07_12M|2023-12-31|12M|EUR|restated",
               "observedAt": observed, "availableAt": observed, "valueText": "100", "flags": []}
    second = _financial_input(conn, tmp_path, "eu", [(stamp, 100)], [version], item={"currencyCode": "EUR"})
    _register(conn, build("eu", second, conn, "us"))
    assert not query(conn, "eu", {"query": "financials"})["rows"]
    assert len(query(conn, "us", {"query": "financials"})["rows"]) == 1


@pytest.mark.parametrize("fields", [
    {"close": [100, "101"]}, {"volume": [10, 1.5]}, {"low": [85, "bad"]},
])
def test_malformed_chart_cannot_be_partially_verified(fields):
    assert not _extract_chart(_request(), _two_bars(**fields))
    assert len(_extract_chart(_request(), _two_bars(close=[100, None]))) == 1


def test_partial_http_response_is_not_an_observation(tmp_path):
    conn = _db(tmp_path)
    frozen = _one_input(conn, tmp_path)
    conn.execute("UPDATE yahoo_captures SET http_status=206")
    assert not extract_records(conn, frozen)


@pytest.mark.parametrize("ones,conflict", [
    ("100000000", False), ("100000001", True), ("100000000.00000000000000000001", True),
])
def test_financial_conflicts_compare_exact_scaled_amounts(ones, conflict):
    from stock_quant.warehouse.partitions import _mark_conflicts

    rows = [{"field": "assets", "symbol": "AAPL", "observedAt": 1, "currency": "USD",
             "unit": unit, "value": amount}
            for unit, amount in [(" Millions ", "1e2"), ("ones", ones)]]
    _mark_conflicts(rows)
    assert [r.get("conflicted", False) for r in rows] == [conflict, conflict]
    assert rows[0]["value"] == "1e2"


def test_impossible_price_range_never_becomes_a_verified_bar():
    result = _extract_chart(
        {"scope_key": "symbol:AAPL", "query": {"interval": "1d"}, "fetched_at": "2024-07-03T19:00:00Z"},
        {"chart": {"result": [{
            "meta": {"symbol": "AAPL", "currency": "USD", "dataGranularity": "1d"},
            "timestamp": [1720013400],
            "indicators": {"quote": [{"open": [11], "high": [11], "low": [10], "close": [12]}]},
        }]}},
    )
    assert not any(record["row"]["verified"] for record in result)


def test_extract_verifies_each_body_once_including_skipped_errors(tmp_path, monkeypatch):
    conn = _db(tmp_path)
    digest, _ = _capture(conn, tmp_path, "r", "c", "AAPL", 12)
    frozen = input_id_for("lib-1", 1, 1, [
        {"captureId": "c", "runId": "r", "digest": digest, "seq": 1, "dataset": "chart"},
    ])
    _freeze(conn, frozen, "r", [("c", digest, "chart", 1)])
    decompress = gzip.decompress
    reads = []

    def counted(data):
        reads.append(len(data))
        return decompress(data)

    monkeypatch.setattr(gzip, "decompress", counted)
    assert extract_records(conn, frozen)
    assert len(reads) == 1
    conn.execute("UPDATE yahoo_captures SET http_status=403")
    (tmp_path / "objects" / f"{digest}.gz").write_bytes(gzip.compress(b"changed"))
    with pytest.raises(ValueError, match="digest mismatch"):
        extract_records(conn, frozen)
    conn.close()


def test_mixed_intraday_pages_keep_every_interval_and_observation(tmp_path):
    import pyarrow as pa
    import pyarrow.parquet as pq
    from stock_quant.warehouse.queries import _duckdb_query

    rows = [{"market": "US", "symbol": "AAPL", "interval": interval, "timestampMs": stamp,
             "observedAt": observed, "close": close}
            for interval in ("5m", "1m") for stamp in range(30, 0, -1)
            for observed in (101, 100) for close in (12, 11)]
    path = tmp_path / "mixed.parquet"
    pq.write_table(pa.Table.from_pylist(rows), path)
    pages = []
    for offset in range(0, len(rows), 47):
        pages.extend(_duckdb_query("g", [path], "intraday", {}, 47, offset, 1)["rows"])
    assert pages == sorted(rows, key=lambda r: (r["timestampMs"], r["interval"], r["observedAt"], r["close"]))
