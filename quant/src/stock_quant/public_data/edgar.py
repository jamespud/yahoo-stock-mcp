"""Bounded SEC document selection and filing-level provenance."""
import json
import re
from datetime import date, datetime, timedelta
from zoneinfo import ZoneInfo

from .http import require

NY = ZoneInfo("America/New_York")
FORMS = {"form4": "4", "events8k": "8-K", "holdings13f": "13F-HR", "nport": "NPORT-P"}
SCOPES = {"form4": "ciks", "events8k": "ciks", "holdings13f": "managers", "nport": "funds"}


def available(row):
    if not row["acceptanceDateTime"]:
        return None
    stamp = datetime.fromisoformat(row["acceptanceDateTime"])
    require(stamp.tzinfo is not None, "naive SEC timestamp")
    return max(date.fromisoformat(row["filingDate"]), stamp.astimezone(NY).date()) + timedelta(days=1)


def blocks(cik, fetch):
    base = "https://data.sec.gov/submissions/"
    issuer = json.loads(fetch("submissions-" + cik, f"{base}CIK{cik}.json"))
    require(int(issuer["cik"]) == int(cik), "wrong SEC issuer")
    yield issuer["filings"]["recent"]
    for older in issuer["filings"]["files"]:
        name = older["name"]
        require(re.fullmatch(fr"CIK{cik}-submissions-[0-9]+\.json", name), "unexpected SEC file")
        block = json.loads(fetch(name, base + name))
        require(len(block["accessionNumber"]) == older["filingCount"], "short SEC history")
        yield block


def unroll(block):
    for values in zip(*block.values(), strict=True):
        yield dict(zip(block, values))


def select(cik, dataset, plan, fetch):
    """Submissions files are newest first. Only open older blocks as needed."""
    form = FORMS[dataset]
    limit = plan["filing_limit"]
    result = []
    for block in blocks(cik, fetch):
        for row in unroll(block):
            if row["form"] not in (form, form + "/A"):
                continue
            if not plan["filed_from"] <= row["filingDate"] <= plan["filed_to"]:
                continue
            accession = row["accessionNumber"]
            require(re.fullmatch(r"[0-9]{10}-[0-9]{2}-[0-9]{6}", accession), "invalid accession")
            result.append(row)
        if len(result) >= limit or min(block["filingDate"], default="") < plan["filed_from"]:
            break
    require(result, f"no {form} filings for {cik} in requested window")
    result.sort(key=lambda r: (r["filingDate"], r["acceptanceDateTime"], r["accessionNumber"]), reverse=True)
    result = result[:limit]
    require(len({r["accessionNumber"] for r in result}) == len(result), "duplicate SEC accession")
    return result


def documents(plan, fetch):
    """Use identical selection on capture and replay. 8-K items come from submissions."""
    for dataset, scope in SCOPES.items():
        if dataset not in plan["datasets"]:
            continue
        for cik in plan[scope]:
            for row in select(cik, dataset, plan, fetch):
                accession = row["accessionNumber"]
                body = None
                if dataset != "events8k":
                    url = (f"https://www.sec.gov/Archives/edgar/data/{int(cik)}/"
                           f"{accession.replace('-', '')}/{accession}.txt")
                    body = fetch(accession + ".txt", url)
                yield dataset, cik, row, body
