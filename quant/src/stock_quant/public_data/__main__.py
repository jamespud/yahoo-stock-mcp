"""Build, verify and inspect standalone public-data snapshots."""
import argparse
import json
from collections import Counter
from datetime import datetime
from pathlib import Path

from .access import catalog, query as query_snapshot
from .capture import DATASETS, FIRST_BATCH
from .http import FRED
from .edgar import FORMS, NY
from .snapshot import read, sync, verify


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    readers = {"catalog": catalog, "query": query_snapshot}
    for action in readers:
        reader = commands.add_parser(action)
        reader.add_argument("directory", type=Path)
        reader.add_argument("--request", type=json.loads, default={}, help="JSON request object")
    build = commands.add_parser("sync")
    build.add_argument("root", type=Path, help="new snapshot directory")
    build.add_argument("--only", choices=DATASETS, nargs="+", default=list(FIRST_BATCH), help="default: first batch only")
    build.add_argument("--ciks", nargs="+", default=[])
    build.add_argument("--managers", nargs="+", default=[], help="13F manager CIKs")
    build.add_argument("--funds", nargs="+", default=[], help="N-PORT registrant CIKs")
    build.add_argument("--filing-limit", type=int, default=1, help="latest N filings per CIK and form")
    build.add_argument("--filed-from", default="1900-01-01")
    build.add_argument("--filed-to", default=datetime.now(NY).date().isoformat())
    build.add_argument("--settlements", nargs="+", default=[], help="FINRA settlement dates")
    build.add_argument("--volumes", nargs="+", default=[], help="FINRA trading dates")
    build.add_argument("--years", type=int, nargs="+", default=[], help="Treasury years")
    build.add_argument("--vintages", nargs="+", default=[], help="ALFRED vintage dates")
    build.add_argument("--series", nargs="+", choices=FRED.split(), default=FRED.split(),
                       help="ALFRED subset only")
    build.add_argument("--through", default=datetime.now(NY).date().isoformat(), help="SOFR and EFFR end date")
    build.add_argument("--resume", action="store_true", help="reuse verified responses from the same plan")
    commands.add_parser("verify").add_argument("root", type=Path)
    query = commands.add_parser("read")
    query.add_argument("root", type=Path)
    query.add_argument("dataset", choices=DATASETS)
    query.add_argument("--key", help="partition key from manifest.json")
    query.add_argument("--as-of", help="end of day ET, YYYY-MM-DD")
    query.add_argument("--limit", type=int, default=10)
    args = parser.parse_args()
    if args.command in readers:
        try:
            result = readers[args.command](args.directory, **args.request)
        except (ValueError, TypeError, KeyError) as exc:
            parser.error(str(exc))
        print(json.dumps(result, allow_nan=False))
        return
    if args.command == "read":
        if args.limit <= 0:
            parser.error("limit must be positive")
        rows = read(args.root, args.dataset, args.as_of, key=args.key)
        print(rows.sort_values("date", ascending=False).head(args.limit).to_json(
            orient="records", date_format="iso"))
        return
    if args.command == "sync":
        plan = dict(datasets=args.only, ciks=[s.zfill(10) for s in args.ciks],
                    settlements=args.settlements, volumes=args.volumes, years=args.years,
                    vintages=args.vintages, series=args.series, through=args.through)
        if set(args.only).intersection(FORMS):
            plan.update(managers=[s.zfill(10) for s in args.managers],
                        funds=[s.zfill(10) for s in args.funds], filing_limit=args.filing_limit,
                        filed_from=args.filed_from, filed_to=args.filed_to)
        sync(args.root, plan, args.resume)
    manifest = verify(args.root)
    counts = Counter()
    for part in manifest["parts"].values():
        counts[part["dataset"]] += part["rows"]
    print(args.root, "verified", len(manifest["requests"]), "responses")
    for dataset, rows in sorted(counts.items()):
        print(dataset, rows)


if __name__ == "__main__":
    main()
