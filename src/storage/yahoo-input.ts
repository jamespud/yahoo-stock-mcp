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
}

export function inputIdFor(libraryId: string, through: number, refs: InputObjectRef[]): string {
  const payload = {
    libraryId,
    through,
    schema: 1,
    objects: [...refs].sort((a, b) => a.seq - b.seq || a.captureId.localeCompare(b.captureId)),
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
      objects.push({
        captureId: String(row.capture_id),
        runId,
        digest: String(row.object_digest),
        seq: Number(row.commit_index),
        dataset: String(row.dataset ?? "unknown"),
      });
    }
  }
  const libraryId = libraryIdFor(db);
  const through = Math.max(0, ...objects.map((o) => o.seq));
  const id = inputIdFor(libraryId, through, objects);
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
  };
  withSqliteTransaction(db, () => {
    db.prepare(
      `INSERT OR IGNORE INTO yahoo_inputs
       (id,library_id,through,schema,run_ids_json,calendar_version,parser_version,mapping_version,created_at)
       VALUES (?,?,?,?,?,?,?,?,?)`
    ).run(
      id,
      libraryId,
      through,
      manifest.schema,
      JSON.stringify(manifest.runIds),
      manifest.calendarVersion,
      manifest.parserVersion,
      manifest.mappingVersion,
      new Date().toISOString()
    );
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
