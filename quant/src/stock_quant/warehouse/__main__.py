from __future__ import annotations

import json
import sqlite3
import sys

from .inputs import open_input, iter_rows


def main(argv: list[str] | None = None) -> int:
    args = argv if argv is not None else sys.argv[1:]
    if len(args) != 3:
        print("usage: python -m stock_quant.warehouse <db> <library_id> <input_id>", file=sys.stderr)
        return 2
    db_path, library_id, input_id = args
    conn = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True)
    try:
        manifest = open_input(conn, library_id, input_id)
        rows = list(iter_rows(conn, input_id, 0))
        print(json.dumps({"manifest": manifest, "rows": rows}, ensure_ascii=False, default=str))
    finally:
        conn.close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
