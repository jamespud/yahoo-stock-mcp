import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { makeTask, type Capture } from "../src/providers/yahoo-contracts.js";
import { flattenResponseText } from "../src/providers/yahoo-transport.js";
import { openDatabase } from "../src/storage/database.js";
import { applySqliteMigrations, loadSqliteMigrations } from "../src/storage/migrations.js";
import { closeStorageBackend, sqliteDatabase } from "../src/storage/sqlite.js";
import { acquireYahooRun, createYahooRun, queryYahooLeaves, readYahooPayload, releaseYahooRun, saveYahooCapture } from "../src/storage/yahoo-full.js";
import { scanLeaves } from "../src/storage/yahoo-history.js";
import { importV5 } from "../src/storage/yahoo-import.js";
import { freezeInput } from "../src/storage/yahoo-input.js";
import { backup, restore, sweep } from "../src/storage/yahoo-maintenance.js";
import { readCaptureBody } from "../src/storage/yahoo-objects.js";
import { assertCurrentLease, claim } from "../src/storage/yahoo-work.js";

const task = makeTask({
  dataset: "quote", scopeKey: "symbol:AAPL", variant: "quote",
  request: { method: "GET", host: "query1.finance.yahoo.com", path: "/v7/finance/quote" },
});
function capture(id: string, text: string, status = 200): Capture {
  const body = flattenResponseText(text, "application/json");
  return {
    ...task, ...task.request, ...body, id, status, body: null, query: {}, dynamic: false, error: null,
    fetchedAt: "2026-12-25T00:00:00Z", byteLength: Buffer.byteLength(body.bodyText),
    digest: createHash("sha256").update(body.bodyText).digest("hex"),
  };
}

async function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "v6-storage-"));
  const root = join(dir, "source"), file = join(root, "state.db");
  const env = { ...process.env };
  t.after(() => {
    closeStorageBackend();
    for (const key of ["YAHOO_STOCK_MCP_SQLITE_PATH", "YAHOO_STOCK_MCP_OBJECT_ROOT"]) {
      if (env[key] == null) delete process.env[key];
      else process.env[key] = env[key];
    }
    rmSync(dir, { recursive: true, force: true });
  });
  process.env.YAHOO_STOCK_MCP_SQLITE_PATH = file;
  delete process.env.YAHOO_STOCK_MCP_OBJECT_ROOT;
  const conn = openDatabase(file);
  applySqliteMigrations(conn);
  conn.close();
  const db = await sqliteDatabase();
  const { id: runId } = await createYahooRun({ manifest: { symbols: ["AAPL"] }, catalogVersion: "test", tasks: [task] });
  const save = (c: Capture) => saveYahooCapture({
    runId, task, capture: c, status: c.status === 200 ? "complete" : "restricted", terminal: "done",
  });
  return { dir, root, file, db, runId, save, copy: join(dir, "backup"), restored: join(dir, "restored") };
}

for (const consumer of ["payload", "history", "backup", "projection read"]) {
  test(consumer + " rejects a capture redirected to another valid same-size gzip", async t => {
    const { db, runId, root, copy, save } = await fixture(t);
    await save(capture("a", '{"x":1}'));
    await save(capture("b", '{"x":2}'));
    db.exec("UPDATE yahoo_capture_refs SET object_digest=(SELECT digest FROM yahoo_captures WHERE id='b') WHERE capture_id='a'");
    const q = { runId, captureId: "a" };
    const operation = consumer === "payload" ? readYahooPayload(q) : consumer === "history" ? queryYahooLeaves(q)
      : consumer === "backup" ? backup(root, copy) : readCaptureBody(db, runId, "a");
    await assert.rejects(operation, /digest|reference/i);
    assert.equal(existsSync(copy), false);
  });
}

test("history detects a missing reference even if no other captures match", async t => {
  const { runId, save, db } = await fixture(t);
  await save(capture("a", '{"x":1}'));
  db.exec("DELETE FROM yahoo_capture_refs");
  await assert.rejects(queryYahooLeaves({ runId, captureId: "a" }), /reference|digest/i);
});

test("backup refuses a source whose database is a symlink", async t => {
  const { root, file, dir, copy } = await fixture(t);
  closeStorageBackend();
  renameSync(file, join(dir, "real.db"));
  symlinkSync(join(dir, "real.db"), file);
  await assert.rejects(backup(root, copy), /symlink|SQLite|unsafe/i);
  assert.equal(existsSync(copy), false);
});

test("object publication rejects a linked objects directory before writing", async t => {
  const { dir, file, save } = await fixture(t);
  const outside = join(dir, "other");
  mkdirSync(outside);
  mkdirSync(file + "-objects");
  symlinkSync(outside, join(file + "-objects", "objects"), "dir");
  await assert.rejects(save(capture("a", "{}")), /unsafe|symlink/i);
  assert.deepEqual(readdirSync(outside), []);
});

test("payload rejects a linked gzip even if its bytes are identical", async t => {
  const { dir, file, runId, save } = await fixture(t);
  const a = capture("a", "{}");
  await save(a);
  const path = join(file + "-objects", "objects", a.digest + ".gz");
  renameSync(path, join(dir, "linked.gz"));
  symlinkSync(join(dir, "linked.gz"), path);
  await assert.rejects(readYahooPayload({ runId, captureId: "a" }), /unsafe|symlink|corrupt/i);
});

test("v5 cannot publish an unstripped discovery script even with matching leaves", async t => {
  const { dir, restored } = await fixture(t);
  const legacy = openDatabase(join(dir, "legacy.db"));
  const text = "var offlineExample = 42;";
  try {
    applySqliteMigrations(legacy, loadSqliteMigrations().slice(0, 7));
    legacy.db.exec(`INSERT INTO yahoo_runs(id,manifest_json,catalog_version,status,started_at,updated_at)
      VALUES ('r','{}','v5','partial','t','t')`);
    legacy.db.prepare(`INSERT INTO yahoo_captures VALUES
      ('r','s','t','discovery-asset','US','v','GET','h','/','{}',NULL,'t',200,'application/javascript',?,?,?,'[]',0,NULL)`)
      .run(text.length, createHash("sha256").update(text).digest("hex"), text);
    legacy.db.prepare("INSERT INTO yahoo_leaves VALUES ('r','s','t','discovery-asset','US','v','','string',?)").run(text);
  } finally { legacy.close(); }
  await assert.rejects(importV5(legacy.path, restored), /discovery/i);
  assert.equal(existsSync(restored), false);
});

test("successful captures stay eligible whether restricted evidence arrives first or last", async t => {
  const { db, runId, save } = await fixture(t);
  await save(capture("denied", '{"x":1}', 403));
  await save(capture("first", '{"x":1}'));
  await save(capture("second", '{"x":2}'));
  await save(capture("restricted", '{"x":2}', 403));
  assert.deepEqual(freezeInput(db, [runId]).objects.map(o => o.captureId), ["first", "second"]);
  assert.equal(db.prepare("SELECT count(*) n FROM yahoo_objects").get().n, 2);
});

test("restore releases process ownership and work claims without refunding requests", async t => {
  const { db, runId, root, copy, restored } = await fixture(t);
  const owner = await acquireYahooRun(runId);
  const lease = claim(db, runId, task, Date.now())!;
  const { reserve } = await import("../src/storage/yahoo-budget.js");
  reserve(db, lease, task.request.host, Date.now());
  await backup(root, copy);
  await restore(copy, restored);
  assertCurrentLease(db, lease, Date.now());
  await releaseYahooRun(runId, owner);
  closeStorageBackend();
  process.env.YAHOO_STOCK_MCP_SQLITE_PATH = join(restored, "state.db");
  const recovered = await sqliteDatabase();
  const newOwner = await acquireYahooRun(runId);
  assert.throws(() => assertCurrentLease(recovered, lease, Date.now()), /STALE_LEASE/);
  assert.equal(claim(recovered, runId, task, Date.now())?.generation, lease.generation + 1);
  assert.equal(recovered.prepare("SELECT requests_used FROM yahoo_runs").get().requests_used, 1);
  await releaseYahooRun(runId, newOwner);
});

test("an abandoned warehouse manifest does not pin its failed attempt forever", async t => {
  const { db, root, file } = await fixture(t);
  db.exec(`INSERT INTO yahoo_generation_jobs VALUES ('job','input','failed','t');
    INSERT INTO yahoo_generation_leases VALUES ('job','attempt-owner',1)`);
  const stage = join(file + "-warehouse", ".staging", "attempt-owner");
  mkdirSync(join(stage, "partitions"), { recursive: true });
  const manifest = join(stage, "manifest.json");
  const part = join(stage, "partitions", "data.parquet");
  writeFileSync(manifest, JSON.stringify({ id: "attempt-owner", inputId: "input", state: "staged" }));
  writeFileSync(part, "private staged file");
  for (const path of [manifest, part]) utimesSync(path, 1, 1);
  assert.deepEqual(await sweep(root, Date.now()), [manifest, part].sort());
});

test("same-run consumers keep independent metadata and a stable history snapshot", async t => {
  const { runId, db } = await fixture(t);
  const { buildCatalogTasks } = await import("../src/providers/yahoo-catalog.js");
  const tasks = buildCatalogTasks({ regions: ["US"], universe: ["US"] }).filter(t => t.variant === "summary");
  assert.equal(tasks.length, 2);
  const { addYahooTasks } = await import("../src/storage/yahoo-full.js");
  await addYahooTasks(runId, tasks);
  const c = capture("shared", '{"a":1,"b":2,"c":3}');
  const commit = async (task: typeof tasks[number]) => {
    const lease = claim(db, runId, task, Date.parse(c.fetchedAt))!;
    await saveYahooCapture({ runId, task, lease, now: () => Date.parse(c.fetchedAt), status: "complete",
      terminal: "done", capture: { ...c, dataset: task.dataset, scopeKey: task.scopeKey, variant: task.variant, taskKey: task.taskKey } });
  };
  await commit(tasks[0]);
  const first = await queryYahooLeaves({ runId, limit: 1 });
  assert.ok(first.nextCursor);
  await commit(tasks[1]);
  const rest = await queryYahooLeaves({ runId, cursor: first.nextCursor });
  assert.deepEqual(rest.rows.map(r => r.pointer), ["/b", "/c"]);
  assert.deepEqual(rest.rows.map(r => r.scopeKey), [tasks[0].scopeKey, tasks[0].scopeKey]);
  assert.equal((await queryYahooLeaves({ runId, scopeKey: tasks[1].scopeKey })).rows.length, 3);
  assert.equal(db.prepare("SELECT count(*) n FROM yahoo_objects").get().n, 1);
});

test("single-capture scans bind their prefix and return a continuation on initial deadline", async t => {
  const { db, runId, save } = await fixture(t);
  await save(capture("a", '{"a":1,"b":2}'));
  const q = { runId, captureId: "a", limit: 1, pointer: "/" };
  const first = await scanLeaves(db, q, 1024, Date.now() + 1000);
  assert.ok(first.nextCursor);
  await assert.rejects(scanLeaves(db, { ...q, cursor: first.nextCursor, pointer: "/b" }, 1024, Date.now() + 1000), /cursor/i);
  const expired = await scanLeaves(db, q, 1024, Date.now() - 1);
  assert.ok(expired.nextCursor);
  assert.equal(expired.scannedBytes, 0);
  const page = await scanLeaves(db, { ...q, cursor: expired.nextCursor }, 1024, Date.now() + 1000);
  assert.deepEqual(page.rows.map(r => r.pointer), ["/a"]);
});

for (const api of ["history", "single"]) {
  test(api + " slices large objects across empty pages and verifies the complete UTF-8 payload", async t => {
    const { db, runId, save } = await fixture(t);
    const c = capture("large", JSON.stringify({ x: "漢".repeat(3000), y: 17 }));
    await save(c);
    const q = { runId, captureId: c.id };
    let cursor: string | undefined, bytes = 0;
    const rows = [];
    do {
      const page = api === "history"
        ? await queryYahooLeaves({ ...q, cursor, pathPrefix: "/y", scanBytes: 1024 })
        : await scanLeaves(db, { ...q, cursor, pointer: "/y" }, 1024, Date.now() + 1000);
      assert.ok(page.scannedBytes > 0 && page.scannedBytes <= 1024);
      bytes += page.scannedBytes;
      assert.ok(bytes <= c.byteLength);
      if (page.nextCursor) assert.notEqual(page.nextCursor, cursor);
      cursor = page.nextCursor ?? undefined;
      rows.push(...page.rows.map(row => row.text));
    } while (cursor);
    assert.equal(bytes, c.byteLength);
    assert.deepEqual(rows, ["17"]);
  });
}

test("replacing an object during a partial scan cannot return unverified leaves", async t => {
  const { file, runId, save } = await fixture(t);
  const c = capture("a", JSON.stringify({ x: "a".repeat(8192) }));
  await save(c);
  const q = { runId, captureId: "a", scanBytes: 512 };
  const first = await queryYahooLeaves(q);
  assert.ok(first.nextCursor);
  writeFileSync(join(file + "-objects", "objects", c.digest + ".gz"), "bad");
  await assert.rejects(queryYahooLeaves({ ...q, cursor: first.nextCursor }), /CORRUPT|DIGEST/);
});

test("public history keeps the 4096-byte inclusive soft limit and resumes a larger object after eviction", async t => {
  const { save, runId } = await fixture(t);
  for (const size of [4096, 4097, 4098]) {
    await save(capture(String(size), JSON.stringify("x".repeat(size - 2))));
  }
  const q = { runId, scanBytes: 1 };
  const small = await queryYahooLeaves({ ...q, captureId: "4096" });
  assert.equal(small.scannedBytes, 4096);
  assert.equal(small.nextCursor, null);
  const first = await queryYahooLeaves({ ...q, captureId: "4097" });
  assert.equal(first.scannedBytes, 1);
  assert.ok(first.nextCursor);
  await queryYahooLeaves({ ...q, captureId: "4098" });
  const rest = await queryYahooLeaves({ runId, captureId: "4097", cursor: first.nextCursor, scanBytes: 4096 });
  assert.equal(rest.scannedBytes, 4096);
  assert.equal(rest.rows[0].text, "x".repeat(4095));
  assert.equal(rest.nextCursor, null);
});

test("a changed source snapshot invalidates a history cursor", async t => {
  const { db, runId, save } = await fixture(t);
  await save(capture("a", '{"x":1,"y":2}'));
  const first = await queryYahooLeaves({ runId, limit: 1 });
  assert.ok(first.nextCursor);
  db.exec("UPDATE yahoo_runs SET work_snapshot='other'");
  await assert.rejects(queryYahooLeaves({ runId, cursor: first.nextCursor }), /cursor/i);
});

test("an invalid object length cannot be reused by a new capture", async t => {
  const { db, save } = await fixture(t);
  await save(capture("a", '{"x":1}'));
  db.exec("UPDATE yahoo_objects SET bytes=bytes+1");
  await assert.rejects(save(capture("b", '{"x":1}')), /length|digest/i);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM yahoo_captures").get().n, 1);
});

test("work reuse records the digest and size of the bytes stored by the capture", async t => {
  const { db, runId } = await fixture(t);
  const c = capture("a", '{"x":1}');
  const now = Date.parse(c.fetchedAt);
  const lease = claim(db, runId, task, now)!;
  await saveYahooCapture({ task, runId, status: "complete", terminal: "done", now: () => now, lease,
    capture: { ...c, byteLength: 42, digest: "adapter-placeholder" } });
  const reuse = claim(db, runId, task, now + 1)?.reuse;
  assert.equal(reuse?.digest, c.digest);
  assert.equal(reuse?.byteLength, 7);
});

test("a swapped quote cannot produce a successful projection receipt", async t => {
  const { db, runId, save } = await fixture(t);
  const { project } = await import("../src/services/yahoo-project.js");
  for (const name of ["First", "Other"]) {
    const quote = { symbol: "AAPL", regularMarketPrice: 42, longName: name };
    await save(capture(name, JSON.stringify({ quoteResponse: { result: [quote] } })));
  }
  db.exec(`UPDATE yahoo_capture_refs SET object_digest=(SELECT digest FROM yahoo_captures WHERE id='Other')
    WHERE capture_id='First'`);
  const result = await project(db, runId, "First", undefined, true);
  assert.equal(result.status, "failed");
  assert.match(result.reasons.join(" "), /digest/i);
  assert.equal(db.prepare("SELECT count(*) n FROM yahoo_projection_receipts").get().n, 0);
  assert.equal(db.prepare("SELECT count(*) n FROM instruments").get().n, 0);
});

test("loose files cannot substitute for a database on backup or restore", async t => {
  const { dir, copy, restored } = await fixture(t);
  const loose = join(dir, "loose");
  mkdirSync(loose);
  writeFileSync(join(loose, "note"), "x");
  await assert.rejects(backup(loose, copy), /SQLite/);
  const digest = createHash("sha256").update("x").digest("hex");
  writeFileSync(join(loose, "manifest.json"), JSON.stringify({
    version: 1, files: [{ path: "note", bytes: 1, digest }],
    digest: createHash("sha256").update("note:1:" + digest).digest("hex"),
  }));
  await assert.rejects(restore(loose, restored), /SQLite/);
  assert.ok(!existsSync(copy) && !existsSync(restored));
});

test("restoring a v5 snapshot drops the process owner even before work claims existed", async t => {
  const { dir, copy, restored } = await fixture(t);
  const old = join(dir, "old");
  const source = openDatabase(join(old, "old.db"));
  try {
    applySqliteMigrations(source, loadSqliteMigrations().slice(0, 7));
    source.db.exec(`INSERT INTO yahoo_runs(id,manifest_json,catalog_version,status,started_at,updated_at,owner_pid,owner_token)
      VALUES ('r','{}','v5','running','t','t',123,'token')`);
    await backup(old, copy);
    await restore(copy, restored);
    assert.equal(source.db.prepare("SELECT owner_pid FROM yahoo_runs").get()?.owner_pid, 123);
    const recovered = openDatabase(join(restored, "old.db"));
    try {
      assert.equal(recovered.db.prepare("SELECT owner_pid FROM yahoo_runs").get()?.owner_pid, null);
    } finally { recovered.close(); }
  } finally { source.close(); }
});

test("backup rejects a frozen input redirected to another valid object", async t => {
  const { db, runId, save, root, copy } = await fixture(t);
  await save(capture("a", '{"x":1}'));
  await save(capture("b", '{"x":2}'));
  freezeInput(db, [runId]);
  db.exec("UPDATE yahoo_input_objects SET digest=(SELECT digest FROM yahoo_captures WHERE id='b') WHERE capture_id='a'");
  await assert.rejects(backup(root, copy), /frozen input/i);
});

test("backup rejects references with missing capture metadata", async t => {
  const { db, save, root, copy } = await fixture(t);
  await save(capture("a", "{}"));
  db.exec("DELETE FROM yahoo_captures");
  await assert.rejects(backup(root, copy), /capture/i);
});

test("history refuses a continuation whose capture disappeared", async t => {
  const { db, runId, save } = await fixture(t);
  await save(capture("a", '{"x":1,"y":2}'));
  const first = await queryYahooLeaves({ runId, limit: 1 });
  assert.ok(first.nextCursor);
  db.exec("DELETE FROM yahoo_captures");
  await assert.rejects(queryYahooLeaves({ runId, cursor: first.nextCursor }), /cursor|capture/i);
});

test("a nonempty object cannot be described as an empty response", async t => {
  const { db, runId, save } = await fixture(t);
  await save(capture("a", "{}"));
  db.exec("UPDATE yahoo_objects SET kind='empty'");
  await assert.rejects(readCaptureBody(db, runId, "a"), /kind|digest/i);
});

test("a discovery task cannot bypass stripping by relabeling the capture", async t => {
  const { dir, restored } = await fixture(t);
  const legacy = openDatabase(join(dir, "legacy.db"));
  try {
    applySqliteMigrations(legacy, loadSqliteMigrations().slice(0, 7));
    legacy.db.exec(`INSERT INTO yahoo_runs(id,manifest_json,catalog_version,status,started_at,updated_at)
      VALUES ('r','{}','v5','partial','t','t');
      INSERT INTO yahoo_tasks(run_id,task_key,dataset,scope_key,variant,method,host,path,query_json,status)
      VALUES ('r','t','discovery-asset','US','v','GET','h','/','{}','complete')`);
    legacy.db.prepare(`INSERT INTO yahoo_captures VALUES
      ('r','s','t','quote','US','v','GET','h','/','{}',NULL,'t',200,'application/javascript',1,?,'1','[]',0,NULL)`)
      .run(createHash("sha256").update("1").digest("hex"));
    legacy.db.exec("INSERT INTO yahoo_leaves VALUES ('r','s','t','quote','US','v','','string','1')");
  } finally { legacy.close(); }
  await assert.rejects(importV5(legacy.path, restored), /discovery/i);
  assert.equal(existsSync(restored), false);
});

test("copies of the database cannot read or archive another library's managed files", async t => {
  const { db, dir, runId, save, copy } = await fixture(t);
  await save(capture("a", "{}"));
  const other = join(dir, "other");
  mkdirSync(other);
  db.prepare("VACUUM INTO ?").run(join(other, "state.db"));
  const clone = openDatabase(join(other, "state.db"));
  try {
    await assert.rejects(readCaptureBody(clone.db, runId, "a"), /owner|library|belong/i);
    await assert.rejects(backup(other, copy), /owner|library|belong/i);
  } finally { clone.close(); }
});

test("backup rejects a committed warehouse job with no manifest even if there are no partitions", async t => {
  const { db, root, copy } = await fixture(t);
  db.exec(`INSERT INTO yahoo_generation_jobs VALUES ('job','input','committed','t');
    INSERT INTO yahoo_generations VALUES ('job','input',NULL,0,'v','t')`);
  await assert.rejects(backup(root, copy), /manifest/i);
});

test("an isolated verifier copy can read its own copied objects", async t => {
  const { file, save, runId } = await fixture(t);
  await save(capture("a", "{}"));
  const { snapshot } = await import("./yahoo-verifier-archive.js");
  const copy = snapshot(file);
  try {
    assert.equal((await readCaptureBody(copy.db, runId, "a")).toString(), "{}");
  } finally { copy.close(); }
});

test("publication rejects a changed library identity before writing new bytes", async t => {
  const { db, save, file } = await fixture(t);
  await save(capture("a", "{}"));
  db.exec("UPDATE yahoo_library SET library_id='replacement'");
  const b = capture("b", "[]");
  await assert.rejects(save(b), /library|owner/);
  assert.ok(!existsSync(join(file + "-objects", "objects", b.digest + ".gz")));
});

test("history opens an object archive from before work_snapshot was added", async t => {
  const { dir } = await fixture(t);
  const archive = openDatabase(join(dir, "archive.db"));
  try {
    applySqliteMigrations(archive, loadSqliteMigrations().slice(0, 17));
    archive.db.exec(`INSERT INTO yahoo_runs(id,manifest_json,catalog_version,status,started_at,updated_at)
      VALUES ('r','{}','early','success','t','t')`);
    const { stageObject } = await import("../src/storage/yahoo-objects.js");
    const root = join(dir, "early");
    const ref = await stageObject(root, capture("a", '{"a":1,"b":2}'));
    archive.db.prepare("INSERT INTO yahoo_objects VALUES (?,?,?,?, 't')").run(ref.digest, ref.bytes, ref.kind, root);
    archive.db.prepare(`INSERT INTO yahoo_captures VALUES
      ('r','a','t','quote','US','v','GET','h','/','{}',NULL,'t',200,'application/json',?,?,'','[]',0,NULL)`)
      .run(ref.bytes, ref.digest);
    archive.db.prepare("INSERT INTO yahoo_capture_refs VALUES ('r','a',?,2,1,'t')").run(ref.digest);
    const q = { runId: "r", captureId: "a", limit: 1 };
    const first = await scanLeaves(archive.db, q, 128, Date.now() + 1000);
    assert.ok(first.nextCursor);
    const last = await scanLeaves(archive.db, { ...q, cursor: first.nextCursor }, 128, Date.now() + 1000);
    assert.deepEqual([...first.rows, ...last.rows].map(row => row.text), ["1","2"]);
  } finally { archive.close(); }
});
