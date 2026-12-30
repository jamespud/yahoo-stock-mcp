"""Build, verify and inspect standalone public-data snapshots."""
import argparse
from collections import Counter
from datetime import datetime
from pathlib import Path

from .capture import DATASETS
from .http import FRED
from .normalize import NY
from .snapshot import read, sync, verify


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    build = commands.add_parser("sync")
    build.add_argument("root", type=Path, help="new snapshot directory")
    build.add_argument("--only", choices=DATASETS, nargs="+", default=list(DATASETS))
    build.add_argument("--ciks", nargs="+", default=[])
    build.add_argument("--settlements", nargs="+", default=[], help="FINRA settlement dates")
    build.add_argument("--volumes", nargs="+", default=[], help="FINRA trading dates")
    build.add_argument("--years", type=int, nargs="+", default=[], help="Treasury years")
    build.add_argument("--vintages", nargs="+", default=[], help="ALFRED vintage dates")
    build.add_argument("--series", nargs="+", choices=FRED.split(), default=FRED.split(),
                       help="ALFRED subset only")
    build.add_argument("--through", default=datetime.now(NY).date().isoformat(), help="SOFR end date")
    build.add_argument("--resume", action="store_true", help="reuse verified responses from the same plan")
    commands.add_parser("verify").add_argument("root", type=Path)
    query = commands.add_parser("read")
    query.add_argument("root", type=Path)
    query.add_argument("dataset", choices=DATASETS)
    query.add_argument("--key", help="partition key from manifest.json")
    query.add_argument("--as-of", help="end of day ET, YYYY-MM-DD")
    query.add_argument("--limit", type=int, default=10)
    args = parser.parse_args()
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
