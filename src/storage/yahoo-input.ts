import { createHash, randomUUID } from "node:crypto";
import type { SqliteConnection } from "./database.js";
import { withSqliteTransaction } from "./sqlite.js";

export interface InputObjectRef {
  captureId: string;
  runId: string;
  digest: string;
  seq: number;
  dataset: string;
}

export interface InputMemberRef {
  id: string;
  symbol: string;
  market: string;
  exchange: string;
  asset: string;
  firstSeen: number;
  validUntil: number | null;
  versionId: string;
  observedAt: number;
  availableAt: number;
}

export interface InputManifest {
  id: string;
  libraryId: string;
  through: number;
  schema: 1;
  runIds: string[];
  calendarVersion: string;
  parserVersion: string;
  mappingVersion: string;
  objects: InputObjectRef[];
  members: InputMemberRef[];
  watermarks?: Array<{ scopeKey: string; dataset: string; through: number }>;
}

export function inputIdFor(libraryId: string, through: number, refs: InputObjectRef[], members: InputMemberRef[] = []): string {
  const payload = {
    libraryId,
    through,
    schema: 1,
    objects: [...refs].sort((a, b) => a.seq - b.seq || a.captureId.localeCompare(b.captureId)),
    members: [...members].sort((a, b) => a.market.localeCompare(b.market) || a.id.localeCompare(b.id)),
  };
  return createHash("sha256").update(JSON.stringify(payload)).digest("hex").slice(0, 32);
}

function libraryIdFor(db: SqliteConnection["db"]): string {
  try {
    const row = db.prepare("SELECT library_id FROM yahoo_library WHERE id = 1").get() as any;
    if (row?.library_id) return String(row.library_id);
    const id = randomUUID();
    db.prepare("INSERT OR IGNORE INTO yahoo_library(id,library_id,created_at) VALUES (1,?,?)")
      .run(id, new Date().toISOString());
    return id;
  } catch {
    return createHash("sha256").update("legacy-library").digest("hex").slice(0, 16);
  }
}

export function freezeInput(db: SqliteConnection["db"], runIds: string[]): InputManifest {
  if (!runIds.length) throw new Error("cannot freeze an empty Yahoo input manifest");
  const objects: InputObjectRef[] = [];
  const watermarks = new Map<string, { scopeKey: string; dataset: string; through: number }>();
  for (const runId of runIds) {
    const rows = db.prepare(
      `SELECT r.capture_id,r.object_digest,r.commit_index,c.dataset
       FROM yahoo_capture_refs r
       JOIN yahoo_captures c ON c.run_id = r.run_id AND c.id = r.capture_id
       JOIN yahoo_objects o ON o.digest = r.object_digest
       WHERE r.run_id = ? AND c.http_status >= 200 AND c.http_status < 300 AND o.kind IN ('body','empty')
       ORDER BY r.commit_index`
    ).all(runId);
    for (const row of rows) {
      const dataset = String(row.dataset ?? "unknown");
      const seq = Number(row.commit_index);
      objects.push({
        captureId: String(row.capture_id),
        runId,
        digest: String(row.object_digest),
        seq,
        dataset,
      });
      const capture = db.prepare("SELECT scope_key FROM yahoo_captures WHERE run_id = ? AND id = ?").get(runId, row.capture_id) as any;
      const scopeKey = String(capture?.scope_key ?? "unknown");
      const key = `${scopeKey}\u0000${dataset}`;
      const prior = watermarks.get(key);
      if (!prior || prior.through < seq) watermarks.set(key, { scopeKey, dataset, through: seq });
    }
  }
  const members: InputMemberRef[] = [];
  if (runIds.length) {
    const placeholders = runIds.map(() => "?").join(",");
    const memberRows = db.prepare(
      `SELECT m.version_id,m.id,m.symbol,m.market,m.exchange,m.asset,m.first_seen,m.valid_until,v.created_at
       FROM yahoo_members m JOIN yahoo_member_versions v ON v.id = m.version_id
       WHERE v.run_id IN (${placeholders})
       ORDER BY m.market,m.id`
    ).all(...runIds);
    for (const row of memberRows as any[]) {
      const firstSeen = Number(row.first_seen);
      const observedAt = Date.parse(String(row.created_at));
      members.push({
        id: String(row.id),
        symbol: String(row.symbol),
        market: String(row.market).toUpperCase(),
        exchange: String(row.exchange ?? ""),
        asset: String(row.asset ?? "EQUITY").toUpperCase(),
        firstSeen,
        validUntil: row.valid_until == null ? null : Number(row.valid_until),
        versionId: String(row.version_id),
        observedAt: Number.isFinite(observedAt) ? observedAt : firstSeen,
        availableAt: Number.isFinite(observedAt) ? observedAt : firstSeen,
      });
    }
  }
  const libraryId = libraryIdFor(db);
  const through = Math.max(0, ...objects.map((o) => o.seq));
  const id = inputIdFor(libraryId, through, objects, members);
  const manifest: InputManifest = {
    id,
    libraryId,
    through,
    schema: 1,
    runIds: [...runIds],
    calendarVersion: "2026-12-24.v1",
    parserVersion: "2026-12-24.v1",
    mappingVersion: "2026-12-24.v1",
    objects,
    members,
    watermarks: [...watermarks.values()].sort((a, b) => a.scopeKey.localeCompare(b.scopeKey) || a.dataset.localeCompare(b.dataset)),
  };
  withSqliteTransaction(db, () => {
    db.prepare(
      `INSERT OR IGNORE INTO yahoo_inputs
       (id,library_id,through,schema,run_ids_json,calendar_version,parser_version,mapping_version,created_at,members_json)
       VALUES (?,?,?,?,?,?,?,?,?,?)`
    ).run(
      id,
      libraryId,
      through,
      manifest.schema,
      JSON.stringify(manifest.runIds),
      manifest.calendarVersion,
      manifest.parserVersion,
      manifest.mappingVersion,
      new Date().toISOString(),
      JSON.stringify(manifest.members)
    );
    for (const watermark of manifest.watermarks ?? []) {
      db.prepare(
        `INSERT OR IGNORE INTO yahoo_input_watermarks(input_id,library_id,scope_key,dataset,through)
         VALUES (?,?,?,?,?)`
      ).run(id, libraryId, watermark.scopeKey, watermark.dataset, watermark.through);
    }
    for (const object of objects) {
      db.prepare(
        `INSERT OR IGNORE INTO yahoo_input_objects
         (input_id,run_id,capture_id,digest,seq,dataset,created_at)
         VALUES (?,?,?,?,?,?,?)`
      ).run(id, object.runId, object.captureId, object.digest, object.seq, object.dataset, new Date().toISOString());
    }
  });
  return manifest;
}
