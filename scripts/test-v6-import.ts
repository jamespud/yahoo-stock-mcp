import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { importV5 } from "../src/storage/yahoo-import.js";
import { openDatabase } from "../src/storage/database.js";

test("v5_roundtrip_with_wal", async () => {
  const tmp = mkdtempSync(resolve(tmpdir(), "yahoo-v6-import-"));
  try {
    const src = resolve(tmp, "src.db");
    const dst = resolve(tmp, "dst");
    { const conn = openDatabase(src); conn.close(); }
    const report = await importV5(src, dst);
    assert.equal(report.sealed, true);
    const target = resolve(tmp, "dst2");
    const nonEmpty = resolve(tmp, "non-empty");
    mkdirSync(nonEmpty);
    writeFileSync(resolve(nonEmpty, "existing"), "x");
    await assert.rejects(importV5(src, nonEmpty));
    const corrupt = resolve(tmp, "corrupt.db");
    writeFileSync(corrupt, "not a database");
    await assert.rejects(importV5(corrupt, resolve(tmp, "corrupt-target")));
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
