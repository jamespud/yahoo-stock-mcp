"""Extract public EDGAR tables, preserving accession and individual reporting lines."""
import json
import re
import xml.etree.ElementTree as ET
from datetime import date, datetime

from .edgar import available, documents
from .http import require
from .normalize import number


def xml_documents(body, accession):
    require(body.startswith(f"<SEC-DOCUMENT>{accession}.txt".encode()), "wrong SEC accession")
    require(body.rstrip().endswith(b"</SEC-DOCUMENT>"), "truncated SEC submission")
    result = {}
    for raw in re.findall(rb"<XML>(.*?)</XML>", body, re.S):
        require(b"<!DOCTYPE" not in raw.upper(), "unexpected XML doctype")
        root = ET.fromstring(raw.strip())
        for node in root.iter():
            node.tag = node.tag.split("}")[-1]
        require(root.tag not in result, "duplicate SEC XML root")
        result[root.tag] = root
    return result


def numeric(node, field):
    value = node.findtext(field)
    return None if value in (None, "", "N/A", "NA") else number(value)


def insider(doc, cik, form):
    require(doc.findtext("documentType") == form and int(doc.findtext("issuer/issuerCik")) == int(cik),
            "unexpected Form 4 issuer or type")
    owners = []
    for owner in doc.findall("reportingOwner"):
        role = owner.find("reportingOwnerRelationship")
        owners.append(dict(cik=owner.findtext("reportingOwnerId/rptOwnerCik"),
                           name=owner.findtext("reportingOwnerId/rptOwnerName"),
                           roles={r.tag: r.text for r in role} if role is not None else {}))
    require(owners, "missing reporting owner")
    # A joint filing does not imply one trade per reporting owner.
    for kind in ("nonDerivative", "derivative"):
        for tx in doc.findall(f"{kind}Table/{kind}Transaction"):
            yield dict(date=date.fromisoformat(tx.findtext("transactionDate/value")),
                       symbol=doc.findtext("issuer/issuerTradingSymbol"),
                       owners_json=json.dumps(owners, ensure_ascii=False),
                       plan_10b5_1=doc.findtext("aff10b5One"),
                       derivative=kind == "derivative", security=tx.findtext("securityTitle/value"),
                       code=tx.findtext("transactionCoding/transactionCode"),
                       direction=tx.findtext("transactionAmounts/transactionAcquiredDisposedCode/value"),
                       shares=numeric(tx, "transactionAmounts/transactionShares/value"),
                       price=numeric(tx, "transactionAmounts/transactionPricePerShare/value"),
                       shares_after=numeric(tx, "postTransactionAmounts/sharesOwnedFollowingTransaction/value"),
                       ownership=tx.findtext("ownershipNature/directOrIndirectOwnership/value"),
                       underlying=tx.findtext("underlyingSecurity/underlyingSecurityTitle/value"),
                       underlying_shares=numeric(tx, "underlyingSecurity/underlyingSecurityShares/value"))


def institutional(doc, table, cik, filed):
    require(int(doc.findtext("headerData/filerInfo/filer/credentials/cik")) == int(cik), "wrong manager")
    cover = doc.find("formData/coverPage")
    period = datetime.strptime(cover.findtext("reportCalendarOrQuarter"), "%m-%d-%Y").date()
    summary = doc.find("formData/summaryPage")
    positions = table.findall("infoTable")
    require(len(positions) == int(summary.findtext("tableEntryTotal")), "13F row count mismatch")
    require(sum(int(p.findtext("value")) for p in positions) == int(summary.findtext("tableValueTotal")),
            "13F reported value mismatch")
    # EDGAR Release 22.4.1 changed reported units by filing date, not quarter end.
    multiplier = 1000 if filed < date(2023, 1, 3) else 1
    for p in positions:
        reported = int(p.findtext("value"))
        yield dict(date=period, manager=cover.findtext("filingManager/name"),
                   amendment_type=cover.findtext("amendmentInfo/amendmentType"),
                   issuer=p.findtext("nameOfIssuer"), security_class=p.findtext("titleOfClass"),
                   cusip=p.findtext("cusip"), put_call=p.findtext("putCall"),
                   reported_value=reported, usd_multiplier=multiplier, value_usd=reported * multiplier,
                   quantity=number(p.findtext("shrsOrPrnAmt/sshPrnamt")),
                   units=p.findtext("shrsOrPrnAmt/sshPrnamtType"),
                   discretion=p.findtext("investmentDiscretion"), other_manager=p.findtext("otherManager"))


def fund(doc, cik):
    info = doc.find("formData/genInfo")
    require(int(info.findtext("regCik")) == int(cik) and info.findtext("seriesId"), "wrong fund")
    period = date.fromisoformat(info.findtext("repPdDate"))
    for p in doc.findall("formData/invstOrSecs/invstOrSec"):
        ids = {item.tag: item.get("value") for item in p.findall("identifiers/*")}
        yield dict(date=period, series_id=info.findtext("seriesId"), series_name=info.findtext("seriesName"),
                   net_assets=numeric(doc, "formData/fundInfo/netAssets"), issuer=p.findtext("name"),
                   security=p.findtext("title"), cusip=p.findtext("cusip"), isin=ids.get("isin"),
                   ticker=ids.get("ticker"), balance=numeric(p, "balance"), units=p.findtext("units"),
                   currency=p.findtext("curCd"), value_usd=numeric(p, "valUSD"),
                   weight_percent=numeric(p, "pctVal"), side=p.findtext("payoffProfile"),
                   asset_category=p.findtext("assetCat"), country=p.findtext("invCountry"))


def disclosure(dataset, cik, row, body):
    accession = row["accessionNumber"]
    filed = date.fromisoformat(row["filingDate"])
    report = date.fromisoformat(row["reportDate"]) if row["reportDate"] else None
    if dataset == "events8k":
        items = [s.strip() for s in row["items"].split(",") if s.strip()]
        rows = (dict(date=report or filed, item=item) for item in items or [None])
    else:
        xml = xml_documents(body, accession)
        if dataset == "form4":
            rows = insider(xml["ownershipDocument"], cik, row["form"])
        else:
            doc = xml["edgarSubmission"]
            require(doc.findtext("headerData/submissionType") == row["form"], "wrong filing type")
            if dataset == "holdings13f":
                rows = institutional(doc, xml["informationTable"], cik, filed)
            else:
                rows = fund(doc, cik)
    for line, values in enumerate(rows, 1):
        if dataset in ("holdings13f", "nport") and report:
            require(values["date"] == report, "wrong SEC report period")
        yield dict(cik=cik, accessionNumber=accession, form=row["form"], line=line,
                   filingDate=filed, reportDate=report, primaryDocument=row["primaryDocument"],
                   acceptanceDateTime=row["acceptanceDateTime"], available_date=available(row), **values)


def partitions(plan, load):
    for dataset, cik, row, body in documents(plan, lambda name, url: load(name)):
        yield dataset, cik + "-" + row["accessionNumber"], disclosure(dataset, cik, row, body)
