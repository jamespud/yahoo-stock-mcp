import { copyFileSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { openDatabase } from "./database.js";
import { applySqliteMigrations } from "./migrations.js";

export interface ImportReport {
  files: number;
  captures: number;
  leaves: number;
  sealed: boolean;
}

export async function importV5(source: string, target: string, dryRun = false): Promise<ImportReport> {
  const src = resolve(source);
  const dst = resolve(target);
  if (!statSync(src).isFile()) throw new Error(`source is not a file: ${src}`);
  mkdirSync(dst, { recursive: true });
  if (readdirSync(dst).length) throw new Error(`target directory is not empty: ${dst}`);
  const staging = join(dst, ".staging");
  if (dryRun) return { files: 0, captures: 0, leaves: 0, sealed: false };
  mkdirSync(staging, { recursive: true });
  const stagingDb = join(staging, basename(src));
  const bytes = readFileSync(src).subarray(0, 16);
  if (bytes.toString("hex") !== "53514c69746520666f726d6174203300") throw new Error("source is not a valid SQLite database");
  copyFileSync(src, stagingDb);
  try {
    const conn = openDatabase(stagingDb);
    const applied = applySqliteMigrations(conn);
    conn.close();
    return { files: applied.length, captures: 0, leaves: 0, sealed: true };
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}
