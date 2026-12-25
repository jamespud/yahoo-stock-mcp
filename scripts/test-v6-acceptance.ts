import { createHash } from "node:crypto";
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, linkSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { stageObject } from "../src/storage/yahoo-objects.js";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { openDatabase } from "../src/storage/database.js";
import { freezeMembers } from "../src/storage/yahoo-members.js";
import { applySqliteMigrations, loadSqliteMigrations } from "../src/storage/migrations.js";
import { verifyV6 } from "./verify-yahoo-v6.js";

test("rank verification binds each preset to its active round and latest frozen version", async t => {
  const tmp = mkdtempSync(resolve(tmpdir(), "yahoo-v6-ranks-"));
  const path = resolve(tmp, "archive.db");
  const conn = openDatabase(path);
  t.after(() => {
    conn.close();
    rmSync(tmp, { recursive: true, force: true });
  });
  applySqliteMigrations(conn);
  const db = conn.db;
  db.exec(`INSERT INTO yahoo_runs(id,manifest_json,catalog_version,status,started_at,updated_at)
    VALUES ('run','{}','test','success','2026-01-01','2026-01-01')`);
  const task = db.prepare(`INSERT INTO yahoo_tasks(run_id,task_key,dataset,scope_key,variant,method,host,path,query_json,status)
    VALUES ('run',?,'screener','market:US:en-US',?,?,'fixture','/','{}','complete')`);
  const freeze = (name: string, round: number, ranked: boolean) => freezeMembers(db, "run", {
    scopeKey: "market:US:en-US:predefined:" + name, round, rawUnique: 1, matched: 1, total: 1,
    memberComplete: true, rankComplete: ranked, gaps: [],
  }, [{ id: "US:A", symbol: "A", market: "US", exchange: "NMS", asset: "EQUITY", firstSeen: 1, validUntil: null }]);
  const verified = async () => (await verifyV6(["--db", path])).results.rankComplete;
  task.run("a", "predefined:actives:0", "GET");
  freeze("actives", 1, true);
  assert.equal(await verified(), true);
  task.run("b", "predefined:gainers:0", "GET");
  task.run("probe", "predefined:gainers:probe:0", "POST");
  freeze("gainers", 1, false);
  assert.equal(await verified(), false, "another ranked preset cannot cover gainers");
  freeze("gainers", 1, true);
  assert.equal(await verified(), true);
  task.run("retry", "retry:predefined:gainers:0", "GET");
  assert.equal(await verified(), false, "round one cannot certify the retry");
  freeze("gainers", 2, true);
  assert.equal(await verified(), true);
  freeze("gainers", 2, false);
  assert.equal(await verified(), false, "a superseded version cannot certify the active round");
});

test("no_false_green", async () => {
  const tmp = mkdtempSync(resolve(tmpdir(), "yahoo-v6-acceptance-"));
  try {
    const dbPath = resolve(tmp, "v6.db");
    const conn = openDatabase(dbPath);
    applySqliteMigrations(conn, loadSqliteMigrations());
    conn.db.prepare(
      `INSERT INTO yahoo_runs
       (id,manifest_json,catalog_version,status,started_at,updated_at)
       VALUES ('run','{}','test','running','2026-01-01T00:00:00Z','2026-01-01T00:00:00Z')`
    ).run();
    const bodyText = '{"quoteResponse":{"result":[{"symbol":"AAPL"}]}}';
    const ref = await stageObject(resolve(tmp, "objects"), {
      dataset: "quote", status: 200, bodyText,
    });
    conn.db.prepare(
      `INSERT INTO yahoo_objects
       (digest,bytes,kind,root_path,created_at)
       VALUES (?,?,'body',?,?)`
    ).run(ref.digest, ref.bytes, resolve(tmp, "objects"), new Date().toISOString());
    conn.db.prepare(`INSERT INTO yahoo_captures
      (run_id,id,task_key,dataset,scope_key,variant,method,host,path,query_json,request_body,fetched_at,http_status,content_type,byte_length,digest,body_text,redacted_paths_json,dynamic,error)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run("run", "c1", "task", "quote", "symbol:AAPL", "quote", "GET", "query1.finance.yahoo.com", "/v7/finance/quote", "{}", null, "2026-01-01T00:00:00Z", 200, "application/json", Buffer.byteLength(bodyText), ref.digest, "", "[]", 0, null);
    conn.db.prepare(
      `INSERT INTO yahoo_capture_refs
       (run_id,capture_id,object_digest,leaf_count,commit_index,created_at)
       VALUES ('run','c1',?,?,1,?)`
    ).run(ref.digest, 1, new Date().toISOString());
    conn.close();
    const result = await verifyV6(["--db", dbPath]);
    assert.equal(result.exitCode, 0);
    assert.equal(result.results.archive, "complete");
    assert.equal(result.results.live, "unverified");
    assert.equal(result.results.rankComplete, true);
    assert.equal(result.results.space, "unverified");
    const receipts = openDatabase(dbPath);
    receipts.db.exec(`INSERT INTO instruments(id,symbol) VALUES (1,'AAPL');
      INSERT INTO yahoo_projection_receipts VALUES ('run','c1','stale-digest',1)`);
    const staleReceipt = await verifyV6(["--db", dbPath]);
    assert.equal(staleReceipt.exitCode, 1);
    assert.match(staleReceipt.gaps.join(" "), /receipt/i);
    receipts.db.exec("DELETE FROM yahoo_projection_receipts");
    receipts.close();
    for (const size of ["NaN", "-1", "0", "0.5", "Infinity"]) {
      assert.equal((await verifyV6(["--db", dbPath, "--baseline-bytes", size])).exitCode, 1);
    }
    const oversize = await verifyV6(["--db", dbPath, "--max-bytes", "1"]);
    assert.equal(oversize.exitCode, 1);
    assert.equal(oversize.results.space, "failed");
    const objectFile = resolve(tmp, "objects", "objects", `${ref.digest}.gz`);
    const original = readFileSync(objectFile);
    writeFileSync(objectFile, Buffer.from("corrupt"));
    const corrupt = await verifyV6(["--db", dbPath]);
    assert.equal(corrupt.exitCode, 1);
    assert.equal(corrupt.results.corruptObjects, 1);
    writeFileSync(objectFile, original);
    const outside = resolve(tmp, "other.gz");
    renameSync(objectFile, outside);
    symlinkSync(outside, objectFile);
    assert.equal((await verifyV6(["--db", dbPath])).exitCode, 1, "a valid digest cannot authorize a linked object");
    rmSync(objectFile);
    renameSync(outside, objectFile);
    const second = await stageObject(resolve(tmp, "objects"), {
      dataset: "quote", status: 200, bodyText: '{"quoteResponse":{}}',
    });
    const db = openDatabase(dbPath);
    db.db.prepare("INSERT INTO yahoo_objects(digest,bytes,kind,root_path,created_at) VALUES (?,?,?,?,?)")
      .run(second.digest, second.bytes, second.kind, resolve(tmp, "objects"), new Date().toISOString());
    db.db.prepare(`INSERT INTO yahoo_captures
      (run_id,id,task_key,dataset,scope_key,variant,method,host,path,query_json,request_body,fetched_at,http_status,content_type,byte_length,digest,body_text,redacted_paths_json,dynamic,error)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run("run", "c2", "task", "quote", "symbol:AAPL", "quote", "GET", "query1.finance.yahoo.com", "/v7/finance/quote", "{}", null, "2026-01-01T00:00:00Z", 200, "application/json", second.bytes, second.digest, "", "[]", 0, null);
    db.db.prepare("INSERT INTO yahoo_capture_refs(run_id,capture_id,object_digest,leaf_count,commit_index,created_at) VALUES (?,?,?,?,?,?)")
      .run("run", "c2", second.digest, 1, 2, new Date().toISOString());
    db.db.prepare("UPDATE yahoo_captures SET task_key='other' WHERE id='c2'").run();
    db.close();
    assert.equal((await verifyV6(["--db", dbPath])).exitCode, 0, "different tasks can share a variant");
    const update = openDatabase(dbPath);
    update.db.prepare("UPDATE yahoo_captures SET task_key='task' WHERE id='c2'").run();
    update.close();
    const repeated = await verifyV6(["--db", dbPath]);
    assert.equal(repeated.results.rankComplete, false);
    assert.equal(repeated.exitCode, 1);
    const failedSend = await stageObject(resolve(tmp, "objects"), { dataset: "quote", status: 0, bodyText: "" });
    const retry = openDatabase(dbPath);
    retry.db.prepare("INSERT INTO yahoo_objects VALUES (?,?,?,?,?)").run(
      failedSend.digest, 0, failedSend.kind, resolve(tmp, "objects"), new Date().toISOString());
    retry.db.prepare("UPDATE yahoo_captures SET http_status=0,error='offline',digest=?,byte_length=0 WHERE id='c1'")
      .run(failedSend.digest);
    retry.db.prepare("UPDATE yahoo_capture_refs SET object_digest=?,leaf_count=0 WHERE capture_id='c1'")
      .run(failedSend.digest);
    retry.close();
    const recovered = await verifyV6(["--db", dbPath]);
    assert.equal(recovered.exitCode, 0, recovered.gaps.join("\n"));
    assert.equal(recovered.results.evidenceOnly, 1);
    const incomplete = openDatabase(dbPath);
    incomplete.db.prepare("DELETE FROM yahoo_capture_refs WHERE capture_id='c2'").run();
    incomplete.close();
    assert.equal((await verifyV6(["--db", dbPath])).results.missingCaptureRefs, 1);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("verify_v6_imports_v5_source_before_archive_checks", async () => {
  const tmp = mkdtempSync(resolve(tmpdir(), "yahoo-v6-acceptance-import-"));
  try {
    const source = resolve(tmp, "v5.db");
    const target = resolve(tmp, "v6");
    const legacy = openDatabase(source);
    applySqliteMigrations(legacy, loadSqliteMigrations().slice(0, 7));
    legacy.db.prepare(
      `INSERT INTO yahoo_runs(id,manifest_json,catalog_version,status,started_at,updated_at)
       VALUES ('run','{}','test','success','2026-01-01T00:00:00Z','2026-01-01T00:00:00Z')`
    ).run();
    const body = '{"quoteResponse":{"result":[{"symbol":"AAPL"}]}}';
    legacy.db.prepare(
      `INSERT INTO yahoo_captures
       (run_id,id,task_key,dataset,scope_key,variant,method,host,path,query_json,request_body,
        fetched_at,http_status,content_type,byte_length,digest,body_text,redacted_paths_json,dynamic,error)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
    ).run("run", "c1", "task", "quote", "symbol:AAPL", "quote", "GET",
      "query1.finance.yahoo.com", "/v7/finance/quote", "{}", null, "2026-01-01T00:00:00Z",
      200, "application/json", Buffer.byteLength(body), createHash("sha256").update(body).digest("hex"), body, "[]", 0, null);
    legacy.db.prepare(
      `INSERT INTO yahoo_leaves(run_id,capture_id,task_key,dataset,scope_key,variant,pointer,value_type,value_text)
       VALUES ('run','c1','task','quote','symbol:AAPL','quote','/quoteResponse/result/0/symbol','string','AAPL')`
    ).run();
    legacy.close();
    const original = readFileSync(source);
    const result = await verifyV6(["--source", source, "--target", target]);
    assert.equal(result.exitCode, 1, "tiny fixture exceeds the 25% size gate");
    assert.equal(result.results.baselineBytes, original.length);
    assert.equal(result.results.space, "failed");
    assert.equal((result.results.imported as any).sealed, true);
    assert.equal(result.results.archive, "complete");
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("live verification can run before initialization with one shared explicit budget",async()=>{
  const dir=mkdtempSync(resolve(tmpdir(),"yahoo-live-empty-"));
  try {
    const calls:string[]=[];
    const mock={capture:async(task:any)=>{
      calls.push(task.scopeKey);
      return {status:403,byteLength:10};
    }};
    const args=["--live","--target",resolve(dir,"fresh"),"--output",resolve(dir,"report.json")];
    assert.equal((await verifyV6(args.slice(0,3),mock as any)).exitCode,2);
    assert.deepEqual(calls,[]);
    const result=await verifyV6([...args,"--max-requests","7","--max-bytes","1000"],mock as any);
    assert.equal(result.exitCode,2);
    assert.equal(result.results.requestsUsed,7);
    assert.deepEqual(calls,[...new Array(6).fill("probe:US"),"probe:HK"]);
    assert.deepEqual(JSON.parse(readFileSync(resolve(dir,"report.json"),"utf8")),result);
  } finally {
    rmSync(dir,{recursive:true,force:true});
  }
});

test("--packed replays the tarball over stdio, including empty scans and exact numeric leaves", async t => {
  const dir = mkdtempSync(resolve(tmpdir(), "v6-packed-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = resolve(dir, "archive.db");
  const root = resolve(dir, "objects");
  const conn = openDatabase(path);
  applySqliteMigrations(conn, loadSqliteMigrations().slice(0, 24));
  conn.db.exec(`
    INSERT INTO yahoo_runs(id,manifest_json,catalog_version,status,started_at,updated_at)
    VALUES ('r','{}','test','partial','2026-01-01','2026-01-01');
  `);
  const stamp = "2026-01-01";
  const bodies = [
    '{"large":9007199254740993,"~a/b":1.50e+4,"null":null,"empty":{},"flag":false}',
    JSON.stringify({ values: Array.from({ length: 501 }, (_, i) => i), text: "查".repeat(90000) }),
    "",
  ];
  for (const [i, bodyText] of bodies.entries()) {
    const dataset = bodyText ? "quote" : "discovery-page";
    const ref = await stageObject(root, { dataset, bodyText, status: 200 });
    conn.db.prepare("INSERT INTO yahoo_objects VALUES (?,?,?,?,?)").run(ref.digest, ref.bytes, ref.kind, root, stamp);
    conn.db.prepare(`INSERT INTO yahoo_captures
      (run_id,id,task_key,dataset,scope_key,variant,method,host,path,query_json,fetched_at,http_status,
       content_type,byte_length,digest,body_text,redacted_paths_json)
      VALUES ('r',?,?,?,'symbol:AAPL','test','GET','fixture','/','{}',?,200,'application/json',?,?,'','[]')`)
      .run("c" + i, "task" + i, dataset, stamp, bodyText ? ref.bytes : 400, bodyText ? ref.digest : "evidence");
    conn.db.prepare("INSERT INTO yahoo_capture_refs VALUES ('r',?,?,?,?,?)")
      .run("c" + i, ref.digest, [5, 502, 0][i], i + 1, stamp);
  }
  for (const key of ["B", "D"]) {
    conn.db.prepare(`INSERT INTO yahoo_field_registry VALUES ('r',?,'12M','USD','{"field":"Revenue"}','test')`).run(key);
    conn.db.prepare("INSERT INTO yahoo_field_mappings VALUES ('r',?,'Revenue',0)").run(key);
    conn.db.prepare("INSERT INTO yahoo_template_versions VALUES ('r','layout',?,?,'[]','[]','parsed')").run(key, stamp);
    conn.db.prepare("INSERT INTO yahoo_field_capabilities VALUES ('r','AAPL',?,'verified',?,200,NULL)").run(key, stamp);
    conn.db.prepare("INSERT INTO yahoo_observations VALUES ('r','c0','AAPL',?,?,NULL,'12M','USD','reported',10,?,0,?)")
      .run(key, stamp, key, stamp);
  }
  conn.close();
  const output = resolve(dir, "evidence.json");
  const result = await verifyV6(["--db", path, "--packed", "--output", output]);
  assert.equal(result.exitCode, 0, result.gaps.join("\n"));
  assert.equal(result.results.packed, "complete");
  assert.deepEqual(JSON.parse(readFileSync(output, "utf8")), result);
  const audit = result.results.packedAudit as any;
  assert.equal(audit.captures, 3);
  assert.equal(audit.leaves, 507);
  assert.equal(audit.historyPages, 4);
  assert.equal(audit.payloadPages, 4);
  assert.deepEqual(audit.seriesRows, { fields: 2, observations: 2, capabilities: 2, templates: 2 });
  assert.equal(audit.legacyOffsetChecks, 4);
  assert.ok(audit.emptyContinuations > 0);
  assert.equal(audit.matchAfterEmpty, true);
  assert.equal(audit.schemaVersion, loadSqliteMigrations().at(-1)!.version);
  assert.ok(audit.rejectedCursors >= 4);
  assert.equal(audit.snapshotChecks, 5);
  const original = openDatabase(path);
  assert.equal(original.db.prepare("SELECT count(*) AS n FROM schema_migrations").get()!.n, 24);
  assert.equal(original.db.prepare("SELECT count(*) AS n FROM yahoo_captures").get()!.n, 3);
  assert.equal(original.db.prepare("SELECT count(*) AS n FROM yahoo_series_revisions").get()!.n, 0);
  original.close();
  assert.equal(result.results.live, "unverified");

  // The object and its ref still agree. Only the original capture metadata is wrong.
  const edit = openDatabase(path);
  edit.db.exec("UPDATE yahoo_captures SET digest = 'wrong' WHERE id = 'c0'");
  edit.close();
  const plain = await verifyV6(["--db", path]);
  assert.equal(plain.exitCode, 1);
  assert.equal(plain.results.archive, "failed");
  assert.equal(plain.results.packed, undefined);
  const failed = await verifyV6(["--db", path, "--packed"]);
  assert.equal(failed.exitCode, 1);
  assert.equal(failed.results.packed, "unverified");
  assert.match(failed.gaps.join(" "), /c0.*digest/i);
});

test("a verifier report cannot overwrite input, backup, object or SQLite sidecar files", async t => {
  const dir = mkdtempSync(resolve(tmpdir(), "v6-output-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const source = resolve(dir, "source.db");
  const target = resolve(dir, "imported");
  const legacy = openDatabase(source);
  applySqliteMigrations(legacy, loadSqliteMigrations().slice(0, 7));
  legacy.close();
  const original = readFileSync(source);
  const alias = resolve(dir, "alias.json");
  symlinkSync(source, alias);
  const other = resolve(dir, "existing.json");
  writeFileSync(other, "keep");
  const report = (path: string) => verifyV6(["--source", source, "--target", target, "--output", path]);
  for (const out of [source, alias, other, source + "-journal", target, resolve(target, "source.db")]) {
    const result = await report(out);
    assert.equal(result.exitCode, 1);
    assert.match(result.gaps.join(" "), /output/i);
    assert.deepEqual(readFileSync(source), original);
    assert.equal(readFileSync(other, "utf8"), "keep");
    assert.equal(existsSync(target), false);
  }
  const hard = resolve(dir, "hard.json");
  linkSync(source, hard);
  assert.match((await report(hard)).gaps.join(" "), /output/i);
  assert.deepEqual(readFileSync(source), original);
});

test("the verifier checks standard closes at the receipted observation time", async t => {
  const dir = mkdtempSync(resolve(tmpdir(), "v6-standard-audit-"));
  const path = resolve(dir, "quotes.db");
  const conn = openDatabase(path);
  t.after(() => {
    conn.close();
    rmSync(dir, { recursive: true, force: true });
  });
  applySqliteMigrations(conn);
  const db = conn.db;
  const stamp = "2024-01-04T16:00:00Z";
  db.exec(`INSERT INTO instruments(id,symbol) VALUES(1,'AAPL');
    INSERT INTO yahoo_runs(id,manifest_json,catalog_version,status,started_at,updated_at)
    VALUES ('r','{}','test','success','2024-01-04','2024-01-04')`);
  for (const [i, interval] of ["1d", "5m"].entries()) {
    const bodyText = JSON.stringify({ chart: { result: [{ meta: { symbol: "AAPL", dataGranularity: interval },
      timestamp: [1704153600], indicators: { quote: [{ close: [42] }] } }] } });
    const ref = await stageObject(dir, { dataset: "chart", status: 200, bodyText });
    db.prepare("INSERT INTO yahoo_objects VALUES (?,?,?,?,?)").run(ref.digest, ref.bytes, ref.kind, dir, stamp);
    db.prepare(`INSERT INTO yahoo_captures
      (run_id,id,task_key,dataset,scope_key,variant,method,host,path,query_json,fetched_at,http_status,
       content_type,byte_length,digest,body_text,redacted_paths_json)
      VALUES ('r',?,?,'chart','symbol:AAPL','history','GET','fixture','/',?,?,200,'application/json',?,?,'','[]')`)
      .run(interval, interval, JSON.stringify({ interval, period1: "0", period2: "1704240000" }), stamp, ref.bytes, ref.digest);
    db.prepare("INSERT INTO yahoo_capture_refs VALUES ('r',?,?,4,?,?)").run(interval, ref.digest, i+1, stamp);
    db.prepare("INSERT INTO yahoo_projection_receipts VALUES ('r',?,?,1)").run(interval, ref.digest);
  }
  db.prepare("INSERT INTO daily_bars(instrument_id,trade_date,close,yahoo_observed_at_ms) VALUES (1,'2024-01-02','42',?)")
    .run(Date.parse(stamp));
  db.prepare("INSERT INTO intraday_bars(instrument_id,bar_interval,ts,close,yahoo_observed_at_ms) VALUES (1,'5m','2024-01-02 00:00:00','42',?)")
    .run(Date.parse(stamp));
  const audit = () => verifyV6(["--db", path]);
  assert.equal((await audit()).exitCode, 0);
  db.exec("UPDATE daily_bars SET close='99'");
  assert.equal((await audit()).exitCode, 1);
  db.exec("UPDATE daily_bars SET yahoo_observed_at_ms=yahoo_observed_at_ms+1");
  assert.equal((await audit()).exitCode, 0, "newer observations supersede old receipts");
  db.exec("DELETE FROM intraday_bars");
  assert.equal((await audit()).results.projectedBars, "failed");
});
