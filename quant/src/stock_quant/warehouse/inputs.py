import json
from typing import Any, Iterator


def open_input(conn: sqlite3.Connection, library_id: str, input_id: str) -> dict[str, Any]:
    row = conn.execute(
        "SELECT * FROM yahoo_inputs WHERE library_id = ? AND id = ?",
        (library_id, input_id),
    ).fetchone()
    if row is None:
        raise ValueError(f"input manifest not found: {library_id}/{input_id}")
    columns = [column[0] for column in conn.execute("SELECT * FROM yahoo_inputs LIMIT 0").description]
    manifest = dict(zip(columns, row))
    objects = conn.execute(
        "SELECT run_id, capture_id, digest, seq, dataset FROM yahoo_input_objects"
        " WHERE input_id = ? ORDER BY seq, capture_id",
        (input_id,),
    ).fetchall()
    manifest["objects"] = [dict(zip(["run_id", "capture_id", "digest", "seq", "dataset"], row)) for row in objects]
    return manifest


def iter_rows(conn: sqlite3.Connection, input_id: str, after: int) -> Iterator[dict[str, Any]]:
    rows = conn.execute(
        "SELECT run_id, capture_id, digest, seq, dataset FROM yahoo_input_objects"
        " WHERE input_id = ? AND seq > ? ORDER BY seq, capture_id",
        (input_id, after),
    ).fetchall()
    for row in rows:
        keys = ["run_id", "capture_id", "digest", "seq", "dataset"]
        yield dict(zip(keys, row))
