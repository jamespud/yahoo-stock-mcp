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

export interface InputQualityRef {
  runId: string;
  symbol: string;
  seriesKey: string;
  status: string;
  httpStatus: number;
  checkedAt: string;
  historyEnd: number | null;
}

export interface InputVersionRef {
  id: string;
  entityKey: string;
  observedAt: number;
  availableAt: number | null;
  revision: string | null;
  valueText: string | null;
  flags: string[];
}

export interface InputStandardRef {
  runId: string;
  instrumentId: number;
  symbol: string;
  fullSync: boolean;
  intraday: string | null;
  status: string;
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
  quality: InputQualityRef[];
  versions: InputVersionRef[];
  standard: InputStandardRef[];
  watermarks?: Array<{ scopeKey: string; dataset: string; through: number }>;
}

// SQLite BINARY and Python's Unicode scalar ordering agree on valid UTF-8.
// localeCompare depends on the host locale and even orders "_" differently.
function compareText(left: string, right: string): number {
  if (left === right) return 0;
  return Buffer.compare(Buffer.from(left, "utf8"), Buffer.from(right, "utf8"));
}

export function inputIdFor(
  libraryId: string,
  through: number,
  refs: InputObjectRef[],
  members: InputMemberRef[] = [],
  quality: InputQualityRef[] = [],
  versions: InputVersionRef[] = [],
  standard: InputStandardRef[] = []
): string {
  const payload = {
    libraryId,
    through,
    schema: 1,
    objects: [...refs].sort((a, b) => a.seq - b.seq || compareText(a.captureId, b.captureId) || compareText(a.runId, b.runId)),
    members: [...members].sort((a, b) => compareText(a.market, b.market) || compareText(a.id, b.id) || compareText(a.versionId, b.versionId)),
    quality: [...quality].sort((a, b) => compareText(a.runId, b.runId) || compareText(a.symbol, b.symbol) || compareText(a.seriesKey, b.seriesKey)),
    versions: [...versions].sort((a, b) => compareText(a.id, b.id)),
    standard: [...standard].sort((a, b) => compareText(a.runId, b.runId) || a.instrumentId - b.instrumentId),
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
  const placeholders = runIds.map(() => "?").join(",");
  const quality: InputQualityRef[] = runIds.length
    ? (db.prepare(
        `SELECT run_id,symbol,series_key,status,http_status,checked_at,history_end
         FROM yahoo_field_capabilities WHERE run_id IN (${placeholders})
         ORDER BY run_id,symbol,series_key`
      ).all(...runIds) as any[]).map((row) => ({
        runId: String(row.run_id),
        symbol: String(row.symbol),
        seriesKey: String(row.series_key),
        status: String(row.status),
        httpStatus: Number(row.http_status ?? 0),
        checkedAt: String(row.checked_at),
        historyEnd: row.history_end == null ? null : Number(row.history_end),
      }))
    : [];
  const versions: InputVersionRef[] = runIds.length
    ? (db.prepare(
        `SELECT DISTINCT v.id,v.entity_key,v.observed_at,v.available_at,v.revision,v.value_text,v.flags_json
         FROM yahoo_versions v
         JOIN (
           SELECT DISTINCT o.symbol || '|' || c.path || '|' || o.series_key || '|' || o.as_of_date || '|' ||
                           o.period || '|' || o.currency || '|' || o.basis AS entity_key
           FROM yahoo_observations o
           JOIN yahoo_captures c ON c.run_id = o.run_id AND c.id = o.capture_id
           WHERE o.run_id IN (${placeholders})
         ) k ON k.entity_key = v.entity_key
         ORDER BY v.id`
      ).all(...runIds) as any[]).map((row) => ({
        id: String(row.id),
        entityKey: String(row.entity_key),
        observedAt: Number(row.observed_at),
        availableAt: row.available_at == null ? null : Number(row.available_at),
        revision: row.revision == null ? null : String(row.revision),
        valueText: row.value_text == null ? null : String(row.value_text),
        flags: JSON.parse(String(row.flags_json ?? "[]")),
      }))
    : [];
  const standard: InputStandardRef[] = runIds.length
    ? (db.prepare(
        `SELECT run_id,instrument_id,symbol,full_sync,intraday,status
         FROM yahoo_compat_sync WHERE run_id IN (${placeholders})
         ORDER BY run_id,instrument_id`
      ).all(...runIds) as any[]).map((row) => ({
        runId: String(row.run_id),
        instrumentId: Number(row.instrument_id),
        symbol: String(row.symbol),
        fullSync: Number(row.full_sync) !== 0,
        intraday: row.intraday == null ? null : String(row.intraday),
        status: String(row.status),
      }))
    : [];
  const libraryId = libraryIdFor(db);
  const through = Math.max(0, ...objects.map((o) => o.seq));
  const id = inputIdFor(libraryId, through, objects, members, quality, versions, standard);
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
    quality,
    versions,
    standard,
    watermarks: [...watermarks.values()].sort((a, b) => compareText(a.scopeKey, b.scopeKey) || compareText(a.dataset, b.dataset)),
  };
  withSqliteTransaction(db, () => {
    db.prepare(
      `INSERT OR IGNORE INTO yahoo_inputs
       (id,library_id,through,schema,run_ids_json,calendar_version,parser_version,mapping_version,created_at,
        members_json,quality_json,versions_json,standard_json)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`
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
      JSON.stringify(manifest.members),
      JSON.stringify(manifest.quality),
      JSON.stringify(manifest.versions),
      JSON.stringify(manifest.standard)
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
