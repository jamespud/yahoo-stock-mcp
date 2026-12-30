"""Normalize source-native observations without imputing missing dates or values."""
import csv
import io
import json
import math
import xml.etree.ElementTree as ET
from datetime import date, datetime, timedelta
from zipfile import ZipFile
from zoneinfo import ZoneInfo

from .http import CBOE, FRED, require

NY = ZoneInfo("America/New_York")
iso = date.fromisoformat


def number(value):
    n = float(value)
    require(math.isfinite(n), "non-finite value")
    return n


def unique(rows, *keys):
    seen = set()
    for row in rows:
        key = tuple(row[k] for k in keys)
        require(key not in seen and all(key), f"duplicate or empty key: {key}")
        seen.add(key)
        yield row


def macro(body, key, vintage=None):
    column = key if not vintage else key + "_" + vintage.replace("-", "")
    reader = csv.DictReader(io.StringIO(body.decode("utf-8-sig")))
    require(reader.fieldnames == ["observation_date", column], f"wrong series or vintage: {column}")
    for row in reader:
        day = iso(row["observation_date"])
        if row[column] not in ("", "."):
            item = dict(series=key, date=day, value=number(row[column]))
            if vintage:
                require(day <= iso(vintage), "future vintage observation")
                item.update(vintage=iso(vintage), available_date=iso(vintage))
            yield item


def prices(body, key):
    for row in csv.DictReader(io.StringIO(body.decode("utf-8-sig"))):
        day = datetime.strptime(row["DATE"], "%m/%d/%Y").date()
        item = dict(series=key, date=day)
        if key in row:
            item["close"] = number(row[key])
        else:
            for field in ("OPEN", "HIGH", "LOW", "CLOSE"):
                item[field.lower()] = number(row[field])
        yield item


def filings(cik, load):
    issuer = json.loads(load("submissions-" + cik))
    require(int(issuer["cik"]) == int(cik), "wrong SEC issuer")
    blocks = [issuer["filings"]["recent"]]
    for older in issuer["filings"]["files"]:
        block = json.loads(load(older["name"]))
        require(len(block["accessionNumber"]) == older["filingCount"], "short SEC history")
        blocks.append(block)
    for block in blocks:
        for values in zip(*block.values(), strict=True):
            row = dict(zip(block, values))
            filed = iso(row["filingDate"])
            stamp = row["acceptanceDateTime"]
            visible = None
            if stamp:
                accepted = datetime.fromisoformat(stamp)
                require(accepted.tzinfo is not None, "naive SEC timestamp")
                visible = max(filed, accepted.astimezone(NY).date()) + timedelta(days=1)
            yield dict(row, cik=cik, date=filed, available_date=visible)


def facts(cik, load, by_accession):
    company = json.loads(load("companyfacts-" + cik))
    require(int(company["cik"]) == int(cik), "wrong SEC issuer")
    for taxonomy, concepts in company["facts"].items():
        for concept, details in concepts.items():
            for unit, observations in details["units"].items():
                for obs in observations:
                    filing = by_accession.get(obs["accn"])
                    visible = None
                    if filing and filing["available_date"]:
                        visible = max(iso(obs["filed"]) + timedelta(days=1), filing["available_date"])
                    yield dict(cik=cik, taxonomy=taxonomy, concept=concept, unit=unit,
                               date=iso(obs["end"]), start=obs.get("start"), value=number(obs["val"]),
                               accessionNumber=obs["accn"], form=obs["form"], filed=obs["filed"],
                               fy=obs.get("fy"), fp=obs.get("fp"), frame=obs.get("frame"),
                               acceptanceDateTime=filing["acceptanceDateTime"] if filing else None,
                               available_date=visible)


def interest(load, day):
    for offset in range(0, 100000, 5000):
        rows = json.loads(load(f"interest-{day}-{offset}"))
        for row in rows:
            require(row["settlementDate"] == day and row["currentShortPositionQuantity"] >= 0,
                    "wrong short interest partition")
            yield dict(row, date=iso(day), symbol=row["symbolCode"])
        if len(rows) < 5000:
            return
    raise ValueError("incomplete FINRA pagination")


def volume(body, day):
    lines = body.decode().splitlines()
    require(len(lines) - 2 == int(lines[-1]), "short volume trailer mismatch")
    for r in csv.DictReader(lines[:-1], delimiter="|"):
        short, total = number(r["ShortVolume"]), number(r["TotalVolume"])
        require(r["Date"] == day.replace("-", "") and 0 <= short <= total, "invalid volume")
        yield dict(date=iso(day), symbol=r["Symbol"], short_volume=short, total_volume=total,
                   short_exempt_volume=number(r["ShortExemptVolume"]), market=r["Market"])


def directory(load):
    for name, column in (("nasdaqlisted", "Symbol"), ("otherlisted", "ACT Symbol")):
        lines = load(name).decode().splitlines()
        trailer = lines[-1].split("|")[0]
        created = datetime.strptime(trailer, "File Creation Time: %m%d%Y%H:%M")
        require(len(lines) > 2, "empty Nasdaq directory")
        for row in csv.DictReader(lines[:-1], delimiter="|"):
            require(row["ETF"] in ("Y", "N") and row["Test Issue"] in ("Y", "N"), "bad flags")
            yield dict(date=created.date(), directory=name, created_local=created.isoformat(),
                       symbol=row[column], name=row["Security Name"], etf=row["ETF"] == "Y",
                       test=row["Test Issue"] == "Y", exchange=row.get("Exchange", "Q"),
                       category=row.get("Market Category"), status=row.get("Financial Status"),
                       lot=int(row["Round Lot Size"]), cqs=row.get("CQS Symbol"),
                       nasdaq=row.get("NASDAQ Symbol", row[column]), next_shares=row.get("NextShares"))


def curves(body, year):
    for entry in ET.fromstring(body).findall("{*}entry"):
        day = iso(entry.findtext(".//{*}NEW_DATE")[:10])
        require(day.year == year, "wrong Treasury year")
        for element in entry.find(".//{*}properties"):
            field = element.tag.split("}")[-1]
            if field.startswith("BC_") and field.endswith(("MONTH", "YEAR")) and element.text:
                yield dict(date=day, tenor=field[3:], percent=number(element.text))


def factors(body):
    with ZipFile(io.BytesIO(body)) as archive:
        entry, = archive.infolist()
        require(entry.file_size < 10000000, "oversize factor file")
        lines = archive.read(entry).decode().splitlines()
    header = ",Mkt-RF,SMB,HML,RMW,CMA,RF"
    for r in csv.reader(lines[lines.index(header) + 1:]):
        if r and r[0].isdigit():
            # The library publishes percentages. Store returns in decimal units.
            vals = [None if number(v) in (-99.99, -999) else number(v) / 100 for v in r[1:]]
            yield dict(date=datetime.strptime(r[0], "%Y%m%d").date(),
                       **dict(zip(("mkt_rf", "smb", "hml", "rmw", "cma", "rf"), vals, strict=True)))


def normalize(plan, load):
    selected = plan["datasets"]
    for cik in plan["ciks"]:
        if "submissions" in selected:
            rows = list(unique(filings(cik, load), "accessionNumber"))
            yield "submissions", cik, rows
            if "companyfacts" in selected:
                yield "companyfacts", cik, facts(cik, load, {r["accessionNumber"]: r for r in rows})
    if "short_interest" in selected:
        for day in plan["settlements"]:
            yield "short_interest", day, unique(interest(load, day), "symbol")
    if "short_volume" in selected:
        for day in plan["volumes"]:
            yield "short_volume", day, unique(volume(load("volume-" + day), day), "symbol")
    if "nasdaq" in selected:
        yield "nasdaq", "all", unique(directory(load), "directory", "symbol")
    if "treasury" in selected:
        for year in plan["years"]:
            yield "treasury", str(year), unique(curves(load(f"treasury-{year}"), year), "date", "tenor")
    if "sofr" in selected:
        rates = json.loads(load("sofr"))["refRates"]
        # The Fed sometimes marks percentiles "NA" while publishing the rate.
        rows = (dict(date=iso(r["effectiveDate"]), percent=number(r["percentRate"]),
                     volume_billions=number(r["volumeInBillions"]), revision=r["revisionIndicator"],
                     **{k: None if v in (None, "NA") else number(v)
                        for k, v in r.items() if k.startswith("percentPercentile")})
                for r in rates if r["type"] == "SOFR")
        yield "sofr", "all", unique(rows, "date")
    if "french" in selected:
        yield "french", "daily", unique(factors(load("french")), "date")
    if "cboe" in selected:
        for key in CBOE.split():
            yield "cboe", key, unique(prices(load(key), key), "date")
    if "fred" in selected:
        for key in FRED.split():
            yield "fred", key, unique(macro(load(key), key), "date")
    if "alfred" in selected:
        for vintage in plan["vintages"]:
            for key in plan["series"]:
                name = f"{key}-{vintage}"
                yield "alfred", name, unique(macro(load(name), key, vintage), "date")
