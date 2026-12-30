import json
from datetime import date

import pytest

from stock_quant.public_data import capture
from stock_quant.public_data.snapshot import read, sync


def macro_plan():
    return dict(datasets=["alfred"], vintages=["2020-06-15", "2021-06-15"], series=["UNRATE"],
                ciks=[], volumes=[], settlements=[], years=[], through="2021-06-15")


def test_vintages_and_tampering(tmp_path, monkeypatch):
    def get(url, **kwargs):
        vintage = url.split("=")[-1].replace("-", "")
        return f"observation_date,UNRATE_{vintage}\n2020-04-01,{14.7 if vintage.startswith('2020') else 14.8}\n".encode()

    monkeypatch.setattr(capture, "get", get)
    root = tmp_path / "sample"
    sync(root, macro_plan())
    assert read(root, "alfred", "2020-06-14").empty
    assert read(root, "alfred", "2020-06-15").value.tolist() == [14.7]
    assert read(root, "alfred", "2021-06-15").value.tolist() == [14.8]
    with pytest.raises(FileExistsError):
        sync(root, macro_plan())
    next(root.glob("*.parquet")).write_bytes(b"tamper")
    with pytest.raises(ValueError, match="checksum"):
        read(root, "alfred")


def test_wrong_vintage_never_published(tmp_path, monkeypatch):
    monkeypatch.setattr(capture, "get", lambda *a, **kw: b"observation_date,UNRATE\n2020-04-01,14.8")
    root = tmp_path / "bad"
    with pytest.raises(ValueError):
        sync(root, macro_plan())
    assert not root.exists()


def test_sec_amendment_and_unlinked_fact(tmp_path, monkeypatch):
    recent = dict(accessionNumber=["orig", "amend"], filingDate=["2020-03-01", "2020-05-01"],
                  acceptanceDateTime=["2020-03-01T12:00:00Z", "2020-05-01T12:00:00Z"],
                  form=["10-K", "10-K/A"])
    facts = [dict(accn=ref, end="2019-12-31", val=i, filed=day, form="10-K")
             for i, (ref, day) in enumerate(zip(["orig", "amend", "missing"],
                                               recent["filingDate"] + ["2020-03-01"]))]
    docs = iter([dict(cik=1, filings=dict(recent=recent, files=[])),
                 dict(cik=1, facts={"us-gaap": {"Assets": {"units": {"USD": facts}}}})])
    monkeypatch.setattr(capture, "get", lambda *a, **kw: json.dumps(next(docs)).encode())
    root = tmp_path / "sec"
    sync(root, dict(macro_plan(), datasets=["submissions", "companyfacts"], ciks=["0000000001"]))
    assert read(root, "companyfacts", "2020-03-01").empty
    assert read(root, "companyfacts", "2020-04-01").value.tolist() == [0]
    assert read(root, "companyfacts", "2020-06-01").value.tolist() == [0, 1]
    assert len(read(root, "companyfacts")) == 3


def test_resume_and_observation_cutoff(tmp_path, monkeypatch):
    calls = []
    data = b"Date|Symbol|ShortVolume|ShortExemptVolume|TotalVolume|Market\n20201228|A|1.5|0|3|N\n1\n"
    responses = iter([data, RuntimeError("offline"), data.replace(b"1228", b"1229")])

    def get(url, **kwargs):
        calls.append(url)
        result = next(responses)
        if isinstance(result, Exception):
            raise result
        return result

    monkeypatch.setattr(capture, "get", get)
    root = tmp_path / "sample"
    plan = dict(macro_plan(), datasets=["short_volume"], volumes=["2020-12-28", "2020-12-29"])
    with pytest.raises(RuntimeError):
        sync(root, plan)
    assert not root.exists()
    with pytest.raises(ValueError, match="identical plan"):
        sync(root, dict(plan, volumes=["2020-12-28"]), resume=True)
    sync(root, plan, resume=True)
    assert len(calls) == 3 and calls[-1] == calls[-2]
    assert read(root, "short_volume", "2020-12-29").empty
    assert read(root, "short_volume").short_volume.tolist() == [1.5, 1.5]


def test_missing_directory_trailer():
    from stock_quant.public_data.normalize import directory

    raw = b"Symbol|Security Name|ETF|Test Issue|Round Lot Size\nA|Example|N|N|100\n"
    with pytest.raises(ValueError):
        list(directory(lambda _: raw))


def test_finra_wrong_partition_and_duplicate():
    from stock_quant.public_data.normalize import interest, unique

    row = dict(symbolCode="A", currentShortPositionQuantity=1, settlementDate="2020-04-15")
    data = json.dumps([row, row])
    with pytest.raises(ValueError, match="wrong short interest"):
        list(interest(lambda _: data, "2020-04-30", ["page"]))
    with pytest.raises(ValueError, match="duplicate"):
        list(unique(interest(lambda _: data, "2020-04-15", ["page"]), "symbol"))


def test_curves_skip_missing_and_display_fields():
    from stock_quant.public_data.normalize import curves

    xml = b"""<feed><entry><properties><NEW_DATE>2024-01-02T00:00:00</NEW_DATE>
      <BC_10YEAR>3.95</BC_10YEAR><BC_20YEAR/><BC_30YEARDISPLAY>4.08</BC_30YEARDISPLAY>
      </properties></entry></feed>"""
    assert list(curves(xml, 2024)) == [dict(date=date(2024, 1, 2), tenor="10YEAR", percent=3.95)]


def test_sec_contact_isolated_and_denial_not_retried(monkeypatch):
    from stock_quant.public_data import http

    calls = []

    def run(args, **kwargs):
        calls.append((args, kwargs))
        return http.subprocess.CompletedProcess(args, 0, b"<title>denied</title>403")

    monkeypatch.setenv("SEC_USER_AGENT", "local test contact")
    monkeypatch.setattr(http.subprocess, "run", run)
    for sec in (True, False):
        with pytest.raises(ValueError, match="HTTP 403"):
            http.get("https://data.sec.gov/example" if sec else "https://fred.stlouisfed.org/", sec=sec)
    assert len(calls) == 2
    assert b"local test contact" in calls[0][1]["input"]
    assert b"local test contact" not in calls[1][1]["input"]
    assert all("SEC_USER_AGENT" not in kw["env"] and "local test contact" not in str(args)
               for args, kw in calls)


def test_sofr_null_percentile_keeps_actual_rate(tmp_path, monkeypatch):
    row = dict(type="SOFR", percentRate=2.5, effectiveDate="2020-01-03",
               volumeInBillions=10, revisionIndicator="", percentPercentile1="NA")
    monkeypatch.setattr(capture, "get", lambda *a, **kw: json.dumps({"refRates": [row]}).encode())
    root = tmp_path / "sofr"
    sync(root, dict(macro_plan(), datasets=["sofr"]))
    result = read(root, "sofr")
    assert result.percent.tolist() == [2.5]
    assert result.percentPercentile1.isna().all()


def test_french_percentages_and_missing_sentinel():
    import io
    from zipfile import ZipFile

    from stock_quant.public_data.normalize import factors

    buf = io.BytesIO()
    with ZipFile(buf, "w") as z:
        z.writestr("daily.csv", "sample\n,Mkt-RF,SMB,HML,RMW,CMA,RF\n20200103,1,-2,-99.99,2,0,0.01\n")
    row, = factors(buf.getvalue())
    assert row["mkt_rf"] == 0.01 and row["smb"] == -0.02
    assert row["hml"] is None and row["rf"] == 0.0001


def test_cboe_both_schemas():
    from stock_quant.public_data.normalize import prices

    row, = prices(b"DATE,VVIX\n01/02/2020,90\n", "VVIX")
    assert row["close"] == 90 and "open" not in row
    row, = prices(b"DATE,OPEN,HIGH,LOW,CLOSE\n01/02/2020,14,15,12,13\n", "VIX")
    assert row["high"] == 15 and row["close"] == 13


def test_public_snapshot_access(tmp_path, monkeypatch):
    from stock_quant.public_data.access import catalog, query

    def get(url, **kwargs):
        vintage = url.split("=")[-1].replace("-", "")
        return f"observation_date,UNRATE_{vintage}\n2020-04-01,14.7\n2020-05-01,13.2\n".encode()

    monkeypatch.setattr(capture, "get", get)
    root = tmp_path / "sample"
    sync(root, macro_plan())
    (tmp_path / "link").symlink_to(root, target_is_directory=True)
    (tmp_path / "other").mkdir()
    (tmp_path / "other/manifest.json").write_text("{}")
    assert catalog(tmp_path)["total"] == 1
    request = dict(snapshot="sample", dataset="alfred")
    assert catalog(tmp_path, **request, limit=1)["nextOffset"] == 1
    result = query(tmp_path, **request, asOf="2020-06-15", filters={"series": "UNRATE"}, limit=1)
    assert result["total"] == 2 and result["rows"][0]["date"] == "2020-05-01"
    assert query(tmp_path, **request, offset=2, limit=2)["nextOffset"] is None
    assert query(tmp_path, **request, start="2020-04-01", end="2020-04-01")["total"] == 2
    for invalid in (dict(snapshot="../sample"), dict(snapshot="link"), dict(limit=101),
                    dict(filters={"unknown": "x"}), dict(start="2021-01-01", end="2020-01-01")):
        with pytest.raises(ValueError):
            query(tmp_path, **(request | invalid))
    part = next(root.glob("*.parquet"))
    part.symlink_to(part.rename(tmp_path / "outside.parquet"))
    with pytest.raises(ValueError, match="linked partition"):
        query(tmp_path, **request)
    root.rename(tmp_path / "sample.partial")
    assert catalog(tmp_path)["total"] == 0
