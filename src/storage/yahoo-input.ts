import { createHash } from "node:crypto";
import type { SqliteConnection } from "./database.js";
import { withSqliteTransaction } from "./sqlite.js";

export const YAHOO_INPUT_VERSION = "2026-12-24.v1";

export interface InputObjectRef {
  captureId: string;
  runId: string;
  digest: string;
  seq: number;
  dataset: string;
  metadata?: {
    scopeKey: string;
    variant: string;
    httpStatus: number;
    fetchedAt: string;
    queryJson: string;
    path: string;
    taskStatus: string | null;
    taskTerminal?: string;
    recheck?: { starts: number[]; availableAt: number };
    error: string | null;
  };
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

// A complete directory supersedes the previous snapshot even if it is empty.
// Store its boundary in the hashed member evidence, separately from listings.
interface UniverseBoundary {
  completeUniverse: true;
  market: string;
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
  runId: string;
  captureId: string;
  digest: string;
  seq: number;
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
  universes: UniverseBoundary[];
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
  members: (InputMemberRef | UniverseBoundary)[] = [],
  quality: InputQualityRef[] = [],
  versions: InputVersionRef[] = [],
  standard: InputStandardRef[] = []
): string {
  const payload = {
    libraryId,
    through,
    schema: 1,
    objects: [...refs].sort((a, b) => a.seq - b.seq || compareText(a.captureId, b.captureId) || compareText(a.runId, b.runId)),
    members: [...members].sort((a, b) => compareText(a.market, b.market) ||
      compareText("id" in a ? a.id : "", "id" in b ? b.id : "") || compareText(a.versionId, b.versionId)),
    quality: [...quality].sort((a, b) => compareText(a.runId, b.runId) || compareText(a.symbol, b.symbol) || compareText(a.seriesKey, b.seriesKey)),
    versions: [...versions].sort((a, b) => compareText(a.id, b.id)),
    standard: [...standard].sort((a, b) => compareText(a.runId, b.runId) || a.instrumentId - b.instrumentId),
  };
  return createHash("sha256").update(JSON.stringify(payload)).digest("hex").slice(0, 32);
}

function libraryIdFor(db: SqliteConnection["db"]): string {
  // Migration 0017 assigns this identity. Regenerating it would silently
  // detach an existing library from its historical inputs and cursors.
  const id = db.prepare("SELECT library_id FROM yahoo_library WHERE id = 1").get()?.library_id;
  if (typeof id !== "string" || !id.trim()) throw new Error("missing Yahoo library identity");
  return id;
}

export function freezeInput(db: SqliteConnection["db"], runIds: string[]): InputManifest {
  if (!runIds.length) throw new Error("cannot freeze an empty Yahoo input manifest");
  // Read the capture, ledger, and watermarks in the same snapshot we publish.
  return withSqliteTransaction(db, () => freezeSnapshot(db, [...new Set(runIds)]));
}

function freezeSnapshot(db: SqliteConnection["db"], runIds: string[]): InputManifest {
  const libraryId = libraryIdFor(db);
  const objects: InputObjectRef[] = [];
  let through = 0;
  const watermarks = new Map<string, { scopeKey: string; dataset: string; through: number }>();
  const clock = db.prepare("SELECT calendar_json FROM yahoo_runs WHERE id=?");
  for (const runId of runIds) {
    const calendar = JSON.parse(String(clock.get(runId)?.calendar_json ?? "{}"));
    if (calendar.recheck && !calendar.publication) throw new Error("cannot freeze an incomplete recheck");
    const rows = db.prepare(
      `SELECT c.id AS capture_id,r.object_digest,r.commit_index,c.dataset,c.scope_key,c.variant,c.http_status,
              c.digest,c.byte_length,o.bytes,
              c.fetched_at,c.query_json,c.path,c.error,t.status AS task_status,t.terminal AS task_terminal
       FROM yahoo_captures c
       LEFT JOIN yahoo_capture_refs r ON c.run_id = r.run_id AND c.id = r.capture_id
       LEFT JOIN yahoo_tasks t ON t.run_id = c.run_id AND t.task_key = c.task_key
       LEFT JOIN yahoo_objects o ON o.digest = r.object_digest
       WHERE c.run_id = ? AND c.http_status = 200 AND c.dataset NOT IN ('discovery-page','discovery-asset')
       ORDER BY r.commit_index`
    ).all(runId);
    for (const row of rows) {
      // The bytes may also be referenced by a failed request. The capturing
      // response determines eligibility, not the first writer of the gzip.
      if (row.bytes == null) throw new Error(`missing object reference for ${runId}/${row.capture_id}`);
      if (row.object_digest !== row.digest || row.bytes !== row.byte_length)
        throw new Error(`capture digest or length mismatch for ${runId}/${row.capture_id}`);
      // The immutable HTTP objects also contain incomplete and superseded
      // windows. Only the pairs committed together may enter a generation.
      const recheck = calendar.publication?.[String(row.capture_id)];
      if (calendar.recheck && !recheck) continue;
      const dataset = String(row.dataset ?? "unknown");
      const seq = Number(row.commit_index);
      through = Math.max(through, seq);
      const scopeKey = String(row.scope_key);
      objects.push({
        captureId: String(row.capture_id),
        runId,
        digest: String(row.object_digest),
        seq,
        dataset,
        metadata: {
          scopeKey,
          ...(recheck ? { recheck } : {}),
          variant: String(row.variant),
          httpStatus: Number(row.http_status),
          fetchedAt: String(row.fetched_at),
          queryJson: String(row.query_json),
          path: String(row.path),
          taskStatus: row.task_status == null ? null : String(row.task_status),
          ...(row.task_terminal === "partial-chart" ? { taskTerminal: "partial-chart" } : {}),
          error: row.error == null ? null : String(row.error),
        },
      });
      const key = `${scopeKey}\u0000${dataset}`;
      const prior = watermarks.get(key);
      if (!prior || prior.through < seq) watermarks.set(key, { scopeKey, dataset, through: seq });
    }
  }
  const members: InputMemberRef[] = [];
  const boundaries = new Map<string, UniverseBoundary>();
  if (runIds.length) {
    const placeholders = runIds.map(() => "?").join(",");
    const memberRows = db.prepare(
      `SELECT v.id AS version_id,v.scope_key,v.member_complete,v.total,v.matched,
              m.id,m.symbol,m.market,m.exchange,m.asset,m.first_seen,m.valid_until,v.created_at
       FROM yahoo_member_versions v LEFT JOIN yahoo_members m ON v.id = m.version_id
       WHERE v.run_id IN (${placeholders})
          OR v.id IN (SELECT j.value FROM yahoo_runs r, json_each(r.calendar_json,'$.refresh.versions') j
            WHERE r.id IN (${placeholders}) AND NOT EXISTS (
              SELECT 1 FROM yahoo_member_versions cur WHERE cur.run_id=r.id AND cur.scope_key='universe:'||j.key))
       ORDER BY m.market,m.id`
    ).all(...runIds,...runIds);
    for (const row of memberRows as any[]) {
      const firstSeen = Number(row.first_seen);
      const observedAt = Date.parse(String(row.created_at));
      if (!Number.isSafeInteger(observedAt) || observedAt < 0) throw new Error("invalid member observation time");
      const universe = /^universe:([^:]+)$/.exec(row.scope_key);
      if (universe && row.member_complete === 1 && row.total === row.matched) {
        boundaries.set(row.version_id, {
          completeUniverse: true, market: universe[1].toUpperCase(), versionId: row.version_id,
          observedAt, availableAt: observedAt,
        });
      }
      if (row.id == null) continue;
      members.push({
        id: String(row.id),
        symbol: String(row.symbol),
        market: String(row.market).toUpperCase(),
        exchange: String(row.exchange ?? ""),
        asset: String(row.asset ?? "EQUITY").toUpperCase(),
        firstSeen,
        validUntil: row.valid_until == null ? null : Number(row.valid_until),
        versionId: String(row.version_id),
        observedAt,
        availableAt: observedAt,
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
  const versions: InputVersionRef[] = db.prepare(
    `SELECT v.*,c.fetched_at FROM yahoo_versions v
     JOIN yahoo_capture_refs r ON r.run_id = v.run_id AND r.capture_id = v.capture_id
       AND r.object_digest = v.object_digest AND r.commit_index = v.commit_index
     JOIN yahoo_captures c ON c.run_id = r.run_id AND c.id = r.capture_id
     WHERE r.run_id IN (${placeholders}) AND c.http_status = 200
       AND v.is_projection = 0 AND c.dataset IN ('series','statements')
     ORDER BY v.id`
  ).all(...runIds).filter(row => Date.parse(String(row.fetched_at)) === Number(row.observed_at)).map(row => ({
    id: String(row.id),
    runId: String(row.run_id),
    captureId: String(row.capture_id),
    digest: String(row.object_digest),
    seq: Number(row.commit_index),
    entityKey: String(row.entity_key),
    observedAt: Number(row.observed_at),
    availableAt: row.available_at == null ? null : Number(row.available_at),
    revision: row.revision == null ? null : String(row.revision),
    valueText: row.value_text == null ? null : String(row.value_text),
    flags: JSON.parse(String(row.flags_json)),
  }));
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
  const universes = [...boundaries.values()];
  const memberEvidence = [...members, ...universes];
  const id = inputIdFor(libraryId, through, objects, memberEvidence, quality, versions, standard);
  const manifest: InputManifest = {
    id,
    libraryId,
    through,
    schema: 1,
    runIds: [...runIds],
    calendarVersion: YAHOO_INPUT_VERSION,
    parserVersion: YAHOO_INPUT_VERSION,
    mappingVersion: YAHOO_INPUT_VERSION,
    objects,
    members,
    universes,
    quality,
    versions,
    standard,
    watermarks: [...watermarks.values()].sort((a, b) => compareText(a.scopeKey, b.scopeKey) || compareText(a.dataset, b.dataset)),
  };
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
    JSON.stringify(memberEvidence),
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
       (input_id,run_id,capture_id,digest,seq,dataset,created_at,metadata_json)
       VALUES (?,?,?,?,?,?,?,?)`
    ).run(id, object.runId, object.captureId, object.digest, object.seq, object.dataset, new Date().toISOString(),
      JSON.stringify(object.metadata));
  }
  return manifest;
}
