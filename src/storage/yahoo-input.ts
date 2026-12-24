import { createHash } from "node:crypto";
import type { SqliteConnection } from "./database.js";
import { withTransaction } from "./database.js";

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

export function freezeInput(db: SqliteConnection["db"], runIds: string[]): InputManifest {
  if (!runIds.length) throw new Error("cannot freeze an empty Yahoo input manifest");
  const objects: InputObjectRef[] = [];
  for (const runId of runIds) {
    const rows = db.prepare(
      "SELECT capture_id,object_digest,commit_index FROM yahoo_capture_refs WHERE run_id = ? ORDER BY commit_index"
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
  const libraryId = createHash("sha256").update(runIds.slice().sort().join("\n")).digest("hex").slice(0, 16);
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
  withTransaction({ db } as unknown as SqliteConnection, () => {
    db.prepare(
      `INSERT INTO yahoo_inputs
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
        `INSERT INTO yahoo_input_objects
         (input_id,run_id,capture_id,digest,seq,dataset,created_at)
         VALUES (?,?,?,?,?,?,?)`
      ).run(id, object.runId, object.captureId, object.digest, object.seq, object.dataset, new Date().toISOString());
    }
  });
  return manifest;
}
