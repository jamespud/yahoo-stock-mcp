import json
import subprocess
from datetime import date, timedelta
from shutil import copytree

import pytest

from stock_quant.public_data import access, capture
from stock_quant.public_data.snapshot import read, sync, verify


def plan(dataset, **options):
    return dict(dict(datasets=[dataset], ciks=[], volumes=[], settlements=[], years=[],
                     vintages=[], series=[], through="2021-06-15"), **options)


@pytest.fixture
def sample(tmp_path, monkeypatch):
    def get(url, **kwargs):
        vintage = url.split("=")[-1].replace("-", "")
        return f"observation_date,UNRATE_{vintage}\n2020-04-01,14\n2020-05-01,13.2\n".encode()

    monkeypatch.setattr(capture, "get", get)
    monkeypatch.setattr(capture.time, "sleep", lambda _: None)
    root = tmp_path / "sample"
    sync(root, plan("alfred", vintages=["2020-06-15", "2021-06-15"], series=["UNRATE"]))
    return root


@pytest.mark.parametrize("field", ["first", "last", "key", "observed"])
def test_verify_rejects_incorrect_metadata(sample, field):
    file = sample / "manifest.json"
    manifest = json.loads(file.read_bytes())
    part = next(iter(manifest["parts"].values()))
    (manifest if field == "observed" else part)[field] = "1999-01-01"
    file.write_text(json.dumps(manifest))
    with pytest.raises(ValueError):
        verify(sample)


def test_resume_rejects_leftover_before_publication(sample):
    stage = copytree(sample, sample.parent / ".resume.partial")
    (stage / "extra.parquet").write_bytes(b"leftover")
    target = sample.parent / "resume"
    with pytest.raises(ValueError, match="inventory"):
        sync(target, json.loads((stage / "plan.json").read_bytes()), resume=True)
    assert stage.exists() and not target.exists()


def test_bad_snapshot_does_not_hide_healthy_peers(sample):
    bad = copytree(sample, sample.parent / "broken")
    next(bad.glob("*.parquet")).unlink()
    result = access.catalog(sample.parent)
    assert [row["snapshot"] for row in result["rows"]] == ["sample"]
    assert result["invalidSnapshots"] == ["broken"]
    with pytest.raises(ValueError):
        access.catalog(sample.parent, snapshot="broken")


def test_query_budget_applies_before_decoding_even_for_one_row(sample, monkeypatch):
    monkeypatch.setattr(access, "MAX_SCAN_ROWS", 2, raising=False)
    with pytest.raises(ValueError, match="budget"):
        access.query(sample.parent, snapshot="sample", dataset="alfred", limit=1)
    page = access.query(sample.parent, snapshot="sample", dataset="alfred",
                        key="UNRATE-2020-06-15", filters={"value": "14"}, limit=1)
    assert page["total"] == 1


def test_numeric_filter_matches_integral_float(sample):
    page = access.query(sample.parent, snapshot="sample", dataset="alfred", filters={"value": "14"})
    assert page["total"] == 2


def test_boolean_filters_preserve_symbol_text(tmp_path, monkeypatch):
    def get(url, **kwargs):
        column = "Symbol" if "nasdaqlisted" in url else "ACT Symbol"
        symbol = "001" if column == "Symbol" else "002"
        return (f"{column}|Security Name|ETF|Test Issue|Round Lot Size\n{symbol}|Example|Y|N|100\n"
                "File Creation Time: 0615202112:00|\n").encode()

    monkeypatch.setattr(capture, "get", get)
    sync(tmp_path / "list", plan("nasdaq"))
    filters = {"symbol": "001", "etf": "true", "test": "false"}
    assert access.query(tmp_path, snapshot="list", dataset="nasdaq", filters=filters)["total"] == 1
    filters["symbol"] = "1"
    assert access.query(tmp_path, snapshot="list", dataset="nasdaq", filters=filters)["total"] == 0


@pytest.mark.parametrize("dataset", ["effr", "sofr"])
def test_rates_reject_out_of_range_response(tmp_path, monkeypatch, dataset):
    row = dict(type=dataset.upper(), effectiveDate="2021-06-16", percentRate=1, revisionIndicator="")
    monkeypatch.setattr(capture, "get", lambda *a, **kw: json.dumps({"refRates": [row]}).encode())
    with pytest.raises(ValueError, match="range"):
        sync(tmp_path / "bad", plan(dataset))


def test_finra_short_page_does_not_truncate_following_rows(tmp_path, monkeypatch):
    day = "2021-06-15"
    rows = [dict(symbolCode=s, currentShortPositionQuantity=1, settlementDate=day) for s in "AB"]

    def run(args, **kwargs):
        payload = json.loads(args[args.index("--data") + 1])
        offset = payload["offset"]
        assert offset < len(rows)
        body = json.dumps(rows[offset:offset + 1]).encode()
        return subprocess.CompletedProcess(args, 0, body + b"\n2\n200")

    monkeypatch.setattr(subprocess, "run", run)
    root = tmp_path / "finra"
    sync(root, plan("short_interest", settlements=[day]))
    assert read(root, "short_interest").symbol.tolist() == ["A", "B"]


def test_finra_changed_total_stops_publication(tmp_path, monkeypatch):
    day = "2021-06-15"

    def get(url, payload, response_info, **kwargs):
        offset = payload["offset"]
        response_info["record_total"] = 3 - offset
        return json.dumps([dict(symbolCode=str(offset), currentShortPositionQuantity=1,
                                settlementDate=day)] if offset < 2 else []).encode()

    monkeypatch.setattr(capture, "get", get)
    with pytest.raises(ValueError, match="total"):
        sync(tmp_path / "bad", plan("short_interest", settlements=[day]))
    assert not (tmp_path / "bad").exists()


def test_catalog_isolates_incomplete_partition_metadata(sample):
    bad = copytree(sample, sample.parent / "incomplete")
    file = bad / "manifest.json"
    manifest = json.loads(file.read_bytes())
    del next(iter(manifest["parts"].values()))["rows"]
    file.write_text(json.dumps(manifest))
    assert access.catalog(sample.parent)["invalidSnapshots"] == ["incomplete"]


@pytest.mark.parametrize("budget", ["MAX_PARTS", "MAX_FILE_BYTES", "MAX_DECODED_BYTES"])
def test_query_respects_other_scan_limits(sample, monkeypatch, budget):
    monkeypatch.setattr(access, budget, 1)
    with pytest.raises(ValueError, match="budget"):
        access.query(sample.parent, snapshot="sample", dataset="alfred", limit=1)


def test_batch_selection_preserves_page_order(tmp_path, monkeypatch):
    start = date(2018, 1, 1)
    csv = "observation_date,UNRATE_20210615\n" + "".join(
        f"{start + timedelta(days=i)},{i}\n" for i in range(1030))
    monkeypatch.setattr(capture, "get", lambda *a, **kw: csv.encode())
    sync(tmp_path / "big", plan("alfred", vintages=["2021-06-15"], series=["UNRATE"]))
    result = access.query(tmp_path, snapshot="big", dataset="alfred", offset=4, limit=4)
    assert [r["value"] for r in result["rows"]] == [1025, 1024, 1023, 1022]


@pytest.mark.parametrize("missing_plan", [True, False])
def test_resume_rejects_unrelated_requests(sample, missing_plan):
    stage = copytree(sample, sample.parent / ".retry.partial")
    plan_file = stage / "plan.json"
    original = json.loads(plan_file.read_bytes())
    if missing_plan:
        plan_file.unlink()
    requests = stage / "requests.json"
    records = json.loads(requests.read_bytes())
    name = next(iter(records))
    records["obsolete"] = records[name]
    (stage / "obsolete").write_bytes((stage / name).read_bytes())
    requests.write_text(json.dumps(records))
    with pytest.raises(ValueError, match="missing plan" if missing_plan else "request inventory"):
        sync(sample.parent / "retry", original, resume=True)
    assert stage.exists()


def test_numeric_filter_with_null_partition(tmp_path, monkeypatch):
    days = ["2021-05-14", "2021-06-15"]

    def get(url, payload, response_info, **kwargs):
        day = payload["compareFilters"][0]["fieldValue"]
        response_info["record_total"] = 1
        return json.dumps([dict(symbolCode="ABC", currentShortPositionQuantity=1,
                                settlementDate=day, changePercent=None if day == days[0] else 14.0)]).encode()

    monkeypatch.setattr(capture, "get", get)
    sync(tmp_path / "finra", plan("short_interest", settlements=days))
    result = access.query(tmp_path, snapshot="finra", dataset="short_interest", filters={"changePercent": "14"})
    assert [row["date"] for row in result["rows"]] == [days[1]]


def test_catalog_survives_unreadable_directory(sample, monkeypatch):
    blocked = sample.parent / "unreadable"
    blocked.mkdir()
    original = access.published

    def check(path):
        if path == blocked:
            raise PermissionError
        return original(path)

    monkeypatch.setattr(access, "published", check)
    result = access.catalog(sample.parent)
    assert result["invalidSnapshots"] == ["unreadable"]
    assert result["rows"][0]["snapshot"] == "sample"


def test_invalid_numeric_filter_rejected_even_when_cutoff_excludes_every_row(sample):
    with pytest.raises(ValueError):
        access.query(sample.parent, snapshot="sample", dataset="alfred",
                     asOf="2019-01-01", filters={"value": "abc"})
