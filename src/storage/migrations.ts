/**
 * Versioned SQLite migrations: discovery, checksum verification, and idempotent application.
 *
 * Mirrors the contract of the legacy MySQL runner in src/db.ts (immutable released files,
 * checksum drift is an error, re-running is a no-op) but uses SQLite's transactional DDL,
 * so a failed migration is fully rolled back instead of leaving a half-applied schema.
 */
import { createHash } from "node:crypto";
import { constants, copyFileSync, existsSync, readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { SqliteConnection } from "./database.js";
import { openDatabase, openReadOnlyDatabase, withTransaction } from "./database.js";
import { migrateYahooFinancialEvidence } from "../services/yahoo-quality.js";

/** Package root when compiled to dist/storage/migrations.js (``../..``) or run from src/storage. */
const PACKAGE_ROOT = resolve(fileURLToPath(new URL("../..", import.meta.url)));
export const SQLITE_MIGRATIONS_DIR = resolve(PACKAGE_ROOT, "db", "sqlite", "migrations");

const MIGRATION_FILE_RE = /^\d{4}_[A-Za-z0-9][A-Za-z0-9_-]*\.sql$/;

export interface SqliteMigration {
  version: string;
  name: string;
  sql: string;
  checksum: string;
}

export function loadSqliteMigrations(dir: string = SQLITE_MIGRATIONS_DIR): SqliteMigration[] {
  let files: string[];
  try {
    files = readdirSync(dir)
      .filter((name) => MIGRATION_FILE_RE.test(name))
      .sort();
  } catch (err: any) {
    throw new Error(`SQLite migration directory is missing or unreadable: ${dir} (${err?.message ?? String(err)})`);
  }

  const sequences = new Set<string>();
  return files.map((filename) => {
    const sequence = filename.slice(0, 4);
    const version = filename.slice(0, -4);
    if (sequences.has(sequence)) throw new Error(`duplicate SQLite migration sequence: ${sequence}`);
    sequences.add(sequence);
    const sql = readFileSync(resolve(dir, filename), "utf8");
    return {
      version,
      name: version.replace(/^\d{4}_/, ""),
      sql,
      checksum: createHash("sha256").update(sql).digest("hex"),
    };
  });
}

export function ensureMigrationTable(conn: SqliteConnection): void {
  conn.db.exec(
    `CREATE TABLE IF NOT EXISTS schema_migrations (
       version    TEXT PRIMARY KEY,
       name       TEXT NOT NULL,
       checksum   TEXT NOT NULL,
       applied_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
     )`
  );
}

export function appliedMigrations(conn: SqliteConnection): Map<string, { name: string; checksum: string }> {
  const rows = conn.db.prepare("SELECT version, name, checksum FROM schema_migrations ORDER BY version").all();
  return new Map(
    rows.map((row: any) => [String(row.version), { name: String(row.name), checksum: String(row.checksum) }])
  );
}

export class SchemaUpgradeRequired extends Error {}

function legacyUpgradeError(reason: string) {
  return new SchemaUpgradeRequired(
    reason + ". Stop writers and use the offline importer on a consistent snapshot.\n" +
    "Example preview: yahoo-stock-mcp db:import-yahoo --source old.db --target ./v6-import --dry-run\n" +
    "Repeat without --dry-run, then set YAHOO_STOCK_MCP_SQLITE_PATH to the imported file before restarting."
  );
}

/** Check existing installations before starting MCP or planning a sync. Never migrate implicitly. */
export function checkRuntimeSchema(path: string | undefined): void {
  if (!path || !existsSync(path)) return;
  const db = openReadOnlyDatabase(path);
  try {
    if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='schema_migrations'").get()) return;
    const version = db.prepare("SELECT max(version) AS version FROM schema_migrations").get()?.version;
    if (typeof version !== "string") return;
    if (version < "0008") throw legacyUpgradeError(`SQLite schema ${version} predates v6`);
    const pending = readdirSync(SQLITE_MIGRATIONS_DIR).some(
      file => MIGRATION_FILE_RE.test(file) && file.slice(0, -4) > version
    );
    if (pending) {
      throw new SchemaUpgradeRequired(`SQLite schema ${version} has pending migrations. Run yahoo-stock-mcp db:migrate before restarting.`);
    }
  } finally {
    db.close();
  }
}

/**
 * Apply every pending migration in order, then return the versions that were newly applied.
 *
 * Already-applied versions are skipped, but their stored checksum must still match the file
 * on disk: editing a released migration is an error, not a silent no-op.
 */
export function applySqliteMigrations(
  conn: SqliteConnection,
  migrations: SqliteMigration[] = loadSqliteMigrations()
): string[] {
  const history = conn.db.prepare("SELECT 1 FROM main.sqlite_schema WHERE type='table' AND name='schema_migrations'").get();
  const applied = history ? appliedMigrations(conn) : new Map();
  const crossing = migrations.find(m => m.version >= "0008" && !applied.has(m.version));
  if (crossing && !applied.has("0014_retire_yahoo_leaves")) {
    // Hold the writer lock from the emptiness check through leaf retirement.
    // Even a pre-0007 database must be refused before running earlier DDL.
    return withTransaction(conn, () => {
      const tables = conn.db.prepare(`SELECT name FROM main.sqlite_schema WHERE type='table'
        AND name <> 'schema_migrations' AND name NOT GLOB 'sqlite_*'`).all();
      for (const { name } of tables) {
        const table = String(name).replaceAll('"', '""');
        if (conn.db.prepare(`SELECT 1 FROM main."${table}" LIMIT 1`).get()) {
          throw legacyUpgradeError(`migration ${crossing.version} cannot upgrade a v5 database in place`);
        }
      }
      return runMigrations(conn, migrations, true);
    });
  }
  return runMigrations(conn, migrations);
}

// Bind the import-only path to a newly created copy. No option on the normal
// migration API can authorize dropping the original archive's leaves.
export function openV5ImportCopy(source: string, destination: string) {
  copyFileSync(source, destination, constants.COPYFILE_EXCL);
  if (existsSync(source + "-wal")) copyFileSync(source + "-wal", destination + "-wal", constants.COPYFILE_EXCL);
  const conn = openDatabase(destination);
  return { ...conn, migrate: (migrations: SqliteMigration[]) => runMigrations(conn, migrations) };
}

function runMigrations(conn: SqliteConnection, migrations: SqliteMigration[], inTransaction = false): string[] {
  ensureMigrationTable(conn);
  const applied = appliedMigrations(conn);
  const completed: string[] = [];

  for (const migration of migrations) {
    const previous = applied.get(migration.version);
    if (previous) {
      if (previous.checksum !== migration.checksum) {
        throw new Error(
          `migration ${migration.version} checksum changed after it was applied; ` +
            `restore the released file instead of editing it`
        );
      }
      continue;
    }

    try {
      const apply = () => {
        conn.db.exec(migration.sql);
        if (migration.version === "0032_yahoo_projection_evidence") migrateYahooFinancialEvidence(conn.db);
        conn.db
          .prepare("INSERT INTO schema_migrations (version, name, checksum) VALUES (?, ?, ?)")
          .run(migration.version, migration.name, migration.checksum);
      };
      if (inTransaction) apply();
      else withTransaction(conn, apply);
      completed.push(migration.version);
    } catch (err: any) {
      throw new Error(`migration ${migration.version} failed: ${err?.message ?? String(err)}`);
    }
  }

  return completed;
}

/**
 * Bootstrap an empty database: apply the baseline and every later migration.
 * Safe to run repeatedly; an already-initialised database reports zero new versions.
 */
export function initSqliteSchema(conn: SqliteConnection, dir?: string): string[] {
  return applySqliteMigrations(conn, loadSqliteMigrations(dir));
}
