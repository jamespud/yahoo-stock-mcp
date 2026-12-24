import { randomUUID } from "node:crypto";
import { sqliteDatabase, withSqliteTransaction } from "./sqlite.js";
import type { Manifest } from "../providers/yahoo-contracts.js";
import type { ScopeKind, ScopePlan } from "../services/yahoo-scopes.js";

export type Outcome = "complete" | "limited" | "paused" | "failed";

export interface Result {
  id: string;
  status: Outcome;
  required: boolean;
  reasons: string[];
}

export function settle(parts: Result[]): { status: Outcome; exitCode: 0 | 1 | 2 } {
  if (!parts.length) return { status: "failed", exitCode: 1 };
  if (parts.some((part) => part.required && part.status === "failed")) {
    return { status: "failed", exitCode: 1 };
  }
  if (parts.some((part) => part.status === "paused")) {
    return { status: "paused", exitCode: 2 };
  }
  if (parts.some((part) => part.required && part.status === "limited")) {
    return { status: "limited", exitCode: 2 };
  }
  return { status: "complete", exitCode: 0 };
}

export async function createGroup(
  plans: ScopePlan[],
  nowMs: number,
  frozenVersion = "2026-12-24.v1",
  suppliedRunIds?: string[]
): Promise<{ id: string; runIds: string[] }> {
  if (!plans.length) throw new Error("cannot create an empty Yahoo scope group");
  const id = randomUUID();
  const db = await sqliteDatabase();
  const now = new Date(nowMs).toISOString();
  const runIds: string[] = [];
  withSqliteTransaction(db, () => {
    db.prepare("INSERT INTO yahoo_scope_groups(id,created_at,updated_at) VALUES (?,?,?)")
      .run(id, now, now);
    const upsert = db.prepare(
      `INSERT INTO yahoo_scope_results
       (group_id,run_id,kind,key,manifest_json,frozen_version,from_ts,to_ts,outputs_json,required,status,reasons_json,created_at,updated_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,'paused','[]',?,?)`
    );
    for (const [index, plan] of plans.entries()) {
      const runId = suppliedRunIds?.[index] ?? randomUUID();
      runIds.push(runId);
      upsert.run(
        id,
        runId,
        plan.kind,
        plan.key,
        JSON.stringify(plan.manifest),
        frozenVersion,
        plan.manifest.from ? Date.parse(plan.manifest.from) : null,
        plan.manifest.to ? Date.parse(plan.manifest.to) : null,
        JSON.stringify(plan.manifest.outputs ?? ["archive"]),
        plan.kind === "probe" ? 0 : 1,
        now,
        now
      );
    }
  });
  return { id, runIds };
}

export async function readGroupResults(groupId: string): Promise<Result[]> {
  const db = await sqliteDatabase();
  const rows = db.prepare(
    "SELECT * FROM yahoo_scope_results WHERE group_id = ? ORDER BY key"
  ).all(groupId);
  return rows.map((row: any) => ({
    id: String(row.run_id),
    status: String(row.status) as Outcome,
    required: Number(row.required) !== 0,
    reasons: JSON.parse(String(row.reasons_json)),
  }));
}

export async function updateGroupResult(
  groupId: string,
  runId: string,
  result: Omit<Result, "id">
): Promise<void> {
  const db = await sqliteDatabase();
  const now = new Date().toISOString();
  const updated = db.prepare(
    `UPDATE yahoo_scope_results
     SET status = ?, required = ?, reasons_json = ?, updated_at = ?
     WHERE group_id = ? AND run_id = ?`
  ).run(result.status, result.required ? 1 : 0, JSON.stringify(result.reasons), now, groupId, runId);
  if (!updated.changes) throw new Error(`yahoo scope result not found: ${groupId}/${runId}`);
}


export interface GroupEntry {
  groupId: string;
  runId: string;
  kind: ScopeKind;
  key: string;
  manifest: Manifest;
  required: boolean;
  status: Outcome;
  reasons: string[];
}

export async function readGroupEntries(groupId: string): Promise<GroupEntry[]> {
  const db = await sqliteDatabase();
  const rows = db.prepare("SELECT * FROM yahoo_scope_results WHERE group_id = ? ORDER BY key").all(groupId);
  return rows.map((row: any) => ({
    groupId,
    runId: String(row.run_id),
    kind: String(row.kind) as ScopeKind,
    key: String(row.key),
    manifest: JSON.parse(String(row.manifest_json)),
    required: Number(row.required) !== 0,
    status: String(row.status) as Outcome,
    reasons: JSON.parse(String(row.reasons_json)),
  }));
}

export async function replaceGroupRun(
  groupId: string,
  placeholderRunId: string,
  actualRunId: string,
  result: Omit<Result, "id">
): Promise<void> {
  const db = await sqliteDatabase();
  const updated = db.prepare(
    `UPDATE yahoo_scope_results
     SET run_id = ?, status = ?, required = ?, reasons_json = ?, updated_at = ?
     WHERE group_id = ? AND run_id = ?`
  ).run(actualRunId, result.status, result.required ? 1 : 0, JSON.stringify(result.reasons), Date.now(), groupId, placeholderRunId);
  if (!updated.changes) throw new Error(`yahoo scope result not found: ${groupId}/${placeholderRunId}`);
}
