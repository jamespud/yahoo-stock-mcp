import { createHash, randomUUID } from "node:crypto";
import { withSqliteTransaction } from "./sqlite.js";

export interface PartitionRow {
  dataset: string;
  market: string;
  period: string;
  key: string;
  row: unknown;
}

export function stagePartitionRows(db: any, jobId: string, rows: PartitionRow[], through?: number): void {
  withSqliteTransaction(db, () => {
    const existing = db.prepare("SELECT job_id FROM yahoo_generation_jobs WHERE job_id = ?").get(jobId);
    if (!existing) {
      const parsed = Number((/^input-(\d+)$/.exec(jobId) ?? [])[0] ?? through ?? 0);
      db.prepare("INSERT INTO yahoo_generation_jobs(job_id,input_id,state,created_at) VALUES (?,?,?,?)")
        .run(jobId, jobId, "staged", new Date().toISOString());
    }
    for (const row of rows) {
      db.prepare(
        `INSERT INTO yahoo_staging_rows(job_id,dataset,market,period,row_key,row_json)
         VALUES (?,?,?,?,?,?)
         ON CONFLICT(job_id,dataset,market,period,row_key) DO UPDATE SET row_json = excluded.row_json`
      ).run(jobId, row.dataset, row.market, row.period, row.key, JSON.stringify(row.row));
    }
  });
}

export function publishGeneration(db: any, jobId: string, inputId: string, expectedParent: string | null): string {
  const id = "gen-" + createHash("sha256")
    .update(`${jobId}:${inputId}:${expectedParent ?? "root"}:${Date.now()}:${randomUUID()}`)
    .digest("hex").slice(0, 16);
  const inputManifest = db.prepare("SELECT through FROM yahoo_inputs WHERE id = ?").get(inputId) as any;
  const through = Number(inputManifest?.through ?? (/^input-(\d+)$/.exec(inputId) ?? [])[1] ?? 0);
  withSqliteTransaction(db, () => {
    const latest = db.prepare("SELECT id FROM yahoo_generations ORDER BY created_at DESC, id DESC LIMIT 1").get();
    if (expectedParent !== null && (!latest || String(latest.id) !== expectedParent)) throw new Error("STALE_PARENT");
    if (expectedParent === null && latest) throw new Error("STALE_PARENT");
    db.prepare("INSERT INTO yahoo_generations(id,input_id,parent_id,through,build_version,created_at) VALUES (?,?,?,?,?,?)")
      .run(id, inputId, expectedParent, through, "2026-12-24.v1", new Date().toISOString());
    const rows = db.prepare("SELECT dataset,market,period,row_key,row_json FROM yahoo_staging_rows WHERE job_id = ? ORDER BY dataset,market,period,row_key").all(jobId);
    const groups = new Map<string, any[]>();
    for (const row of rows) {
      const key = `${row.dataset}:${row.market}:${row.period}`;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key)!.push(row);
    }
    for (const [key, group] of groups) {
      const [dataset, market, period] = key.split(":");
      const digest = createHash("sha256").update(group.map((r) => r.row_json).join("\n")).digest("hex");
      db.prepare(
        "INSERT INTO yahoo_generation_partitions(generation_id,dataset,market,period,row_count,digest) VALUES (?,?,?,?,?,?)"
      ).run(id, dataset, market, period, group.length, digest);
      for (const row of group) {
        db.prepare(
          "INSERT INTO yahoo_partition_rows(generation_id,dataset,market,period,row_key,row_json) VALUES (?,?,?,?,?,?)"
        ).run(id, dataset, market, period, row.row_key, row.row_json);
      }
    }
    if (expectedParent) {
      const inherited = db.prepare(
        `SELECT dataset,market,period,row_count,digest
         FROM yahoo_generation_partitions WHERE generation_id = ? ORDER BY dataset,market,period`
      ).all(expectedParent) as any[];
      for (const part of inherited) {
        const key = `${part.dataset}:${part.market}:${part.period}`;
        if (groups.has(key)) continue;
        db.prepare(
          "INSERT INTO yahoo_generation_partitions(generation_id,dataset,market,period,row_count,digest) VALUES (?,?,?,?,?,?)"
        ).run(id, part.dataset, part.market, part.period, part.row_count, part.digest);
        db.prepare(
          `INSERT INTO yahoo_partition_rows(generation_id,dataset,market,period,row_key,row_json)
           SELECT ?, dataset, market, period, row_key, row_json
           FROM yahoo_partition_rows
           WHERE generation_id = ? AND dataset = ? AND market = ? AND period = ?`
        ).run(id, expectedParent, part.dataset, part.market, part.period);
      }
    }
    db.prepare("UPDATE yahoo_generation_jobs SET state = 'committed' WHERE job_id = ?").run(jobId);
  });
  return id;
}

export function pinGeneration(db: any, id: string): { id: string; through: number; release: () => void } {
  const generation = db.prepare("SELECT through FROM yahoo_generations WHERE id = ?").get(id);
  if (!generation) throw new Error(`generation not found: ${id}`);
  const readerId = randomUUID();
  db.prepare("INSERT INTO yahoo_generation_readers(reader_id,generation_id,created_at) VALUES (?,?,?)")
    .run(readerId, id, new Date().toISOString());
  return {
    id,
    through: Number(generation.through),
    release: () => {
      db.prepare("UPDATE yahoo_generation_readers SET released_at = ? WHERE reader_id = ?")
        .run(new Date().toISOString(), readerId);
    },
  };
}
