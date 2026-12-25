import gzip
import hashlib
import json
import sqlite3

import pytest

from stock_quant.warehouse.inputs import input_id_for, iter_rows, open_input


def _object(tmp_path, body: bytes, digest: str | None = None) -> tuple[str, str]:
    digest = digest or hashlib.sha256(body).hexdigest()
    root = tmp_path / "root"
    (root / "objects").mkdir(parents=True, exist_ok=True)
    (root / "objects" / f"{digest}.gz").write_bytes(gzip.compress(body))
    return digest, str(root)


def _db(tmp_path):
    conn = sqlite3.connect(tmp_path / "inputs.db")
    conn.executescript(
        """
        CREATE TABLE yahoo_inputs (
          id TEXT PRIMARY KEY,
          library_id TEXT NOT NULL,
          through INTEGER NOT NULL,
          schema INTEGER NOT NULL DEFAULT 1,
          run_ids_json TEXT NOT NULL,
          calendar_version TEXT NOT NULL,
          parser_version TEXT NOT NULL,
          mapping_version TEXT NOT NULL,
          created_at TEXT NOT NULL,
          members_json TEXT NOT NULL DEFAULT '[]',
          quality_json TEXT NOT NULL DEFAULT '[]',
          versions_json TEXT NOT NULL DEFAULT '[]',
          standard_json TEXT NOT NULL DEFAULT '[]'
        );
        CREATE TABLE yahoo_input_objects (
          input_id TEXT NOT NULL REFERENCES yahoo_inputs(id) ON DELETE CASCADE,
          run_id TEXT NOT NULL,
          capture_id TEXT NOT NULL,
          digest TEXT NOT NULL,
          seq INTEGER NOT NULL,
          dataset TEXT NOT NULL,
          created_at TEXT NOT NULL,
          PRIMARY KEY (input_id, run_id, capture_id)
        );
        CREATE TABLE yahoo_objects (
          digest TEXT PRIMARY KEY,
          bytes INTEGER NOT NULL,
          kind TEXT NOT NULL,
          root_path TEXT NOT NULL,
          created_at TEXT NOT NULL
        );
        """
    )
    return conn


def test_open_input_and_iter_rows(tmp_path):
    conn = _db(tmp_path)
    body = b'{"ok":true}'
    digest, root = _object(tmp_path, body)
    objects = [{"captureId": "c1", "runId": "run-1", "digest": digest, "seq": 1, "dataset": "quote"}]
    input_id = input_id_for("lib-1", 1, 1, objects)
    conn.execute(
        "INSERT INTO yahoo_objects VALUES (?,?,?,?,?)",
        (digest, len(body), "body", root, "2026-01-01T00:00:00Z"),
    )
    conn.execute(
        "INSERT INTO yahoo_inputs (id,library_id,through,schema,run_ids_json,calendar_version,parser_version,mapping_version,created_at,members_json) VALUES (?,?,?,?,?,?,?,?,?,?)",
        (input_id, "lib-1", 1, 1, '["run-1"]', "2026-12-24.v1", "2026-12-24.v1", "2026-12-24.v1", "2026-01-01T00:00:00Z", "[]"),
    )
    conn.execute(
        "INSERT INTO yahoo_input_objects VALUES (?,?,?,?,?,?,?)",
        (input_id, "run-1", "c1", digest, 1, "quote", "2026-01-01T00:00:00Z"),
    )
    conn.commit()
    manifest = open_input(conn, "lib-1", input_id)
    assert manifest["id"] == input_id
    assert manifest["through"] == 1
    assert manifest["objects"][0]["captureId"] == "c1"
    rows = list(iter_rows(conn, input_id, 0))
    assert [row["captureId"] for row in rows] == ["c1"]
    assert list(iter_rows(conn, input_id, 1)) == []
    conn.close()


def test_rejects_cross_library_tampered_and_path_escape(tmp_path):
    conn = _db(tmp_path)
    body = b'{"ok":true}'
    digest, root = _object(tmp_path, body)
    objects = [{"captureId": "c1", "runId": "run-1", "digest": digest, "seq": 1, "dataset": "quote"}]
    input_id = input_id_for("lib-1", 1, 1, objects)
    conn.execute("INSERT INTO yahoo_objects VALUES (?,?,?,?,?)", (digest, len(body), "body", root, "2026-01-01T00:00:00Z"))
    conn.execute(
        "INSERT INTO yahoo_inputs (id,library_id,through,schema,run_ids_json,calendar_version,parser_version,mapping_version,created_at,members_json) VALUES (?,?,?,?,?,?,?,?,?,?)",
        (input_id, "lib-1", 1, 1, '["run-1"]', "2026-12-24.v1", "2026-12-24.v1", "2026-12-24.v1", "2026-01-01T00:00:00Z", "[]"),
    )
    conn.execute(
        "INSERT INTO yahoo_input_objects VALUES (?,?,?,?,?,?,?)",
        (input_id, "run-1", "c1", digest, 1, "quote", "2026-01-01T00:00:00Z"),
    )
    conn.commit()
    with pytest.raises(ValueError, match="not found"):
        open_input(conn, "lib-2", input_id)
    (tmp_path / "root" / "objects" / f"{digest}.gz").write_bytes(gzip.compress(b"tampered"))
    with pytest.raises(ValueError, match="digest mismatch"):
        open_input(conn, "lib-1", input_id)
    conn.execute("UPDATE yahoo_objects SET root_path = ? WHERE digest = ?", (str(tmp_path / "outside"), digest))
    conn.commit()
    with pytest.raises(ValueError, match="missing"):
        open_input(conn, "lib-1", input_id)
    conn.close()


def test_frozen_members_are_bound_into_input_id(tmp_path):
    conn = _db(tmp_path)
    body = b'{"ok":true}'
    digest, root = _object(tmp_path, body)
    objects = [{"captureId": "c1", "runId": "run-1", "digest": digest, "seq": 1, "dataset": "quote"}]
    members = [{
        "id": "US:AAPL", "symbol": "AAPL", "market": "US", "exchange": "NMS", "asset": "EQUITY",
        "firstSeen": 1700000000000, "validUntil": None, "versionId": "mv-1",
        "observedAt": 1700000000000, "availableAt": 1700000000000,
    }]
    input_id = input_id_for("lib-1", 1, 1, objects, members)
    conn.execute("INSERT INTO yahoo_objects VALUES (?,?,?,?,?)", (digest, len(body), "body", root, "2026-01-01T00:00:00Z"))
    conn.execute(
        "INSERT INTO yahoo_inputs (id,library_id,through,schema,run_ids_json,calendar_version,parser_version,mapping_version,created_at,members_json) VALUES (?,?,?,?,?,?,?,?,?,?)",
        (input_id, "lib-1", 1, 1, '["run-1"]', "2026-12-24.v1", "2026-12-24.v1", "2026-12-24.v1",
         "2026-01-01T00:00:00Z", json.dumps(members)),
    )
    conn.execute(
        "INSERT INTO yahoo_input_objects VALUES (?,?,?,?,?,?,?)",
        (input_id, "run-1", "c1", digest, 1, "quote", "2026-01-01T00:00:00Z"),
    )
    conn.commit()
    manifest = open_input(conn, "lib-1", input_id)
    assert manifest["members"] == members
    conn.execute("UPDATE yahoo_inputs SET members_json = '[]' WHERE id = ?", (input_id,))
    conn.commit()
    with pytest.raises(ValueError, match="id mismatch"):
        open_input(conn, "lib-1", input_id)
    conn.close()


def test_quality_version_and_standard_refs_are_bound_into_input_id(tmp_path):
    conn = _db(tmp_path)
    body = b'{"ok":true}'
    digest, root = _object(tmp_path, body)
    objects = [{"captureId": "c1", "runId": "run-1", "digest": digest, "seq": 1, "dataset": "quote"}]
    quality = [{
        "runId": "run-1", "symbol": "AAPL", "seriesKey": "EQT07_12M", "status": "verified",
        "httpStatus": 200, "checkedAt": "2026-01-01T00:00:00Z", "historyEnd": 1700000000,
    }]
    versions = [{
        "id": "v1", "entityKey": "AAPL|/fixture|EQT07_12M|2024-09-30|12M|USD|restated",
        "observedAt": 1700000000000, "availableAt": 1700000000000, "revision": "digest-1",
        "valueText": "101", "flags": [],
    }]
    standard = [{
        "runId": "run-1", "instrumentId": 1, "symbol": "AAPL", "fullSync": True,
        "intraday": None, "status": "success",
    }]
    input_id = input_id_for("lib-1", 1, 1, objects, [], quality, versions, standard)
    conn.execute("INSERT INTO yahoo_objects VALUES (?,?,?,?,?)", (digest, len(body), "body", root, "2026-01-01T00:00:00Z"))
    conn.execute(
        """INSERT INTO yahoo_inputs
           (id,library_id,through,schema,run_ids_json,calendar_version,parser_version,mapping_version,
            created_at,members_json,quality_json,versions_json,standard_json)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)""",
        (input_id, "lib-1", 1, 1, '["run-1"]', "2026-12-24.v1", "2026-12-24.v1", "2026-12-24.v1",
         "2026-01-01T00:00:00Z", "[]", json.dumps(quality), json.dumps(versions), json.dumps(standard)),
    )
    conn.execute(
        "INSERT INTO yahoo_input_objects VALUES (?,?,?,?,?,?,?)",
        (input_id, "run-1", "c1", digest, 1, "quote", "2026-01-01T00:00:00Z"),
    )
    conn.commit()
    manifest = open_input(conn, "lib-1", input_id)
    assert manifest["quality"] == quality
    assert manifest["versions"] == versions
    assert manifest["standard"] == standard
    conn.execute("UPDATE yahoo_inputs SET versions_json = '[]' WHERE id = ?", (input_id,))
    conn.commit()
    with pytest.raises(ValueError, match="id mismatch"):
        open_input(conn, "lib-1", input_id)
    conn.close()


def _mixed_quality():
    return [{
        "runId": "run-1", "symbol": "AAPL", "seriesKey": key, "status": "verified",
        "httpStatus": 200, "checkedAt": "2026-01-01T00:00:00Z", "historyEnd": None,
    } for key in ["EQ001_12M", "EQ001A_3M", "annualAccountsPayable", "shares_out", "quarterlyRevenue"]]


def test_locale_independent_id_breaks_capture_and_member_ties():
    obj = {"captureId": "c1", "runId": "run-1", "digest": hashlib.sha256(b'{"ok":true}').hexdigest(),
           "seq": 1, "dataset": "quote"}
    quality = _mixed_quality()
    assert input_id_for("lib-1", 1, 1, [obj], quality=quality) == "51744a85083d75c11c219ea432ea6264"
    other = {**obj, "runId": "run-2"}
    assert input_id_for("lib-1", 1, 1, [obj, other]) == input_id_for("lib-1", 1, 1, [other, obj])
    members = [{"market": "US", "id": "AAPL", "versionId": v} for v in ["mv-A", "mv-z"]]
    assert input_id_for("lib-1", 1, 1, [obj], members) == input_id_for("lib-1", 1, 1, [obj], members[::-1])


def test_old_node_manifest_with_mixed_series_still_checks_all_quality_and_object_bytes(tmp_path):
    # Generated by the original en-US Node writer, before bytewise sorting.
    legacy_id = "b3640c80b39f1d7750963a838e04a4bc"
    conn = _db(tmp_path)
    body = b'{"ok":true}'
    digest, root = _object(tmp_path, body)
    quality = _mixed_quality()
    conn.execute("INSERT INTO yahoo_objects VALUES (?,?,?,?,?)", (digest, len(body), "body", root, "t"))
    conn.execute(
        """INSERT INTO yahoo_inputs
           (id,library_id,through,schema,run_ids_json,calendar_version,parser_version,mapping_version,
            created_at,quality_json) VALUES (?,'lib-1',1,1,'["run-1"]','1','1','1','t',?)""",
        (legacy_id, json.dumps(quality)),
    )
    conn.execute("INSERT INTO yahoo_input_objects VALUES (?,'run-1','c1',?,1,'quote','t')", (legacy_id, digest))
    assert open_input(conn, "lib-1", legacy_id)["quality"] == quality
    conn.execute("UPDATE yahoo_inputs SET quality_json=?", (json.dumps([{**quality[0], "status": "changed"}, *quality[1:]]),))
    with pytest.raises(ValueError, match="id mismatch"):
        open_input(conn, "lib-1", legacy_id)
    conn.execute("UPDATE yahoo_inputs SET quality_json=?", (json.dumps(quality),))
    (tmp_path / "root" / "objects" / f"{digest}.gz").write_bytes(gzip.compress(b"tampered"))
    with pytest.raises(ValueError, match="digest mismatch"):
        open_input(conn, "lib-1", legacy_id)
    conn.close()


@pytest.mark.parametrize("through,run_ids", [(0, ["run"]), (1, ["other"])])
def test_rejects_even_self_consistent_hash_outside_frozen_boundary(tmp_path, through, run_ids):
    conn = _db(tmp_path)
    digest, root = _object(tmp_path, b"{}")
    objects = [{"captureId": "c", "runId": "run", "digest": digest, "seq": 1, "dataset": "series"}]
    frozen = input_id_for("lib", through, 1, objects)
    conn.execute("INSERT INTO yahoo_objects VALUES (?,2,'body',?,'t')", (digest, root))
    conn.execute("""INSERT INTO yahoo_inputs (id,library_id,through,run_ids_json,calendar_version,
                    parser_version,mapping_version,created_at) VALUES (?,'lib',?,?,'1','1','1','t')""",
                 (frozen, through, json.dumps(run_ids)))
    conn.execute("INSERT INTO yahoo_input_objects VALUES (?,'run','c',?,1,'series','t')", (frozen, digest))
    with pytest.raises(ValueError, match="boundary"):
        open_input(conn, "lib", frozen)
    with pytest.raises(ValueError, match="boundary"):
        list(iter_rows(conn, frozen, 0))
