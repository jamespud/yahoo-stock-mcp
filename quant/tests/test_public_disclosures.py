import io
import json
from datetime import date
from zipfile import ZipFile

import pytest

from stock_quant.public_data import capture
from stock_quant.public_data.disclosures import disclosure
from stock_quant.public_data.edgar import select
from stock_quant.public_data.normalize import curves, factors, reference_rates
from stock_quant.public_data.snapshot import read, sync

CIK = "0000000001"
ACC = "0000000001-22-000001"
PLAN = dict(datasets=["events8k"], ciks=[CIK], funds=[], managers=[], filing_limit=1,
            filed_from="2022-01-01", filed_to="2022-12-31", through="2022-12-31",
            volumes=[], settlements=[], years=[], vintages=[], series=[])


def filing(form, filed="2022-11-14"):
    return dict(form=form, accessionNumber=ACC, filingDate=filed, reportDate="2022-09-30",
                acceptanceDateTime=f"{filed}T23:00:00Z", primaryDocument="primary.xml", items="2.02,9.01")


def block(row):
    return {k: [v] for k, v in row.items()}


def submission(*docs):
    xml = "".join(f"<XML>{doc}</XML>" for doc in docs)
    return f"<SEC-DOCUMENT>{ACC}.txt\n{xml}</SEC-DOCUMENT>".encode()


def test_8k_amendment_uses_older_block_and_respects_cutoff(tmp_path, monkeypatch):
    name = f"CIK{CIK}-submissions-001.json"
    issuer = dict(cik=1, filings=dict(recent=block(filing("8-K", "2023-01-03")),
                                     files=[dict(name=name, filingCount=1)]))
    data = iter([issuer, block(filing("8-K/A"))])
    monkeypatch.setattr(capture, "get", lambda *a, **kw: json.dumps(next(data)).encode())
    root = tmp_path / "events"
    sync(root, PLAN)
    assert read(root, "events8k", "2022-11-14").empty
    rows = read(root, "events8k", "2022-11-15")
    assert rows.item.tolist() == ["2.02", "9.01"]
    assert set(rows.form) == {"8-K/A"}


def test_bad_accession_rejected_before_document_request():
    bad = dict(filing("4"), accessionNumber="../not-an-accession")
    issuer = dict(cik=1, filings=dict(recent=block(bad), files=[]))
    with pytest.raises(ValueError, match="invalid accession"):
        select(CIK, "form4", PLAN, lambda *a: json.dumps(issuer))


def test_joint_owners_do_not_duplicate_trade():
    doc = """<ownershipDocument><documentType>4</documentType><issuer><issuerCik>1</issuerCik></issuer>
      <reportingOwner/><reportingOwner/><aff10b5One>true</aff10b5One>
      <derivativeTable><derivativeTransaction>
      <transactionDate><value>2022-09-30</value></transactionDate>
      <transactionCoding><transactionCode>M</transactionCode></transactionCoding>
      <transactionAmounts><transactionShares><value>1.5</value></transactionShares></transactionAmounts>
      </derivativeTransaction></derivativeTable></ownershipDocument>"""
    row, = disclosure("form4", CIK, filing("4"), submission(doc))
    assert row["derivative"] and row["code"] == "M" and row["shares"] == 1.5
    assert row["price"] is None and len(json.loads(row["owners_json"])) == 2
    assert row["available_date"] == date(2022, 11, 15)
    with pytest.raises(ValueError, match="wrong SEC accession"):
        list(disclosure("form4", CIK, filing("4"), submission(doc).replace(ACC.encode(), b"bad")))


def report13f(count=1, total=42):
    return submission(f"""<edgarSubmission xmlns="urn:sec"><headerData><submissionType>13F-HR</submissionType>
        <filerInfo><filer><credentials><cik>1</cik></credentials></filer></filerInfo></headerData>
        <formData><coverPage><reportCalendarOrQuarter>09-30-2022</reportCalendarOrQuarter></coverPage>
        <summaryPage><tableEntryTotal>{count}</tableEntryTotal><tableValueTotal>{total}</tableValueTotal>
        </summaryPage></formData></edgarSubmission>""",
        """<informationTable xmlns="urn:table"><infoTable><cusip>012345678</cusip><value>42</value>
        <shrsOrPrnAmt><sshPrnamt>7</sshPrnamt></shrsOrPrnAmt><putCall>Put</putCall>
        </infoTable></informationTable>""")


@pytest.mark.parametrize("filed,usd", [("2023-01-02", 42000), ("2023-01-03", 42)])
def test_13f_filing_date_units(filed, usd):
    row, = disclosure("holdings13f", CIK, filing("13F-HR", filed), report13f())
    assert row["value_usd"] == usd and row["reported_value"] == 42
    assert row["cusip"] == "012345678" and row["put_call"] == "Put"


@pytest.mark.parametrize("body", [report13f(count=2), report13f(total=43)])
def test_13f_header_totals_are_checked(body):
    with pytest.raises(ValueError, match="mismatch"):
        list(disclosure("holdings13f", CIK, filing("13F-HR"), body))


def test_nport_keeps_fund_series_and_uses_observation_date(tmp_path, monkeypatch):
    doc = """<edgarSubmission><headerData><submissionType>NPORT-P</submissionType></headerData>
    <formData><genInfo><regCik>1</regCik><seriesId>S0001</seriesId><repPdDate>2022-09-30</repPdDate>
    </genInfo><invstOrSecs><invstOrSec><name>A</name><identifiers><isin value="abc"/></identifiers>
    <valUSD>-10</valUSD><pctVal>-2.1</pctVal></invstOrSec></invstOrSecs></formData></edgarSubmission>"""
    issuer = dict(cik=1, filings=dict(recent=block(filing("NPORT-P")), files=[]))
    seq = iter([json.dumps(issuer).encode(), submission(doc)])
    monkeypatch.setattr(capture, "get", lambda *a, **kw: next(seq))
    root = tmp_path / "fund"
    sync(root, dict(PLAN, datasets=["nport"], funds=[CIK]))
    assert read(root, "nport", "2022-11-15").empty
    row = read(root, "nport").iloc[0]
    assert row.series_id == "S0001" and row["isin"] == "abc" and row.weight_percent == -2.1


def test_real_rates_effr_and_momentum_units():
    xml = """<feed><entry><properties><NEW_DATE>2020-01-02</NEW_DATE><TC_5YEAR>-0.35</TC_5YEAR>
       <BC_5YEAR>1.00</BC_5YEAR></properties></entry></feed>"""
    real, = curves(xml, 2020, "TC_")
    assert real["percent"] == -0.35
    raw = dict(type="EFFR", effectiveDate="2001-01-02", percentRate=5.1, revisionIndicator="")
    rate, = reference_rates(json.dumps({"refRates": [raw]}), "EFFR")
    assert rate["percent"] == 5.1 and rate["volume_billions"] is None
    buf = io.BytesIO()
    with ZipFile(buf, "w") as z:
        z.writestr("mom.csv", "summary\n,Mom\n20200102,-1.50\n20200103,-99.99\n")
    a, b = factors(buf.getvalue(), momentum=True)
    assert a["mom"] == -0.015 and b["mom"] is None
