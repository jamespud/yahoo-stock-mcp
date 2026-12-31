#!/usr/bin/env node
// Verifies the published tarball's actual file manifest, not just that `npm pack` exited 0.
//
// `files` in package.json is a whitelist, and a typo there silently ships an incomplete package.
// This checks the concrete things a consumer needs: the CLI entrypoint, the schema/migrations,
// the SQLite schema/migrations, the docs, and every skill - and that dev-only trees and any
// MySQL runtime stay out.
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function walk(dir) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .flatMap((name) => {
      const full = join(dir, name);
      return statSync(full).isDirectory() ? walk(full) : [relative(root, full)];
    })
    .map((p) => p.split("\\").join("/"));
}

const packed = spawnSync(
  "npm",
  ["pack", "--dry-run", "--json", "--ignore-scripts", "--cache", join(tmpdir(), "npm-pack-cache")],
  { cwd: root, encoding: "utf8" }
);
if (packed.status !== 0) {
  console.error(packed.stderr || packed.stdout);
  throw new Error(`npm pack --dry-run failed with status ${packed.status}`);
}

let manifest;
try {
  manifest = JSON.parse(packed.stdout);
} catch (e) {
  console.error(packed.stdout.slice(0, 2000));
  throw new Error(`could not parse npm pack --json output: ${e.message}`);
}
const entry = Array.isArray(manifest) ? manifest[0] : manifest;
const shipped = new Set((entry?.files ?? []).map((f) => f.path));
if (shipped.size === 0) throw new Error("npm pack reported no files");

const publicDocs = [
  "docs/PUBLIC_DATA.zh-CN.md",
  "docs/USAGE.md",
  "docs/USAGE.zh-CN.md",
  "docs/REFERENCE.md",
  "docs/REFERENCE.zh-CN.md",
  "docs/QUANT_ALPHA_RESEARCH.md",
  "docs/QUANT_ALPHA_STATUS.md",
];

const required = new Set([
  "package.json",
  "dist/cli.js",
  "dist/mcp/server.js",
  "dist/providers/yahoo-catalog.js",
  "dist/providers/yahoo-contracts.js",
  "dist/providers/yahoo-financial-catalog.js",
  "dist/providers/yahoo-series.js",
  "dist/providers/yahoo-observations.js",
  "dist/providers/yahoo-template-parser.js",
  "dist/providers/yahoo-template-seed.json",
  "dist/services/yahoo-backfill.js",
  "dist/services/provider-data.js",
  "dist/providers/yahoo-supplements.js",
  "dist/storage/provider-snapshots.js",
  "dist/storage/yahoo-registry.js",
  "db/sqlite/migrations/0006_yahoo_registry.sql",
  "db/sqlite/migrations/0007_yahoo_series_plan.sql",
  "db/sqlite/migrations/0017_yahoo_warehouse.sql",
  "db/sqlite/migrations/0031_yahoo_projection_order.sql",
  "db/sqlite/migrations/0032_yahoo_projection_evidence.sql",
  "db/sqlite/migrations/0033_yahoo_shared_fields.sql",
  "db/sqlite/migrations/0034_yahoo_intraday_evidence.sql",
  "db/sqlite/migrations/0035_provider_snapshots.sql",
  "db/sqlite/migrations/0036_provider_quality.sql",
  "db/sqlite/migrations/0037_investing_provenance.sql",
  "dist/storage/provider-identity.js",
  "dist/providers/investing-daily.js",
  "dist/providers/investing-quality.js",
  "dist/providers/venue.js",
  "dist/services/yahoo-command.js",
  "dist/services/yahoo-recheck.js",
  "dist/services/minute-risk.js",
  "dist/quant/warehouse.js",
  "dist/providers/yahoo-stream.js",
  "dist/providers/yahoo-transport.js",
  "dist/services/yahoo-full.service.js",
  "dist/services/yahoo-pages.js",
  "dist/services/yahoo-sync-mode.js",
  "dist/services/yahoo-validation.js",
  "dist/storage/yahoo-full.js",
  "db/sqlite/migrations/0004_yahoo_full.sql",
  "db/sqlite/migrations/0005_yahoo_mode.sql",
  "dist/quant/bridge.js",
  "dist/services/public-data.js",
  "dist/quant/tools.js",
  "quant/pyproject.toml",
  "quant/uv.lock",
  "quant/README.md",
  ...walk(resolve(root, "quant/src")).filter((p) => p.endsWith(".py")),
  "db/sqlite/migrations/0001_initial.sql",
  "README.md",
  "README.zh-CN.md",
  "LICENSE",
  ".env.example",
  ...publicDocs,
  ...walk(resolve(root, "skills")),
  ...walk(resolve(root, "db/sqlite/migrations")),
]);

const missing = [...required].filter((p) => !shipped.has(p)).sort();
if (missing.length) {
  throw new Error(
    `tarball is missing ${missing.length} required file(s):\n  ${missing.join("\n  ")}`
  );
}

const forbidden = [...shipped]
  .filter(
    (p) =>
      /^(src|scripts|deploy|node_modules)\//.test(p) ||
      p.includes("/__pycache__/") ||
      p.startsWith("docs/superpowers/") ||
      p === "docs/SQLITE_MIGRATION_SPEC.md" ||
      p === "docs/QUANT_ALPHA_ACCEPTANCE.md" ||
      p === "docs/quant-alpha-research-acceptance.json" ||
      p.endsWith(".pyc") ||
      /^quant\/(tests|\.venv|\.pytest_cache|\.hypothesis)\//.test(p) ||
      p === ".env" ||
      p.startsWith(".git/") ||
      // no MySQL runtime or legacy schema may ship again
      /mysql/i.test(p) ||
      p.endsWith("db/schema.sql")
  )
  .sort();
if (forbidden.length) {
  throw new Error(`tarball contains dev-only files:\n  ${forbidden.join("\n  ")}`);
}

console.log(
  `pack manifest OK: ${shipped.size} files shipped, including ${required.size} required paths ` +
    `(${walk(resolve(root, "skills")).length} skill files)`
);
