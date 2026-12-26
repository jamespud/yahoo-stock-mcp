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
        CREATE TABLE yahoo_generations(id, input_id, through, parent_id);
        CREATE TABLE yahoo_generation_jobs(input_id, state);
        INSERT INTO yahoo_generations VALUES ('g','i',1,NULL), ('other','j',2,'g');
        CREATE TABLE yahoo_inputs(id, library_id, through);
        INSERT INTO yahoo_inputs VALUES ('i','lib',1), ('j','lib',2);
        CREATE TABLE yahoo_partition_rows(generation_id, dataset, market, row_key, row_json);
    """)
    paths = {}
    if request.param == "parquet":
        def manifest(conn, generation, through):
            return {"inputId": "i" if generation == "g" else "j"}, tmp_path / generation, []

        monkeypatch.setattr(queries, "_load_manifest", manifest)
        monkeypatch.setattr(queries, "_partition_files", lambda _, root, dataset: paths[root.name])

    def publish(generation, rows, split_at=None):
        if request.param == "parquet":
            paths[generation] = []
            parts = [rows] if split_at is None else [rows[:split_at], rows[split_at:]]
            for i, part in enumerate(parts):
                path = tmp_path / f"{generation}-{i}.parquet"
                pq.write_table(pa.Table.from_pylist(part), path)
                paths[generation].append(path)
        else:
            db.execute("DELETE FROM yahoo_partition_rows WHERE generation_id=?", (generation,))
            db.executemany("INSERT INTO yahoo_partition_rows VALUES (?,'intraday',?,?,?)",
                           [(generation, r["market"], i, json.dumps(r)) for i, r in enumerate(rows)])

    # Other generations must never supply evidence to a pinned query.
    publish("other", minutes())

    def run(rows=None, *, split_at=None, generation="g", **args):
        if rows is not None:
            publish(generation, rows, split_at)
        return queries.query(db, generation, {"query": "intraday", **args})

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
        assert disputed["rows"] == [dict(early["rows"][0], disputedWindowStartMs=0)]
        assert disputed["nextCursor"] is None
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
    rows = [bar(comparisonEligible=False), *minutes()]
    assert read(rows, view="bars", toMs=1)["rows"][-1]["qualityStatus"] == "unconfirmed"
    assert len(read(rows, view="bars", requireCorroboration=True)["rows"]) == 5
    for key in ("regularSession", "observedAt", "comparisonEligible", "captureId", "runId", "volume"):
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


def test_disputed_minutes_excluded_before_seventeen_row_pages(read):
    # 390 minutes, 78 native windows, one extra share in each of 19 windows.
    rows = [bar("1m", i, 24_000_000, volume=1) for i in range(390)]
    rows += [bar("5m", i * 5, 25_000_000, volume=6 if i < 19 else 5) for i in range(78)]
    req = dict(view="bars", limit=17, expectedCount=468)
    default = read(rows, **{**req, "limit": 500})
    assert sum(r["interval"] == "1m" for r in default["rows"]) == 390
    assert default["qualityGapCount"] == 19
    cursor, returned = None, []
    while True:
        result = read(**req, excludeDisputedMinutes=True, cursor=cursor)
        returned.extend((r["timestampMs"], r["interval"], r["volume"]) for r in result["rows"])
        cursor = result["nextCursor"]
        assert result["qualityGapCount"] == result["excludedCount"] == result["missingCount"] == 114
        assert result["minuteRisk"] == {**default["minuteRisk"], "excludedCount": 95}
        if cursor is None:
            break
        assert len(result["rows"]) == 17
    expected = [(i * MINUTE, "1m", 1) for i in range(95, 390)]
    expected += [(i * MINUTE, "5m", 5) for i in range(95, 390, 5)]
    assert returned == sorted(expected)
    assert default["minuteRisk"]["affectedCount"] == 95
    assert default["minuteRisk"]["windowCount"] == 19
    assert default["minuteRisk"]["excludedCount"] == 0
    assert [r["disputedWindowStartMs"] for r in default["rows"] if "disputedWindowStartMs" in r] == [
        (i // 5) * 5 * MINUTE for i in range(95)
    ]


NO_RISK = dict(affectedCount=0, windowCount=0, excludedCount=0, windows=[], truncated=False)


@pytest.mark.parametrize("exclude,corroborate,counts", [
    (False, False, (5, 1, 1)), (False, True, (5, 0, 2)),
    (True, False, (0, 1, 6)), (True, True, (0, 0, 7)),
])
def test_minute_exclusion_is_independent_of_corroboration(read, exclude, corroborate, counts):
    rows = [bar(volume=1), *minutes(), bar(minute=5), *minutes(), bar(volume=1)]
    result = read(rows, view="bars", excludeDisputedMinutes=exclude, requireCorroboration=corroborate)
    one, five, missing = counts
    assert [r["interval"] for r in result["rows"]] == ["1m"] * one + ["5m"] * five
    assert result["qualityGapCount"] == result["excludedCount"] == result["missingCount"] == missing
    assert result["minuteRisk"]["affectedCount"] == 5
    assert result["minuteRisk"]["excludedCount"] == 5 - one
    assert result["minuteRisk"]["windowCount"] == 1
    assert len({(g["interval"], g["timestampMs"]) for g in result["qualityGaps"]}) == missing
    raw = read()
    assert len(raw["rows"]) == 13 and "minuteRisk" not in raw
    assert all("disputedWindowStartMs" not in r for r in raw["rows"])


def test_cut_range_across_partitions_uses_only_pinned_visible_evidence(read):
    # Actual native start is off the five-minute grid. Only minute 4 is requested.
    rows = [bar(minute=2, volume=1, open=11), *[bar("1m", i) for i in range(2, 7)]]
    rows[-1]["availableAt"] = 910_000
    rows += [bar("1m", 2, 920_000, open=11, volume=1, availableAt=930_000)]
    req = dict(view="bars", fromMs=3 * MINUTE + 1, toMs=4 * MINUTE + 1, expectedCount=1)
    early = read(rows, split_at=3, **req, asOfMs=909_999)
    assert early["minuteRisk"] == NO_RISK
    expected = dict(market="US", symbol="AAPL", windowStartMs=120_000, differenceFields=["open", "volume"],
                    qualityEffectiveAt=910_000, runId="r", captureId="5m-900000")
    for cutoff in (910_000, 929_999):
        hit = read(**req, asOfMs=cutoff)
        assert hit["minuteRisk"] == dict(affectedCount=1, windowCount=1, excludedCount=0,
                                         windows=[expected], truncated=False)
        assert hit["rows"] == [dict(early["rows"][0], disputedWindowStartMs=120_000)]
        assert hit["excludedCount"] == hit["qualityGapCount"] == hit["missingCount"] == 0
        filtered = read(**req, asOfMs=cutoff, excludeDisputedMinutes=True)
        assert filtered["rows"] == [] and filtered["nextCursor"] is None
        assert filtered["minuteRisk"] == {**hit["minuteRisk"], "excludedCount": 1}
        assert filtered["excludedCount"] == filtered["qualityGapCount"] == filtered["missingCount"] == 1
        gap, = filtered["qualityGaps"]
        assert gap["interval"] == "1m" and gap["timestampMs"] == 240_000
        assert gap["disputedWindowStartMs"] == 120_000
    assert read(**req, asOfMs=930_000)["minuteRisk"] == NO_RISK
    assert read(**req)["rows"] == early["rows"]


def test_disputes_deduplicated_across_overlapping_windows_and_truncated_per_instrument(read):
    rows = [dict(r, symbol=f"S{i:02}") for i in reversed(range(21))
            for r in [bar(volume=1), *minutes()]]
    rows += [bar(minute=1, volume=1, symbol="S00"), bar("1m", 5, symbol="S00")]
    result = read(rows, view="bars")
    risk = result["minuteRisk"]
    assert risk["truncated"] and risk["affectedCount"] == 106 and risk["windowCount"] == 22
    assert [(w["symbol"], w["windowStartMs"]) for w in risk["windows"]] == [
        ("S00", 0), ("S00", MINUTE), *[(f"S{i:02}", 0) for i in range(1, 19)]
    ]
    assert len(result["rows"]) == 106 and result["rows"][-1]["disputedWindowStartMs"] == 0
    strict = read(view="bars", excludeDisputedMinutes=True)
    assert strict["rows"] == [] and strict["qualityGapCount"] == strict["excludedCount"] == 128
    assert strict["minuteRisk"] == {**risk, "excludedCount": 106}


def test_only_relevant_edge_conflicts_fail(read):
    req = dict(view="bars", fromMs=3 * MINUTE, toMs=3 * MINUTE + 1)
    unrelated = [bar("2m", 3), bar(), bar(volume=1), bar("1m", 4), bar("1m", 4, volume=1)]
    for extra in ([], [bar("1m", 3, verified=False)], [bar("1m", 3, at=950_000)]):
        page = read(unrelated + extra, **req, asOfMs=940_000)
        assert page["minuteRisk"] == NO_RISK and len(page["rows"]) == 1
        assert page["excludedCount"] == len(extra) and page["qualityGapCount"] == 0
    for tie in (bar(volume=1), bar("1m", 1, 910_000, volume=1), bar("1m", 4, 910_000, volume=1)):
        with pytest.raises(ValueError, match="conflicting intraday"):
            read([bar(), *minutes(), tie], **req)
    # A hidden earlier window can have completely different millisecond alignment.
    shifted = [bar(timestampMs=1), bar(timestampMs=1, volume=1)]
    assert read([*shifted, *minutes()], **req)["minuteRisk"] == NO_RISK


def test_latest_visible_incomparable_minute_does_not_revive_an_old_dispute(read):
    rows = [bar(volume=1), *minutes(), bar("1m", 0, 940_000, comparisonEligible=False, availableAt=930_000)]
    req = dict(view="bars", fromMs=4 * MINUTE, excludeDisputedMinutes=True)
    assert read(rows, **req, asOfMs=939_999)["rows"] == []
    assert read(**req, asOfMs=940_000)["minuteRisk"] == NO_RISK
    assert len(read(**req)["rows"]) == 1


def test_pinned_risk_survives_repair_and_require_latest_returns_no_stale_summary(read):
    original = read([bar(volume=1), *minutes()], view="bars", limit=1)
    repaired = read([bar(), *minutes()], generation="other", view="bars", requireLatest=True)
    assert repaired["minuteRisk"] == NO_RISK and len(repaired["rows"]) == 6
    second = read(view="bars", cursor=original["nextCursor"], limit=1)
    assert second["minuteRisk"] == original["minuteRisk"]
    assert second["rows"][0]["disputedWindowStartMs"] == 0
    stale = read(view="bars", requireLatest=True)
    assert stale["state"] == "not_ready" and stale["rows"] == [] and stale["nextCursor"] is None
    assert stale["minuteRisk"] == NO_RISK and stale["qualityGaps"] == []
    assert stale["qualityGapCount"] == stale["excludedCount"] == 0 and stale["gaps"] == ["not_ready"]


def test_legacy_and_changed_minute_filter_cursors_require_restart(read):
    # Opaque cursor emitted by 3819efb for this first page.
    old = "eyJ2IjoxLCJnZW5lcmF0aW9uSWQiOiJnIiwib2Zmc2V0IjoxLCJiaW5kaW5nIjoiYTJhMGZhMjAwYjU5OGQ3OTlkNDE2MzgwIn0"
    first = read(minutes(), view="bars", limit=1)
    with pytest.raises(ValueError, match="restart"):
        read(view="bars", limit=1, cursor=old)
    cursor = first["nextCursor"]
    assert read(view="bars", cursor=cursor, excludeDisputedMinutes=False)["rows"][0]["timestampMs"] == MINUTE
    with pytest.raises(ValueError, match="restart"):
        read(view="bars", cursor=cursor, excludeDisputedMinutes=True)


@pytest.mark.parametrize("args", [
    {"query": "daily"}, {}, {"view": "observations"}, {"view": "bars", "excludeDisputedMinutes": 1},
    {"view": "bars", "excludeDisputedMinutes": None}, {"view": "bars", "excludeDisputedMinutes": "false"},
])
def test_minute_filter_rejects_wrong_view_or_type(read, args):
    with pytest.raises(ValueError, match="excludeDisputedMinutes.*boolean"):
        read(minutes(), **{"excludeDisputedMinutes": False, **args})


def test_unbound_offset_cannot_resume_filtered_bars(read):
    with pytest.raises(ValueError, match="restart"):
        read(minutes(), view="bars", cursor=1)


def test_mixed_legacy_partition_cannot_hide_missing_columns_in_union(read):
    rows = [bar(volume=1), *minutes()]
    rows[-1].pop("volume")
    with pytest.raises(ValueError, match="rebuild"):
        read(rows, split_at=5, view="bars")


def test_empty_warehouse_has_no_minute_risk():
    db = sqlite3.connect(":memory:")
    try:
        db.execute("CREATE TABLE yahoo_generations(id)")
        result = queries.query(db, "latest", {"query": "intraday", "view": "bars"})
        assert result["state"] == "not_ready" and result["minuteRisk"] == NO_RISK
    finally:
        db.close()


def test_incomparable_request_minute_does_not_pull_hidden_conflicts(read):
    rows = [bar(), bar(volume=1), *minutes()]
    rows[-1]["comparisonEligible"] = False
    result = read(rows, view="bars", fromMs=4 * MINUTE)
    assert result["minuteRisk"] == NO_RISK and result["rows"] == [rows[-1]]


def test_non_yahoo_minute_cannot_create_a_dispute(read):
    rows = [dict(row, source="yahoo") for row in [bar(volume=1), *minutes()]]
    rows[-1]["source"] = "investing"
    result = read(rows, view="bars", excludeDisputedMinutes=True)
    assert result["minuteRisk"] == NO_RISK and len(result["rows"]) == 6
    assert result["rows"][1]["qualityStatus"] == "unconfirmed"


def test_minute_risk_uses_integer_milliseconds(read):
    rows = [dict(row, timestampMs=float(row["timestampMs"]), availableAt=float(row["availableAt"]))
            for row in [bar(volume=1), *minutes()]]
    result = read(rows, view="bars")
    window, = result["minuteRisk"]["windows"]
    assert type(window["windowStartMs"]) is int and type(window["qualityEffectiveAt"]) is int
    assert all(type(row["disputedWindowStartMs"]) is int for row in result["rows"])


def test_four_sessions_including_early_close_use_native_yahoo_evidence(read):
    from stock_quant.warehouse.partitions import _extract_chart

    # Synthetic Dec 21-24 sessions. Distribute the 68 mismatches across all
    # four days, including the shortened last session.
    rows = []
    for day, (length, disputes) in enumerate([(390, 19), (390, 19), (390, 19), (210, 11)]):
        start = 1_797_863_400 + day * 86_400
        end = start + length * 60
        meta = dict(symbol="AAPL", currency="USD", exchangeName="NMS",
                    tradingPeriods={"regular": [[dict(start=start, end=end)]]})
        for interval, step in (("1m", 1), ("5m", 5)):
            capture = dict(scope_key="symbol:AAPL", fetched_at="2026-12-25T12:00:00.123Z",
                           run_id="r", capture_id=f"{day}-{interval}",
                           query=dict(interval=interval, period1=start, period2=end))
            stamps = list(range(start, end + 1, step * 60))  # includes closing quote
            quote = {field: [10] * len(stamps) for field in ("open", "high", "low", "close")}
            quote["volume"] = [step + int(step == 5 and i < disputes) for i in range(len(stamps))]
            result = dict(meta=meta, timestamp=stamps, indicators=dict(quote=[quote]))
            rows.extend(r["row"] for r in _extract_chart(capture, {"chart": {"result": [result]}}))

    first = read(rows, view="bars", split_at=468)
    for exclude, one, gaps in [(False, 1380, 68), (True, 1040, 408)]:
        returned = []
        page = read(view="bars", excludeDisputedMinutes=True) if exclude else first
        while True:
            assert page["minuteRisk"]["affectedCount"] == 340
            assert page["minuteRisk"]["windowCount"] == 68
            assert page["qualityGapCount"] == page["excludedCount"] == page["missingCount"] == gaps
            returned.extend(page["rows"])
            if page["nextCursor"] is None:
                break
            page = read(view="bars", cursor=page["nextCursor"], excludeDisputedMinutes=exclude)
        assert sum(r["interval"] == "1m" for r in returned) == one
        assert sum(r["interval"] == "5m" for r in returned) == 208


def test_ineligible_hidden_five_cannot_pull_a_hidden_minute_conflict(read):
    rows = [bar(comparisonEligible=False), *minutes(), bar("1m", 1, 910_000, volume=1)]
    result = read(rows, view="bars", fromMs=4 * MINUTE)
    assert result["minuteRisk"] == NO_RISK and result["rows"] == [rows[5]]


def test_same_market_without_venue_preserves_native_dispute(read):
    # Some Yahoo charts resolve their market from the region and currency only.
    rows = [dict(row, exchange="") for row in [bar(volume=1), *minutes()]]
    result = read(rows, view="bars")
    assert result["qualityGapCount"] == 1
    assert result["minuteRisk"]["affectedCount"] == 5
    assert all(row["interval"] == "1m" for row in result["rows"])
    strict = read(view="bars", excludeDisputedMinutes=True)
    assert strict["rows"] == []
    assert strict["qualityGapCount"] == 6
