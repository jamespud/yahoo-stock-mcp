"""Capture a bounded set of official source responses for offline normalization."""
import hashlib
import json
import os
import tempfile
import time
from datetime import UTC, datetime

from .edgar import FORMS, blocks, documents
from .http import CBOE, FRED, SEC_ORIGINS, get, require

FIRST_BATCH = ("submissions", "companyfacts", "fred", "alfred", "cboe", "short_interest",
               "short_volume", "nasdaq", "treasury", "french", "sofr")

SECOND_BATCH = (*FORMS, "real_yields", "momentum", "effr")
DATASETS = FIRST_BATCH + SECOND_BATCH


def digest(data):
    return hashlib.sha256(data).hexdigest()


def atomic(path, content):
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as temp:
        temp.write(content)
    os.replace(temp.name, path)


def encoded(obj):
    return json.dumps(obj, sort_keys=True, allow_nan=False).encode()


def read_checked(path, expected):
    body = path.read_bytes()
    require(digest(body) == expected, f"checksum mismatch: {path.name}")
    return body


class Capture:
    """Keep successful responses in a private staging directory across interrupted runs."""

    def __init__(self, root):
        self.root = root
        self.path = root / "requests.json"
        self.records = json.loads(self.path.read_bytes()) if self.path.exists() else {}
        self.requested = set()
        self.last = 0

    def fetch(self, name, url, payload=None):
        self.requested.add(name)
        path = self.root / name
        request = {"url": url, "payload": payload}
        # Re-fetch legacy FINRA pages once to obtain totals for safe resumption.
        if name in self.records and (not payload or "record_total" in self.records[name]):
            item = self.records[name]
            require(item["request"] == request, f"changed request: {name}")
            return read_checked(path, item["sha256"])
        # Sequential, at most two requests per second even on fast connections.
        time.sleep(max(0, self.last + 0.5 - time.monotonic()))
        info = {}
        body = get(url, payload=payload, sec=url.startswith(SEC_ORIGINS),
                   **({"response_info": info} if payload else {}))
        self.last = time.monotonic()
        require(body and not body.lstrip().startswith((b"<!DOCTYPE html", b"<html")), name)
        atomic(path, body)
        self.records[name] = dict(request=request, sha256=digest(body), **info,
                                  fetched_at=datetime.now(UTC).isoformat())
        atomic(self.path, encoded(self.records))
        print("downloaded", name, len(body), flush=True)
        return body


def interest_pages(client, day):
    url = "https://api.finra.org/data/group/otcMarket/name/consolidatedShortInterest"
    offset = 0
    total = None
    for _ in range(100):
        payload = {"limit": 5000, "offset": offset, "sortFields": ["symbolCode"],
                   "compareFilters": [{"fieldName": "settlementDate",
                                       "compareType": "equal", "fieldValue": day}]}
        name = f"interest-{day}-{offset}"
        rows = json.loads(client.fetch(name, url, payload))
        reported = client.records[name]["record_total"]
        require(0 < reported <= 100000 and total in (None, reported), "invalid or changed FINRA total")
        total = reported
        require(isinstance(rows, list) and 0 < len(rows) <= min(5000, total - offset),
                "incomplete or excess FINRA page")
        yield name
        offset += len(rows)
        if offset == total:
            return
    raise ValueError("FINRA page limit reached")


def capture(client, plan):
    fetch = client.fetch
    selected = plan["datasets"]
    for cik in plan["ciks"]:
        if "submissions" in selected:
            for _ in blocks(cik, fetch):
                pass
        if "companyfacts" in selected:
            fetch(f"companyfacts-{cik}", f"https://data.sec.gov/api/xbrl/companyfacts/CIK{cik}.json")
    pages = {}
    if "short_interest" in selected:
        for day in plan["settlements"]:
            pages[day] = list(interest_pages(client, day))
    if "short_volume" in selected:
        for day in plan["volumes"]:
            fetch("volume-" + day, "https://cdn.finra.org/equity/regsho/daily/CNMSshvol"
                  + day.replace("-", "") + ".txt")
    if "nasdaq" in selected:
        for key in ("nasdaqlisted", "otherlisted"):
            fetch(key, f"https://www.nasdaqtrader.com/dynamic/SymDir/{key}.txt")
    if "treasury" in selected:
        for year in plan["years"]:
            fetch(f"treasury-{year}", "https://home.treasury.gov/resource-center/data-chart-center/"
                  f"interest-rates/pages/xml?data=daily_treasury_yield_curve&field_tdr_date_value={year}")
    if "sofr" in selected:
        fetch("sofr", "https://markets.newyorkfed.org/api/rates/secured/sofr/search.json"
              f"?startDate=2018-04-02&endDate={plan['through']}")
    if "french" in selected:
        fetch("french", "https://mba.tuck.dartmouth.edu/pages/faculty/ken.french/ftp/"
              "F-F_Research_Data_5_Factors_2x3_daily_CSV.zip")
    if "cboe" in selected:
        for key in CBOE.split():
            fetch(key, f"https://cdn-api.cboe.com/api/global/us_indices/daily_prices/{key}_History.csv")
    if "fred" in selected:
        for key in FRED.split():
            fetch(key, f"https://fred.stlouisfed.org/graph/fredgraph.csv?id={key}")
    if "alfred" in selected:
        for vintage in plan["vintages"]:
            for key in plan["series"]:
                fetch(f"{key}-{vintage}", "https://alfred.stlouisfed.org/graph/alfredgraph.csv"
                      f"?id={key}&vintage_date={vintage}")

    for _ in documents(plan, fetch):
        pass
    if "real_yields" in selected:
        for year in plan["years"]:
            fetch(f"real-{year}", "https://home.treasury.gov/resource-center/data-chart-center/"
                  f"interest-rates/pages/xml?data=daily_treasury_real_yield_curve&field_tdr_date_value={year}")
    if "momentum" in selected:
        fetch("momentum", "https://mba.tuck.dartmouth.edu/pages/faculty/ken.french/ftp/"
              "F-F_Momentum_Factor_daily_CSV.zip")
    if "effr" in selected:
        fetch("effr", "https://markets.newyorkfed.org/api/rates/unsecured/effr/search.json"
              f"?startDate=2000-01-01&endDate={plan['through']}")
    return pages
