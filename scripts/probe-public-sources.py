"""Read-only upstream checks using Python 3.10+ and curl. No database or API keys.

Set YAHOO_STOCK_MCP_PROXY_URL for the configured forward proxy, otherwise direct.
Set SEC_USER_AGENT to your project name and public contact for EDGAR only.
Run with --help for individual sources. All observations are historical probes,
not a freshness guarantee. No automatic retries or fallback after access denial.
"""
import argparse
import csv
import io
import json
import math
import sys
import time
import xml.etree.ElementTree as ET
from datetime import date, datetime
from pathlib import Path
from zipfile import ZipFile

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "quant/src"))
from stock_quant.public_data.http import CBOE, FRED, get, require


def series(data, key, field="observation_date", fmt="%Y-%m-%d"):
    rows = csv.DictReader(io.StringIO(data.decode("utf-8-sig")))
    values = {}
    for row in rows:
        day = datetime.strptime(row[field], fmt).date()
        if row[key] in ("", "."):
            continue
        number = float(row[key])
        require(math.isfinite(number) and day not in values, f"invalid observation {day}")
        values[day] = number
    require(len(values) > 1, f"empty or incomplete {key}")
    return values


def describe(values):
    return f"{len(values)} observations {min(values)}..{max(values)}"


def fred():
    # Individual requests avoid silently dropped columns in multi-frequency exports.
    for key in FRED.split():
        data = get("https://fred.stlouisfed.org/graph/fredgraph.csv?id=" + key)
        yield key, describe(series(data, key))
        time.sleep(0.5)


def alfred():
    for key in ("UNRATE", "PAYEMS"):
        data = get(f"https://alfred.stlouisfed.org/graph/alfredgraph.csv?id={key}&vintage_date=2020-06-15")
        values = series(data, key + "_20200615")
        require(max(values) == date(2020, 5, 1), "unexpected vintage cutoff")
        yield key, f"{describe(values)} Apr 2020={values[date(2020, 4, 1)]}"


def cboe():
    for key in CBOE.split():
        data = get(f"https://cdn-api.cboe.com/api/global/us_indices/daily_prices/{key}_History.csv")
        column = "CLOSE" if b"CLOSE" in data.splitlines()[0] else key
        yield key, describe(series(data, column, "DATE", "%m/%d/%Y"))


def finra():
    data = get("https://api.finra.org/data/group/otcMarket/name/consolidatedShortInterest",
               payload={"limit": 2, "compareFilters": [
                   {"fieldName": field, "compareType": "equal", "fieldValue": value}
                   for field, value in (("settlementDate", "2026-12-15"), ("symbolCode", "AAPL"))]})
    row, = json.loads(data)
    require(row["symbolCode"] == "AAPL" and row["settlementDate"] == "2026-12-15", "wrong filter")
    yield "AAPL 2026-12-15", int(row["currentShortPositionQuantity"])
    data = get("https://cdn.finra.org/equity/regsho/daily/CNMSshvol20261228.txt")
    lines = data.decode().splitlines()
    rows = list(csv.DictReader(lines[:-1], delimiter="|"))
    require(len(rows) == int(lines[-1]) > 0, "incomplete daily file")
    require(all(r["Date"] == "20261228" and 0 <= float(r["ShortVolume"]) <= float(r["TotalVolume"])
                for r in rows), "invalid daily volume")
    yield "2026-12-28 short volume", len(rows)


def treasury():
    xml = get("https://home.treasury.gov/resource-center/data-chart-center/interest-rates/pages/xml"
              "?data=daily_treasury_yield_curve&field_tdr_date_value=2024")
    entries = ET.fromstring(xml).findall("{*}entry")
    values = {date.fromisoformat(r.findtext(".//{*}NEW_DATE")[:10]):
              float(r.findtext(".//{*}BC_10YEAR")) for r in entries}
    require(len(values) == len(entries) == 250, "incomplete 2024 curve")
    yield "10Y", describe(values)


def nyfed():
    data = get("https://markets.newyorkfed.org/api/rates/secured/sofr/last/5.json")
    values = {date.fromisoformat(r["effectiveDate"]): float(r["percentRate"])
              for r in json.loads(data)["refRates"] if r["type"] == "SOFR"}
    require(len(values) == 5, "expected five SOFR dates")
    yield "SOFR", describe(values)


def nasdaq():
    for name, field in (("nasdaqlisted", "Symbol"), ("otherlisted", "ACT Symbol")):
        data = get(f"https://www.nasdaqtrader.com/dynamic/SymDir/{name}.txt")
        lines = data.decode().splitlines()
        require(lines[-1].startswith("File Creation Time:"), "missing directory trailer")
        rows = list(csv.DictReader(lines[:-1], delimiter="|"))
        require(rows and all(r[field] and r["ETF"] in ("Y", "N") for r in rows), "invalid directory")
        yield name, len(rows)


def french():
    data = get("https://mba.tuck.dartmouth.edu/pages/faculty/ken.french/ftp/"
               "F-F_Research_Data_5_Factors_2x3_daily_CSV.zip")
    with ZipFile(io.BytesIO(data)) as archive:
        entry, = archive.infolist()
        require(entry.file_size < 10000000, "oversize factor file")
        lines = archive.read(entry).decode().splitlines()
    start = lines.index(",Mkt-RF,SMB,HML,RMW,CMA,RF")
    rows = [line for line in lines[start + 1:] if line[:8].isdigit()]
    require(rows and all(len(r.split(",")) == 7 for r in rows), "invalid factor rows")
    yield "FF5 daily", f"{len(rows)} rows {rows[0][:8]}..{rows[-1][:8]}"


def sec(archive_dir=None):
    cik = "0000320193"
    member = f"CIK{cik}.json"

    def read(dataset):
        if archive_dir is None:
            path = "api/xbrl/companyfacts" if dataset == "companyfacts" else dataset
            return json.loads(get(f"https://data.sec.gov/{path}/{member}", sec=True))
        # Read only the requested issuer from the official nightly archives.
        with ZipFile(archive_dir / f"{dataset}.zip") as archive:
            entry = archive.getinfo(member)
            require(entry.file_size <= 32_000_000, "oversize SEC member")
            return json.loads(archive.read(entry))

    data = read("submissions")
    recent = data["filings"]["recent"]
    require(int(data["cik"]) == int(cik) and "AAPL" in data["tickers"] and recent["accessionNumber"],
            "wrong issuer or empty filings")
    yield "AAPL filings", len(recent["accessionNumber"])
    if archive_dir is None:
        time.sleep(1)
    data = read("companyfacts")
    assets = data["facts"]["us-gaap"]["Assets"]["units"]["USD"]
    require(int(data["cik"]) == int(cik) and assets and assets[-1]["accn"], "missing assets")
    yield "AAPL Assets USD", len(assets)


def main():
    sources = {f.__name__: f for f in (fred, alfred, cboe, finra, treasury, nyfed, nasdaq, french, sec)}
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--only", nargs="+", choices=sources, help="default: all sources")
    mode.add_argument("--sec-archives", type=Path, metavar="DIR",
                      help="offline only: check submissions.zip and companyfacts.zip from SEC")
    args = parser.parse_args()
    if args.sec_archives is not None:
        sources = {"sec-offline": lambda: sec(args.sec_archives)}
    selected = list(dict.fromkeys(args.only or sources))
    failed = []
    for source in selected:
        try:
            for label, result in sources[source]():
                print(source, label, result, flush=True)
        except Exception as exc:
            failed.append(source)
            print(source, "FAILED", type(exc).__name__, str(exc)[:160], flush=True)
    print(f"{len(selected) - len(failed)}/{len(selected)} passed", *failed)
    return int(bool(failed))


if __name__ == "__main__":
    raise SystemExit(main())
