from __future__ import annotations

import json
import sqlite3
import sys

from .inputs import open_input, iter_rows
from .partitions import build
from .queries import query


def main(argv: list[str] | None = None) -> int:
    args = argv if argv is not None else sys.argv[1:]
    if not args:
        print("usage: python -m stock_quant.warehouse <check|build|query|manifest> ...", file=sys.stderr)
        return 2
    op = args[0]
    if op == "check":
        print(json.dumps({"id": "check", "state": "complete"}))
        return 0
    if op == "build":
        if len(args) < 4:
            return 2
        db_path, job_id, input_id = args[1], args[2], args[3]
        conn = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True)
        try:
            library = conn.execute("SELECT library_id FROM yahoo_inputs WHERE id = ?", (input_id,)).fetchone()
            if library is None:
                print(json.dumps({"id": job_id, "state": "failed", "reason": "input manifest not found"}))
                return 1
            open_input(conn, str(library[0]), input_id)
        finally:
            conn.close()
        result = build(job_id, input_id)
        print(json.dumps(result, ensure_ascii=False, default=str))
        return 0
    if op == "query":
        if len(args) < 4:
            return 2
        db_path, generation_id, raw = args[1], args[2], args[3]
        conn = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True)
        try:
            result = query(conn, generation_id, json.loads(raw))
            result["id"] = generation_id
            result["state"] = "complete"
            print(json.dumps(result, ensure_ascii=False, default=str))
        finally:
            conn.close()
        return 0
    if len(args) < 4:
        return 2
    db_path, library_id, input_id = args[1], args[2], args[3]
    conn = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True)
    try:
        manifest = open_input(conn, library_id, input_id)
        rows = list(iter_rows(conn, input_id, 0))
        print(json.dumps({"id": input_id, "state": "complete", "manifest": manifest, "rows": rows}, ensure_ascii=False, default=str))
    finally:
        conn.close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
