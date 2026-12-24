from __future__ import annotations

import importlib.metadata
import json
import os
import sqlite3
import sys
import tempfile
from pathlib import Path

from .inputs import iter_rows, open_input
from .partitions import build
from .queries import query


def _version_tuple(value: str) -> tuple[int, ...]:
    parts: list[int] = []
    for part in value.split("."):
        digits = "".join(ch for ch in part if ch.isdigit())
        if not digits:
            break
        parts.append(int(digits))
    return tuple(parts)


def _check(db_path: str) -> tuple[bool, dict]:
    details: dict[str, object] = {"python": sys.version.split()[0]}
    try:
        pyarrow = importlib.metadata.version("pyarrow")
        duckdb = importlib.metadata.version("duckdb")
        details.update({"pyarrow": pyarrow, "duckdb": duckdb})
        if not (21 <= _version_tuple(pyarrow)[0] < 27):
            raise RuntimeError("pyarrow version must be >=21,<27")
        if not (1 <= _version_tuple(duckdb)[0] < 2):
            raise RuntimeError("duckdb version must be >=1,<2")
        if sys.version_info < (3, 12):
            raise RuntimeError("Python >=3.12 is required")
        import duckdb as duckdb_module  # noqa: F401
        import pyarrow as pyarrow_module  # noqa: F401
        if not db_path or not Path(db_path).is_file():
            raise RuntimeError("SQLite database path is required")
        conn = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True)
        try:
            conn.execute("SELECT 1").fetchone()
        finally:
            conn.close()
        parent = Path(db_path).resolve().parent
        with tempfile.NamedTemporaryFile(prefix=".yahoo-warehouse-check-", dir=parent, delete=True) as handle:
            handle.write(b"ok")
            handle.flush()
            os.fsync(handle.fileno())
        details["sqlite"] = "ro"
        details["staging"] = "same-filesystem"
        return True, details
    except Exception as exc:  # check must return a structured failure
        return False, {"error": str(exc)}


def main(argv: list[str] | None = None) -> int:
    args = argv if argv is not None else sys.argv[1:]
    if not args:
        print("usage: python -m stock_quant.warehouse <check|build|query|manifest> ...", file=sys.stderr)
        return 2
    op = args[0]
    if op == "check":
        db_path = args[1] if len(args) > 1 else os.environ.get("YAHOO_STOCK_MCP_SQLITE_PATH", "")
        ok, details = _check(db_path)
        print(json.dumps({"id": "check", "state": "complete" if ok else "failed", **details}, ensure_ascii=False))
        return 0 if ok else 1
    if op == "build":
        if len(args) < 4:
            return 2
        db_path, job_id, input_id = args[1], args[2], args[3]
        parent_id = args[4] if len(args) > 4 and args[4] else None
        conn = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True)
        try:
            manifest = build(job_id, input_id, conn, parent_id)
            print(json.dumps(manifest, ensure_ascii=False, default=str))
            return 0
        finally:
            conn.close()
    if op == "query":
        if len(args) < 4:
            return 2
        db_path, generation_id, raw = args[1], args[2], args[3]
        conn = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True)
        try:
            result = query(conn, generation_id, json.loads(raw))
            result["id"] = str(result.get("generationId", generation_id))
            result.setdefault("state", "complete")
            print(json.dumps(result, ensure_ascii=False, default=str))
            return 0
        finally:
            conn.close()
    if op == "manifest":
        if len(args) < 4:
            return 2
        db_path, library_id, input_id = args[1], args[2], args[3]
        conn = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True)
        try:
            manifest = open_input(conn, library_id, input_id)
            rows = list(iter_rows(conn, input_id, 0))
            print(json.dumps({"id": input_id, "state": "complete", "manifest": manifest, "rows": rows}, ensure_ascii=False))
            return 0
        finally:
            conn.close()
    return 2


if __name__ == "__main__":
    raise SystemExit(main())
