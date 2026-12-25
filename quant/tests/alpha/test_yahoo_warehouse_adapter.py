from __future__ import annotations

import gzip
import hashlib
import json
import sqlite3
from contextlib import closing
from datetime import datetime, timezone
from pathlib import Path

import pytest
from pydantic import ValidationError

from stock_quant.alpha.contracts import StockDatasetRequest, YahooV6Request
from stock_quant.alpha.data.yahoo_stock_adapter import YahooStockAdapter, eligible_at
from stock_quant.alpha.data.yahoo_warehouse_adapter import YahooWarehouseAdapter
from stock_quant.alpha.errors import AlphaError
from stock_quant.warehouse.inputs import input_id_for
from stock_quant.warehouse.partitions import build


def at(day, hour=0, minute=0):
    return datetime(2024, 1, day, hour, minute, tzinfo=timezone.utc)


def ms(day, hour=0, minute=0):
    return int(at(day, hour, minute).timestamp() * 1000)


READERS = {"sqlite": YahooStockAdapter, "warehouse": YahooWarehouseAdapter}


def _publish(db, generation, objects, members, parent=None):
    library = db.execute("SELECT library_id FROM yahoo_library").fetchone()[0]
    through = max(obj["seq"] for obj in objects)
    input_id = input_id_for(library, through, 1, objects, members)
    db.execute("""INSERT INTO yahoo_inputs
        (id,library_id,through,run_ids_json,calendar_version,parser_version,mapping_version,created_at,members_json)
        VALUES (?,?,?,'["r"]','2026-12-24.v1','2026-12-24.v1','2026-12-24.v1',CURRENT_TIMESTAMP,?)""",
        (input_id, library, through, json.dumps(members)))
    for obj in objects:
        db.execute("""INSERT INTO yahoo_input_objects
            (input_id,run_id,capture_id,digest,seq,dataset,created_at)
            VALUES (?,'r',?,?,?,'chart',CURRENT_TIMESTAMP)""",
            (input_id, obj["captureId"], obj["digest"], obj["seq"]))
    manifest = build(generation, input_id, db, parent_id=parent)
    manifest["rootPath"] = manifest.pop("stagingRoot")
    root = Path(manifest["rootPath"])
    (root / "manifest.json").write_text(json.dumps(manifest))
    db.execute("""INSERT INTO yahoo_generations(id,input_id,parent_id,through,build_version,created_at)
                  VALUES (?,?,?,?,'1',CURRENT_TIMESTAMP)""", (generation, input_id, parent, through))
    db.execute("""INSERT INTO yahoo_warehouse_manifests VALUES
                  (?,?,?,?,?,?,1,CURRENT_TIMESTAMP)""",
               (generation, input_id, str(root), str(root / "manifest.json"), json.dumps(manifest), manifest["digest"]))
    for part in manifest["partitions"]:
        db.execute("""INSERT INTO yahoo_generation_files
                      VALUES (?,?,?,?,?,?,?,?,?,?,?)""", (generation, *(part[k] for k in (
                          "dataset", "market", "period", "rows", "bytes", "digest", "format",
                          "relativePath", "schema", "sourceDigest"))))
    return input_id


def _archive(tmp_path, monkeypatch, *, bars=None, listing=("AAPL", "US", "NYQ", "USD", 14, 30),
             member_updates=(), universes=(), **member_changes):
    symbol, market, exchange, currency, hour, minute = listing
    path = tmp_path / "archive.sqlite"
    monkeypatch.setenv("YAHOO_STOCK_MCP_WAREHOUSE_ROOT", str(tmp_path / "warehouse"))
    monkeypatch.setenv("YAHOO_STOCK_MCP_SQLITE_PATH", str(path))
    monkeypatch.setenv("STOCK_MCP_DB_PATH", str(path))
    (tmp_path / "objects").mkdir()
    with closing(sqlite3.connect(path)) as db:
        db.execute("PRAGMA synchronous=OFF")
        migrations = Path(__file__).resolve().parents[3] / "db/sqlite/migrations"
        for script in sorted(migrations.glob("*.sql")):
            db.executescript(script.read_text())
        db.executescript("""
            INSERT INTO instruments(id,symbol,exchange,currency) VALUES (1,'AAPL','NYQ','USD');
            INSERT INTO daily_bars(instrument_id,trade_date,open,high,low,close,volume)
              VALUES (1,'2024-01-02',900,999,890,999,100);
            INSERT INTO yahoo_runs(id,manifest_json,catalog_version,status,started_at,updated_at)
              VALUES ('r','{}','1','success',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP);
        """)
        members = [{
            "id": f"{market}:{symbol}", "symbol": symbol, "market": market, "asset": "EQUITY", "exchange": exchange,
            "versionId": "mv-1", "firstSeen": ms(1), "observedAt": ms(1), "availableAt": ms(1),
            "validUntil": ms(5), **member_changes,
        }]
        for update in member_updates:
            members.append({**members[0], **update})
        objects = []
        # Same business date with a future correction, a late backfill, expired
        # membership, a Saturday and a capture made before the session closed.
        for seq, (day, interval, close, fetched) in enumerate(bars or [
            (2, "1d", 11, at(3, 3)), (3, "1d", 12, at(4, 3)), (2, "1d", 99, at(10)),
            (4, "1d", 14, at(11)), (5, "1d", 15, at(6)), (6, "1d", 16, at(7)),
            (8, "1d", 18, at(8, 17)),
        ], 1):
            capture = f"c{seq}"
            body = json.dumps({"chart": {"result": [{
                "meta": {"symbol": symbol, "currency": currency, "exchangeName": exchange, "dataGranularity": interval},
                "timestamp": [ms(day, hour, minute) // 1000],
                "indicators": {"quote": [{"open": [close - 1], "high": [close + 1],
                                          "low": [close - 2], "close": [close], "volume": [100]}]},
            }]}}).encode()
            digest = hashlib.sha256(body).hexdigest()
            (tmp_path / "objects" / f"{digest}.gz").write_bytes(gzip.compress(body))
            db.execute("INSERT OR IGNORE INTO yahoo_objects VALUES (?,?,'body',?,CURRENT_TIMESTAMP)",
                       (digest, len(body), str(tmp_path)))
            db.execute("""INSERT INTO yahoo_captures
                (run_id,id,task_key,dataset,scope_key,variant,method,host,path,query_json,fetched_at,
                 http_status,byte_length,digest,body_text,redacted_paths_json)
                VALUES ('r',?,?,'chart',?,?,'GET','fixture','/chart',?,?,200,?,?,'','[]')""",
                (capture, capture, f"symbol:{symbol}", f"history:{interval}", json.dumps({"interval": interval}),
                 fetched.isoformat(), len(body), digest))
            db.execute("INSERT INTO yahoo_capture_refs VALUES ('r',?,?,0,?,CURRENT_TIMESTAMP)",
                       (capture, digest, seq))
            objects.append({"captureId": capture, "runId": "r", "digest": digest, "seq": seq, "dataset": "chart"})
        input_id = _publish(db, "gen-1", objects, [*members, *universes])
        db.commit()
    return path, {"sqlite": input_id, "warehouse": "gen-1"}


@pytest.fixture
def archive(tmp_path, monkeypatch):
    return _archive(tmp_path, monkeypatch)


def _request(archive, reader, *, symbol="AAPL", **overrides):
    options = {"reader": reader, "version_id": archive[1][reader], "as_of_ms": ms(9), **overrides}
    return StockDatasetRequest(symbols=[symbol], start=at(1), end=at(9), yahoo_v6=options)


def _read(archive, reader, **overrides):
    return READERS[reader](archive[0]).read(_request(archive, reader, **overrides))


def test_incremental_revision_uses_pinned_ancestor_members(archive):
    from stock_quant.alpha.data.yahoo_v6 import frozen_input

    with closing(sqlite3.connect(archive[0])) as db:
        source = frozen_input(db, archive[1]["sqlite"])
        first, second, correction = source["objects"][:3]
        member = source["members"][0]
        revised = {**member, "versionId": "mv-2", "observedAt": ms(3), "availableAt": ms(3)}
        parent_id = _publish(db, "parent", [first], [member])
        _publish(db, "child", [second], [revised], "parent")
        leaf_id = _publish(db, "correction", [correction], [], "child")
        db.commit()

    before = _read(archive, "warehouse", version_id="correction")
    assert [bar.close for bar in before.rows] == [11, 12]
    assert before.quality["member_versions"] == ["mv-1", "mv-2"]
    assert before.quality["input_id"] == leaf_id
    assert before.quality["through"] == 3
    after = _read(archive, "warehouse", version_id="correction", as_of_ms=ms(10))
    assert [bar.close for bar in after.rows] == [99, 12]
    assert after.quality["member_versions"] == ["mv-1", "mv-2"]
    assert [bar.close for bar in _read(archive, "warehouse", version_id="parent", as_of_ms=ms(10)).rows] == [11]

    # An unrelated generation has the same member. It cannot replace a broken ancestor.
    with closing(sqlite3.connect(archive[0])) as db:
        db.execute("UPDATE yahoo_inputs SET members_json='[]' WHERE id=?", (parent_id,))
        db.commit()
    with pytest.raises(AlphaError):
        _read(archive, "warehouse", version_id="correction")


@pytest.mark.parametrize("reader", READERS)
def test_expired_member_version_does_not_reactivate_older_listing(tmp_path, monkeypatch, reader):
    archive = _archive(tmp_path, monkeypatch, validUntil=None, member_updates=[
        {"versionId": "mv-2", "observedAt": ms(3), "availableAt": ms(3), "validUntil": ms(4, 21)},
        {"versionId": "mv-3", "observedAt": ms(4), "availableAt": ms(4, 21, 1)},
    ], bars=[(day, "1d", day + 10, at(day, 22)) for day in (2, 3, 4, 5)])
    batch = _read(archive, reader)
    assert [row.close for row in batch.rows] == [12, 13, 15]
    assert batch.quality["excluded"] == 1
    assert batch.quality["member_versions"] == ["mv-1", "mv-2", "mv-3"]


@pytest.mark.parametrize("reader", READERS)
def test_same_observation_conflict_is_never_ranked_away(tmp_path, monkeypatch, reader):
    archive = _archive(tmp_path, monkeypatch, bars=[
        (2, "1d", 11, at(3)), (2, "1d", 11, at(3)),
        (2, "1d", 12, at(4)), (2, "1d", 13, at(4)),
    ])
    assert [bar.close for bar in _read(archive, reader, as_of_ms=ms(4) - 1).rows] == [11]
    with pytest.raises(AlphaError, match="Conflicting Yahoo revisions"):
        _read(archive, reader, as_of_ms=ms(4))


def test_same_observation_conflicts_even_with_different_availability(archive):
    from stock_quant.alpha.data.yahoo_v6 import daily_batch, frozen_input
    from stock_quant.warehouse.partitions import extract_records

    request = _request(archive, "sqlite")
    with closing(sqlite3.connect(archive[0])) as db:
        manifest = frozen_input(db, request.yahoo_v6.version_id)
        records = extract_records(db, manifest["id"], manifest)
    members = [item["row"] for item in records if item["dataset"] == "members"]
    first = next(item["row"] for item in records if item["row"].get("close") == 11)
    conflict = {**first, "availableAt": ms(4), "volume": 101}
    with pytest.raises(ValueError, match="Conflicting Yahoo revisions"):
        daily_batch(request, manifest, members, [first, conflict])


def test_warehouse_rejects_unpinned_parent(archive):
    with closing(sqlite3.connect(archive[0])) as db:
        db.execute("UPDATE yahoo_generations SET parent_id='missing'")
        db.commit()
    with pytest.raises(AlphaError):
        _read(archive, "warehouse")


@pytest.mark.parametrize(("listing", "calendar", "zone", "close"), [
    (("0700.HK", "HK", "HKG", "HKD", 1, 30), "XHKG", "Asia/Hong_Kong", at(4, 8)),
    (("7203.T", "JP", "TYO", "JPY", 0, 0), "XTKS", "Asia/Tokyo", at(4, 6)),
    (("7203.T", "JP", "JPX", "JPY", 0, 0), "XTKS", "Asia/Tokyo", at(4, 6)),
])
def test_yahoo_exchange_codes_match_real_sessions(tmp_path, monkeypatch, listing, calendar, zone, close):
    archive = _archive(tmp_path, monkeypatch, listing=listing, bars=[(4, "1d", 11, at(5))])
    symbol, _, exchange, currency, hour, minute = listing
    for reader in READERS:
        batch = _read(archive, reader, symbol=symbol)
        assert batch.exchange_mappings[symbol]["source_exchange"] == exchange
        assert batch.exchange_mappings[symbol]["calendar_name"] == calendar
        assert batch.quality["timezone"] == zone
        assert [(r.start_at, r.end_at, r.currency) for r in batch.rows] == [(at(4, hour, minute), close, currency)]


def test_same_evidence_both_readers(archive):
    sqlite = _read(archive, "sqlite")
    parquet = _read(archive, "warehouse")
    assert sqlite.rows == parquet.rows
    assert [(r.start_at, r.end_at, r.available_at, r.close) for r in sqlite.rows] == [
        (at(2, 14, 30), at(2, 21), at(3, 3), 11), (at(3, 14, 30), at(3, 21), at(4, 3), 12),
    ]
    assert sqlite.quality["excluded"] == parquet.quality["excluded"] == 5
    assert sqlite.calendar_id == parquet.calendar_id
    assert parquet.quality["reader"] == "warehouse-duckdb"
    for batch in (sqlite, parquet):
        assert batch.quality["member_versions"] == ["mv-1"]
        assert batch.quality["timezone"] == "America/New_York"
        assert batch.quality["input_id"] == archive[1]["sqlite"]
        assert batch.quality["as_of_ms"] == ms(9)
        assert "modeled_delay_seconds" not in batch.quality
        assert batch.exchange_mappings["AAPL"]["calendar_mapping_status"] == "VERIFIED"


@pytest.mark.parametrize("reader", READERS)
def test_version_and_observation_cutoff_are_enforced(archive, reader):
    for version_id in ("missing", archive[1]["warehouse" if reader == "sqlite" else "sqlite"]):
        with pytest.raises(AlphaError):
            _read(archive, reader, version_id=version_id)
    for cutoff in (0, ms(3, 3) - 1):
        with pytest.raises(AlphaError):
            _read(archive, reader, as_of_ms=cutoff)
    assert [r.close for r in _read(archive, reader, as_of_ms=ms(3, 3)).rows] == [11]
    assert [r.close for r in _read(archive, reader, as_of_ms=ms(10)).rows] == [99, 12]


def test_v6_database_cannot_fall_back_to_mutable_tables(archive):
    adapter = YahooStockAdapter(archive[0])
    with pytest.raises(AlphaError):
        adapter.read(StockDatasetRequest(symbols=["AAPL"], start=at(1), end=at(9)))
    with pytest.raises(AlphaError):
        adapter.read(_request(archive, "warehouse"))


@pytest.mark.parametrize("change", [
    {"firstSeen": ms(3), "observedAt": ms(3), "availableAt": ms(3)},
    {"observedAt": ms(3), "availableAt": ms(3)}, {"availableAt": ms(3)},
])
def test_later_membership_never_backdates_selection(tmp_path, monkeypatch, change):
    archive = _archive(tmp_path, monkeypatch, **change)
    for reader in READERS:
        assert [r.close for r in _read(archive, reader).rows] == [12]


@pytest.mark.parametrize("change", [
    {"exchange": "UNKNOWN"}, {"market": "HK"}, {"asset": "ETF"}, {"versionId": ""},
])
def test_missing_calendar_or_invalid_identity_rejects_batch(tmp_path, monkeypatch, change):
    archive = _archive(tmp_path, monkeypatch, **change)
    for reader in READERS:
        with pytest.raises(AlphaError):
            _read(archive, reader)


@pytest.mark.parametrize("sql", [
    "UPDATE yahoo_inputs SET calendar_version=''",
    "UPDATE yahoo_inputs SET members_json='[]'",
    "UPDATE yahoo_library SET library_id='other'",
])
def test_invalid_frozen_references_fail_closed(archive, sql):
    with closing(sqlite3.connect(archive[0])) as db:
        db.execute(sql)
        db.commit()
    for reader in READERS:
        with pytest.raises(AlphaError):
            _read(archive, reader)


def test_only_published_parquet_generation_is_accepted(archive):
    with closing(sqlite3.connect(archive[0])) as db:
        db.execute("UPDATE yahoo_warehouse_manifests SET input_id='other'")
        db.commit()
    with pytest.raises(AlphaError):
        _read(archive, "warehouse")


def test_warehouse_checks_mixed_daily_partition_independently(archive):
    """Exercise the reader even if new warehouse builds already discard bad rows."""
    import pyarrow as pa
    import pyarrow.parquet as pq

    with closing(sqlite3.connect(archive[0])) as db:
        manifest = json.loads(db.execute("SELECT manifest_json FROM yahoo_warehouse_manifests").fetchone()[0])
        root = Path(manifest["rootPath"])
        part = next(p for p in manifest["partitions"] if p["dataset"] == "daily")
        path = root / part["relativePath"]
        rows = pq.read_table(path).to_pylist()
        good = next(row for row in rows if row["close"] == 11)
        other = next(row for row in rows if row["close"] == 12)
        invalid = [
            {"interval": "1wk"}, {"interval": None}, {"observedAt": ms(10)}, {"evidence": "none"},
            {"endAt": at(10).isoformat()}, {"closed": False}, {"availableAt": ms(10)},
            {"calendar": None}, {"calendar": "XHKG"}, {"timezone": "UTC"}, {"close_ms": ms(3, 20)},
            {"startAt": at(3, 14).isoformat()},
        ]
        unverified = {**good, "close": 10, "verified": False}
        table = pa.Table.from_pylist([good, unverified, *({**other, **patch} for patch in invalid)])
        pq.write_table(table, path)
        data = path.read_bytes()
        part.update(rows=table.num_rows, bytes=len(data), digest=hashlib.sha256(data).hexdigest())
        lines = sorted(f"{p['dataset']}/{p['market']}/{p['period']}:{p['digest']}" for p in manifest["partitions"])
        manifest["digest"] = hashlib.sha256("\n".join(lines).encode()).hexdigest()
        (root / "manifest.json").write_text(json.dumps(manifest))
        db.execute("UPDATE yahoo_warehouse_manifests SET manifest_json=?, manifest_digest=?",
                   (json.dumps(manifest), manifest["digest"]))
        db.execute("""UPDATE yahoo_generation_files SET row_count=?,file_bytes=?,digest=?
                      WHERE generation_id='gen-1' AND dataset='daily'""",
                   (part["rows"], part["bytes"], part["digest"]))
        db.commit()
    batch = _read(archive, "warehouse")
    assert [row.close for row in batch.rows] == [11]
    assert batch.quality["excluded"] == len(invalid) + 1


@pytest.mark.parametrize("reader", READERS)
def test_exploratory_flag_alone_keeps_observed_availability(tmp_path, monkeypatch, reader):
    archive = _archive(tmp_path, monkeypatch, bars=[(2, "1d", 11, at(2, 21, 1))])
    batch = _read(archive, reader, exploratory=True, as_of_ms=ms(2, 21, 2))
    assert [row.available_at for row in batch.rows] == [at(2, 21, 1)]
    assert batch.quality["exploratory"] is True
    assert "modeled_delay_seconds" not in batch.quality
    assert batch.quality["execution_validity_status"] == "BLOCKED"


@pytest.mark.parametrize("invalid", [
    {"closed": False}, {"close_ms": None}, {"close_ms": ms(4)}, {"observedAt": ms(4)},
    {"availableAt": ms(4)}, {"verified": False}, {"conflicted": True}, {"flags": ["conflict"]},
    {"evidence": "none"}, {"evidence": "modeled"}, {"backfill": True, "observedAt": None},
    {"revisionAt": ms(4)}, {"availableAt": ms(2, 20)}, {"availableAt": "invalid"},
    {"calendarVerified": False}, {"revisionVerified": False}, {"validUntil": ms(3)},
    {"validFrom": ms(4)}, {"flags": ["unverified"]},
])
def test_eligible_at_requires_closed_session_and_visible_evidence(invalid):
    row = {"close_ms": ms(2, 21), "closed": True, "observedAt": ms(3), "availableAt": ms(3), "evidence": "observed"}
    assert eligible_at(row, ms(3)) == ms(3)
    assert eligible_at({**row, **invalid}, ms(3)) is None


@pytest.mark.parametrize("field", ["calendar", "timezone", "startAt", "endAt", "close_ms"])
def test_daily_requires_explicit_session_evidence(archive, field):
    from stock_quant.alpha.data.yahoo_v6 import daily_batch, frozen_input
    from stock_quant.warehouse.partitions import extract_records

    request = _request(archive, "sqlite")
    with closing(sqlite3.connect(archive[0])) as db:
        manifest = frozen_input(db, request.yahoo_v6.version_id)
        records = extract_records(db, manifest["id"], manifest)
    members = [item["row"] for item in records if item["dataset"] == "members"]
    daily = [item["row"] for item in records if item["dataset"] == "daily"]
    for row in daily:
        if row["close"] == 11:
            del row[field]
    assert [row.close for row in daily_batch(request, manifest, members, daily).rows] == [12]


@pytest.mark.parametrize("invalid", [{"version_id": "latest"}, {"version_id": " "}, {"as_of_ms": True},
                                    {"as_of_ms": "1"}, {"exploratory": "true"}])
def test_v6_requires_pinned_id_and_typed_cutoff(invalid):
    with pytest.raises(ValidationError):
        YahooV6Request(**{"version_id": "gen-1", "as_of_ms": ms(9), **invalid})


def test_strict_v6_cannot_claim_modeled_availability():
    fields = dict(symbols=["AAPL"], start=at(1), end=at(9), yahoo_v6={"version_id": "gen-1", "as_of_ms": ms(9)},
                  availability_policy="modeled_bar_end_plus_delay")
    with pytest.raises(ValidationError, match="explicit exploration"):
        StockDatasetRequest(**fields)


def test_v6_contract_defaults_to_observed():
    start = datetime(2024, 1, 1, tzinfo=timezone.utc)
    end = datetime(2024, 1, 5, tzinfo=timezone.utc)
    request = StockDatasetRequest(
        source="yahoo", symbols=["AAPL"], start=start, end=end,
        yahoo_v6=YahooV6Request(version_id="gen-1", as_of_ms=1_704_400_000_000),
    )
    assert request.availability_policy == "observed"


@pytest.mark.parametrize("reader", READERS)
def test_complete_universe_removal_applies_at_session_close(tmp_path, monkeypatch, reader):
    archive = _archive(tmp_path, monkeypatch, validUntil=None, bars=[
        (2, "1d", 11, at(3)), (3, "1d", 12, at(4)),
    ], member_updates=[{"versionId": "mv-2", "id": "US:MSFT", "symbol": "MSFT",
                        "observedAt": ms(3), "availableAt": ms(3)}],
        universes=[{"completeUniverse": True, "versionId": "mv-2", "market": "US",
                    "observedAt": ms(3), "availableAt": ms(3)}])
    batch = _read(archive, reader)
    assert [r.close for r in batch.rows] == [11]
    assert batch.quality["excluded"] == 1


@pytest.mark.parametrize(("status", "kind", "error", "pending"), [
    (200, "evidence", None, 1), (206, "body", None, 0), (200, "body", "failed", 0),
])
def test_pending_chart_uses_capture_status_not_object_kind(archive, status, kind, error, pending):
    from stock_quant.warehouse.queries import query

    with closing(sqlite3.connect(archive[0])) as db:
        db.execute("UPDATE yahoo_objects SET kind=?", (kind,))
        db.execute("""INSERT INTO yahoo_captures
            (run_id,id,task_key,dataset,scope_key,variant,method,host,path,query_json,fetched_at,
             http_status,byte_length,digest,body_text,redacted_paths_json,error)
            SELECT run_id,'extra','extra',dataset,scope_key,variant,method,host,path,query_json,fetched_at,
                   ?,byte_length,digest,body_text,redacted_paths_json,? FROM yahoo_captures WHERE id='c1'""",
                   (status, error))
        db.execute("""INSERT INTO yahoo_capture_refs SELECT 'r','extra',digest,0,8,CURRENT_TIMESTAMP
                      FROM yahoo_captures WHERE id='extra'""")
        result = query(db, "latest", {"query": "daily", "requireLatest": True})
        assert result["pendingCommits"] == pending
        assert bool(result["rows"]) == (pending == 0)


def test_delayed_complete_directory_preserves_its_own_member(tmp_path, monkeypatch):
    from stock_quant.warehouse.queries import query

    cut = {"versionId": "mv-2", "market": "US", "observedAt": ms(2), "availableAt": ms(3)}
    archive = _archive(tmp_path, monkeypatch, member_updates=[cut],
                       universes=[{**cut, "completeUniverse": True}])
    with closing(sqlite3.connect(archive[0])) as db:
        for day, version in [(2, "mv-1"), (3, "mv-2")]:
            rows = query(db, "latest", {"query": "members", "asOfMs": ms(day)})["rows"]
            assert [r["versionId"] for r in rows] == [version]
    for reader in READERS:
        assert [bar.close for bar in _read(archive, reader).rows] == [11, 12]


@pytest.mark.parametrize("damage", [
    "UPDATE yahoo_generations SET parent_id='other'",
    "UPDATE yahoo_inputs SET parser_version='other'",
    "UPDATE yahoo_inputs SET members_json='[]'",
    "DELETE FROM yahoo_generation_files WHERE dataset='daily'",
])
def test_damaged_publication_cannot_seed_increment_or_serve_query(archive, damage):
    from stock_quant.warehouse.queries import query

    with closing(sqlite3.connect(archive[0])) as db:
        db.execute(damage)
        with pytest.raises(ValueError):
            query(db, "latest", {"query": "daily", "requireLatest": True})
        with pytest.raises(ValueError):
            build("next", archive[1]["sqlite"], db, "gen-1")


def test_pinned_member_read_checks_partitions_once_across_batches(tmp_path, monkeypatch):
    from stock_quant.warehouse import queries

    archive = _archive(tmp_path, monkeypatch, member_updates=[
        {"id": f"US:AAPL:{i:04d}", "observedAt": ms(10), "availableAt": ms(10), "validUntil": None} for i in range(1000)
    ])
    checked = []
    original = queries._partition_files

    def counted(manifest, root, dataset):
        checked.append(dataset)
        return original(manifest, root, dataset)

    monkeypatch.setattr(queries, "_partition_files", counted)
    _read(archive, "warehouse")
    assert checked == ["members", "daily"]
    # Public pagination must also be deterministic when every symbol ties.
    with closing(sqlite3.connect(archive[0])) as db:
        cursor = None
        ids = []
        while True:
            page = queries.query(db, archive[1]["warehouse"], {"query": "members", "cursor": cursor})
            ids.extend(row["id"] for row in page["rows"])
            cursor = page["nextCursor"]
            if not cursor:
                break
        assert len(ids) == len(set(ids)) == 1001
