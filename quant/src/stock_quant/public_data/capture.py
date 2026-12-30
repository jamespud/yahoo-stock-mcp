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
        self.last = 0

    def fetch(self, name, url, payload=None):
        path = self.root / name
        request = {"url": url, "payload": payload}
        if name in self.records:
            item = self.records[name]
            require(item["request"] == request, f"changed request: {name}")
            return read_checked(path, item["sha256"])
        # Sequential, at most two requests per second even on fast connections.
        time.sleep(max(0, self.last + 0.5 - time.monotonic()))
        body = get(url, payload=payload, sec=url.startswith(SEC_ORIGINS))
        self.last = time.monotonic()
        require(body and not body.lstrip().startswith((b"<!DOCTYPE html", b"<html")), name)
        atomic(path, body)
        self.records[name] = dict(request=request, sha256=digest(body),
                                  fetched_at=datetime.now(UTC).isoformat())
        atomic(self.path, encoded(self.records))
        print("downloaded", name, len(body), flush=True)
        return body


def capture(client, plan):
    fetch = client.fetch
    selected = plan["datasets"]
    for cik in plan["ciks"]:
        if "submissions" in selected:
            for _ in blocks(cik, fetch):
                pass
        if "companyfacts" in selected:
            fetch(f"companyfacts-{cik}", f"https://data.sec.gov/api/xbrl/companyfacts/CIK{cik}.json")
    if "short_interest" in selected:
        for day in plan["settlements"]:
            url = "https://api.finra.org/data/group/otcMarket/name/consolidatedShortInterest"
            for offset in range(0, 100000, 5000):
                payload = {"limit": 5000, "offset": offset, "sortFields": ["symbolCode"],
                           "compareFilters": [{"fieldName": "settlementDate",
                                               "compareType": "equal", "fieldValue": day}]}
                rows = json.loads(fetch(f"interest-{day}-{offset}", url, payload))
                require(isinstance(rows, list), "FINRA response is not an array")
                if len(rows) < 5000:
                    break
            else:
                raise ValueError("FINRA page limit reached")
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
