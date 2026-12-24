import type { SqliteConnection } from "../storage/database.js";
import { freezeInput, type InputManifest } from "../storage/yahoo-input.js";

export interface ProjectionResult {
  id: string;
  status: "complete" | "limited" | "paused" | "failed";
  required: boolean;
  reasons: string[];
}

export async function project(db: SqliteConnection["db"], runId: string, scopeId: string): Promise<ProjectionResult> {
  if (!db.prepare("SELECT 1 FROM yahoo_capture_refs WHERE run_id = ? AND capture_id = ?").get(runId, scopeId)) {
    throw new Error(`missing Yahoo input object: ${runId}/${scopeId}`);
  }
  return { id: scopeId, status: "complete", required: true, reasons: [] };
}

export { freezeInput } from "../storage/yahoo-input.js";

export function freezeInputs(db: SqliteConnection["db"], runIds: string[]): InputManifest {
  return freezeInput(db, runIds);
}
