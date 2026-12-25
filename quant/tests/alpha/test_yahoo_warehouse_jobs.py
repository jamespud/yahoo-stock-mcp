"""Yahoo v6 preparation jobs require the optional Alpha dependencies."""
from __future__ import annotations

import pytest
from pydantic import ValidationError

from stock_quant.alpha.contracts import StockDatasetRequest, YahooV6Request
from stock_quant.alpha.data.catalog import DatasetStore
from stock_quant.alpha.data.session_coverage import mapped_stock_calendar
from stock_quant.alpha.jobs.requests import PrepareStockDatasetJob
from stock_quant.jobs import JobStore, execute_job

from .test_yahoo_warehouse_adapter import READERS, _archive, _request, at, ms


def _prepare(tmp_path, request, **options):
    with JobStore(str(tmp_path / "registry.sqlite")) as jobs:
        job = jobs.submit_alpha({
            "kind": "prepare_dataset", "symbols": request.symbols,
            "start": request.start.isoformat(), "end": request.end.isoformat(),
            "yahoo_v6": request.yahoo_v6.model_dump(), **options,
        })
        assert execute_job(jobs, jobs.claim())
        dataset_id = jobs.get_result(job["job_id"], "dataset")["dataset_id"]
    store = DatasetStore(tmp_path / "registry.alpha")
    return store.load_manifest(dataset_id), [(r["close"], r["available_at"]) for r in store.read_rows(dataset_id)]


@pytest.mark.parametrize("reader", READERS)
def test_v6_preparation_preserves_evidence_and_admission_boundaries(tmp_path, monkeypatch, reader):
    archive = _archive(tmp_path, monkeypatch)
    manifest, rows = _prepare(tmp_path, _request(archive, reader))
    assert rows == [(11, at(3, 3)), (12, at(4, 3))]
    assert manifest.availability_policy == "observed"
    assert mapped_stock_calendar(manifest).id == manifest.data_quality["calendar_id"]
    assert manifest.data_quality["execution_validity_status"] == "BLOCKED"
    assert manifest.data_quality["version_id"] == archive[1][reader]
    assert manifest.data_quality["member_versions"] == ["mv-1"]


@pytest.mark.parametrize("reader", READERS)
@pytest.mark.parametrize("minute", [2, 5])
def test_prepare_job_applies_explicit_delay_without_backdating_observations(tmp_path, monkeypatch, reader, minute):
    archive = _archive(tmp_path, monkeypatch, bars=[
        (2, "1d", 11, at(3, 3)), (3, "1d", 12, at(3, 21, 1)),
    ])
    request = _request(archive, reader, exploratory=True, as_of_ms=ms(3, 21, minute))
    manifest, rows = _prepare(tmp_path, request, availability_policy="modeled_bar_end_plus_delay")
    expected = [(11, at(3, 3))]
    if minute == 5:
        expected.append((12, at(3, 21, 5)))
    assert rows == expected
    assert manifest.availability_policy == "modeled_bar_end_plus_delay"
    assert manifest.data_quality["excluded"] == (1 if minute == 2 else 0)
    assert manifest.data_quality["modeled_delay_seconds"] == 300
    assert manifest.data_quality["exploratory"] is True
    assert manifest.data_quality["execution_validity_status"] == "BLOCKED"


def test_strict_v6_job_cannot_claim_modeled_availability():
    fields = dict(symbols=["AAPL"], start=at(1), end=at(9), yahoo_v6={"version_id": "gen-1", "as_of_ms": ms(9)},
                  availability_policy="modeled_bar_end_plus_delay")
    with pytest.raises(ValidationError, match="explicit exploration"):
        PrepareStockDatasetJob(kind="prepare_dataset", **fields)


def test_v6_contract_defaults_to_observed_and_reaches_prepare_job():
    start, end = at(1), at(5)
    request = StockDatasetRequest(
        source="yahoo", symbols=["AAPL"], start=start, end=end,
        yahoo_v6=YahooV6Request(version_id="gen-1", as_of_ms=1_704_400_000_000),
    )
    job = PrepareStockDatasetJob(
        kind="prepare_dataset", source="yahoo", symbols=["AAPL"], start=start, end=end,
        yahoo_v6=request.yahoo_v6,
    )
    assert job.yahoo_v6 == request.yahoo_v6
    assert job.availability_policy == "observed"


def test_legacy_job_cannot_label_estimated_sqlite_times_as_observed():
    fields = dict(kind="prepare_dataset", symbols=["AAPL"], start=at(1), end=at(9))
    assert PrepareStockDatasetJob(**fields).availability_policy == "modeled_bar_end_plus_delay"
    with pytest.raises(ValidationError, match="yahoo_v6"):
        PrepareStockDatasetJob(**fields, availability_policy="observed")
