import json
import sqlite3

import pyarrow as pa
import pyarrow.parquet as pq
import pytest

from stock_quant.warehouse import queries

MINUTE = 60_000


def bar(interval="5m", minute=0, at=900_000, **changes):
    return {
        "market": "US", "symbol": "AAPL", "currency": "USD", "exchange": "NMS",
        "timestampMs": minute * MINUTE, "interval": interval, "observedAt": at, "availableAt": at,
        "verified": True, "closed": True, "regularSession": True, "comparisonEligible": True,
        "open": 10.0, "high": 12.0, "low": 9.0, "close": 11.0, "volume": 0,
        "runId": "r", "captureId": f"{interval}-{at}", **changes,
    }


def minutes(at=910_000):
    return [bar("1m", i, at) for i in range(5)]


@pytest.fixture(params=["sqlite", "parquet"])
def read(request, tmp_path, monkeypatch):
    db = sqlite3.connect(":memory:")
    db.executescript("""
        CREATE TABLE yahoo_generations(id, input_id, through);
        INSERT INTO yahoo_generations VALUES ('g','i',1), ('other','j',2);
        CREATE TABLE yahoo_inputs(id, library_id, through);
        INSERT INTO yahoo_inputs VALUES ('i','lib',1);
        CREATE TABLE yahoo_partition_rows(generation_id, dataset, market, row_key, row_json);
    """)
    path = tmp_path / "bars.parquet"
    if request.param == "parquet":
        monkeypatch.setattr(queries, "_load_manifest", lambda *_: ({"inputId": "i"}, tmp_path, []))
        monkeypatch.setattr(queries, "_partition_files", lambda *_: [path])

    def run(rows, **args):
        if request.param == "parquet":
            pq.write_table(pa.Table.from_pylist(rows), path)
        else:
            db.execute("DELETE FROM yahoo_partition_rows")
            db.executemany("INSERT INTO yahoo_partition_rows VALUES ('g','intraday',?,?,?)",
                           [(r["market"], i, json.dumps(r)) for i, r in enumerate(rows)])
        # The live projection and other generations must never supply evidence.
        db.executemany("INSERT INTO yahoo_partition_rows VALUES ('other','intraday','US',?,?)",
                       [(i, json.dumps(r)) for i, r in enumerate(minutes())])
        return queries.query(db, "g", {"query": "intraday", **args})

    yield run
    db.close()


def test_observations_default_and_bar_pagination(read):
    rows = [bar("5m", at=920_000, availableAt=930_000, close=10.5), bar(), bar(),
            bar("1m"), bar("2m"), bar("5m", at=940_000, verified=False)]
    raw = read(rows)
    assert raw["view"] == "observations"
    assert raw == read(rows, view="observations")
    assert len(raw["rows"]) == 6 and all("qualityStatus" not in r for r in raw["rows"])
    req = dict(view="bars", limit=2, expectedCount=3, asOfMs=929_999)
    first = read(rows, **req)
    assert first["view"] == "bars"
    assert [r["interval"] for r in first["rows"]] == ["1m", "2m"]
    assert first["excludedCount"] == first["missingCount"] == 0
    cursor = first["nextCursor"]
    assert cursor
    second = read(rows, **req, cursor=cursor)
    assert second["nextCursor"] is None
    assert [r["close"] for r in second["rows"]] == [11]
    assert read(rows, view="bars", asOfMs=930_000)["rows"][-1]["close"] == 10.5
    assert read(rows, view="bars")["rows"][-1]["close"] == 10.5
    for change in [dict(view="observations"), dict(requireCorroboration=True), dict(asOfMs=930_000)]:
        with pytest.raises(ValueError, match="cursor"):
            read(rows, **{**req, **change}, cursor=cursor)


def test_as_of_quality_and_repair_use_full_window_before_paging(read):
    rows = [bar(volume=4, open=10.5), *minutes(), bar(at=930_000, availableAt=940_000)]
    rows[5]["availableAt"] = 920_000
    req = dict(view="bars", toMs=1, expectedCount=2, limit=1)
    early = read(rows, **req, asOfMs=919_999)
    assert early["rows"][0]["interval"] == "1m"
    five = read(rows, **req, asOfMs=919_999, cursor=early["nextCursor"])["rows"][0]
    assert five["qualityStatus"] == "unconfirmed" and five["qualityEffectiveAt"] == 900_000
    strict = read(rows, **req, asOfMs=919_999, requireCorroboration=True)
    assert strict["nextCursor"] is None and strict["rows"] == early["rows"]
    assert strict["missingCount"] == strict["excludedCount"] == 1
    assert strict["qualityGaps"][0]["qualityStatus"] == "unconfirmed"
    for cutoff in (920_000, 939_999):
        disputed = read(rows, **req, asOfMs=cutoff)
        assert disputed["rows"] == early["rows"] and disputed["nextCursor"] is None
        assert disputed["missingCount"] == disputed["excludedCount"] == 1
        gap, = disputed["qualityGaps"]
        assert gap["qualityStatus"] == "disputed" and gap["timestampMs"] == 0
        assert gap["differenceFields"] == ["open", "volume"]
        assert gap["qualityEffectiveAt"] == 920_000
        assert gap["captureId"] == "5m-900000"
    fixed = read(rows, view="bars", toMs=1, asOfMs=940_000, requireCorroboration=True)
    assert fixed["qualityGaps"] == [] and fixed["excludedCount"] == 0
    five = fixed["rows"][-1]
    assert five["qualityStatus"] == "consistent" and five["qualityEffectiveAt"] == 940_000
    assert five["volume"] == 0 and five["observedAt"] == 930_000


def test_minute_revision_float32_and_exact_volume(read):
    one = minutes()
    one[0].update(open=10.0000001, volume=2**31)
    one[1].update(open=10.5, close=10.5, volume=1)
    one[2].update(high=13.0, low=8.0)
    rows = [*one, one[0], bar(at=920_000, high=13.0, low=8.0, volume=2**31 + 1),
            bar("1m", 4, 930_000, high=14.0, low=7.0, close=10.5, volume=1)]
    req = dict(view="bars", toMs=1, requireCorroboration=True)
    assert read(rows, **req, asOfMs=929_999)["rows"][-1]["qualityStatus"] == "consistent"
    late = read(rows, **req, asOfMs=930_000)
    assert late["qualityGaps"][0]["differenceFields"] == ["high", "low", "close", "volume"]
    assert late["qualityGaps"][0]["qualityEffectiveAt"] == 930_000


@pytest.mark.parametrize("change", [
    {"currency": "HKD"}, {"market": "HK"}, {"symbol": "MSFT"}, {"exchange": "NYQ"},
    {"comparisonEligible": False}, {"regularSession": False}, {"closed": False},
    {"volume": None}, {"volume": 0.5}, {"timestampMs": 4 * MINUTE + 1}, {"high": None},
])
def test_incomplete_or_incompatible_minutes_are_unconfirmed(read, change):
    rows = [bar(), *minutes()]
    rows[-1].update(change)
    result = read(rows, view="bars", toMs=1)
    assert result["rows"][-1]["qualityStatus"] == "unconfirmed"


def test_legacy_and_ineligible_native_bars_never_confirm(read):
    for rows in ([bar(comparisonEligible=False), *minutes()], [bar(), *minutes()]):
        if rows[0]["comparisonEligible"]:
            for row in rows:
                row.pop("comparisonEligible")
        assert read(rows, view="bars", toMs=1)["rows"][-1]["qualityStatus"] == "unconfirmed"
        assert len(read(rows, view="bars", requireCorroboration=True)["rows"]) == 5
    for key in ("regularSession", "observedAt"):
        legacy = bar()
        legacy.pop(key)
        with pytest.raises(ValueError, match="rebuild"):
            read([legacy], view="bars")


@pytest.mark.parametrize("conflict", [bar(volume=1), bar("1m", 4, 910_000, close=10.5)])
def test_ties_checked_before_paging_including_evidence_after_end(read, conflict):
    rows = [bar(), *minutes(), dict(conflict, availableAt=950_000)]
    assert read(rows, view="bars", limit=1, toMs=1, asOfMs=949_999)["nextCursor"]
    with pytest.raises(ValueError, match="conflicting intraday"):
        read(rows, view="bars", limit=1, toMs=1, asOfMs=950_000)
    assert len(read(rows)["rows"]) == 7


@pytest.mark.parametrize("args", [
    {"query": "intraday", "view": "all"}, {"query": "daily", "view": "bars"},
    {"query": "intraday", "requireCorroboration": True},
    {"query": "intraday", "view": "bars", "requireCorroboration": 1},
])
def test_invalid_view_combinations(args):
    with pytest.raises(ValueError, match="view|requireCorroboration"):
        queries._parse_request(args)


def test_gap_sample_bounded_but_counts_and_paging_exact(read):
    rows = [bar(symbol=f"S{i:03}") for i in range(25)] + [bar("2m"), bar("1m")]
    req = dict(view="bars", requireCorroboration=True, limit=1)
    first = read(rows, **req)
    assert first["qualityGapCount"] == first["excludedCount"] == first["missingCount"] == 25
    assert first["qualityGapsTruncated"] is True
    assert [g["symbol"] for g in first["qualityGaps"]] == [f"S{i:03}" for i in range(20)]
    second = read(rows, **req, cursor=first["nextCursor"])
    assert second["nextCursor"] is None and second["qualityGaps"] == first["qualityGaps"]
    assert [first["rows"][0]["interval"], second["rows"][0]["interval"]] == ["1m", "2m"]
    exact = read(rows[:20], **req)
    assert exact["qualityGapCount"] == 20 and exact["qualityGapsTruncated"] is False


def test_volume_sum_must_remain_a_safe_integer(read):
    rows = [bar(volume=2**53 - 1), *minutes()]
    rows[1]["volume"] = 2**53 - 1
    assert read(rows, view="bars", toMs=1)["rows"][-1]["qualityStatus"] == "consistent"
    rows[4]["volume"] = 1
    assert read(rows, view="bars", toMs=1)["rows"][-1]["qualityStatus"] == "unconfirmed"


@pytest.mark.parametrize("conflict", [bar(volume=1), bar("1m", 4, 910_000, close=10.5)])
def test_only_latest_visible_clock_can_conflict(read, conflict):
    fixed = bar(conflict["interval"], conflict["timestampMs"] // MINUTE, 950_000)
    for rows in ([fixed, bar(), *minutes(), conflict], [conflict, bar(), *minutes(), fixed]):
        with pytest.raises(ValueError, match="conflicting intraday"):
            read(rows, view="bars", toMs=1, asOfMs=949_999)
        assert read(rows, view="bars", toMs=1, asOfMs=950_000)["rows"][-1]["qualityStatus"] == "consistent"


def test_three_rounds_of_native_bars_page_once_per_key(read):
    rows = [bar(minute=5 * i, at=24_000_000 + revision, volume=i + revision)
            for i in reversed(range(78)) for revision in (2, 0, 1)]
    req = dict(view="bars", limit=17, expectedCount=78, symbols=["aapl"], market="us")
    for revision in range(3):
        cursor, page = None, []
        while True:
            result = read(rows, **req, asOfMs=24_000_000 + revision, cursor=cursor)
            assert result["excludedCount"] == result["missingCount"] == 0
            page.extend(result["rows"])
            cursor = result["nextCursor"]
            if cursor is None:
                break
        assert [r["volume"] for r in page] == [i + revision for i in range(78)]
    assert len(read(rows)["rows"]) == 234


def test_same_clock_comparison_eligibility_cannot_be_cherry_picked(read):
    with pytest.raises(ValueError, match="conflicting intraday"):
        read([bar(), *minutes(), bar(comparisonEligible=False)], view="bars")


def test_outside_window_conflict_unrelated_to_visible_five_is_ignored(read):
    rows = [bar("1m"), bar("1m", 1), bar("1m", 1, volume=1)]
    assert len(read(rows, view="bars", toMs=1)["rows"]) == 1
