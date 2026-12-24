import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { backup, restore, sweep } from "../src/storage/yahoo-maintenance.js";

test("reader_pins_manifest", async () => {
  const tmp = mkdtempSync(resolve(tmpdir(), "yahoo-v6-recovery-"));
  try {
    const root = resolve(tmp, "root");
    mkdirSync(root);
    writeFileSync(resolve(root, "a.db"), "data");
    const backupDir = resolve(tmp, "backup");
    const digest = await backup(root, backupDir);
    assert.ok(digest);
    const restored = resolve(tmp, "restored");
    await restore(backupDir, restored);
    assert.ok(resolve(restored, "a.db"));
    const expiredOrphan = resolve(root, "x.tmp");
    writeFileSync(expiredOrphan, "junk");
    const removed = await sweep(root, Date.now());
    assert.ok(removed.includes(expiredOrphan));
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
