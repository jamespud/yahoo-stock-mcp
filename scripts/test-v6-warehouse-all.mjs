import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
function run(command, args) {
  const result = spawnSync(command, args, { cwd: root, stdio: "inherit", env: process.env });
  if (result.status !== 0) process.exit(result.status ?? 1);
}

process.env.REQUIRE_WAREHOUSE_TESTS = "1";
run(process.execPath, [
  "--import", "tsx", "--test",
  "scripts/test-v6-generations.ts",
  "scripts/test-v6-warehouse.ts",
]);

const local = resolve(root, "quant/.venv/bin/python");
const candidates = [process.env.QUANT_PYTHON, local, "python3", "python"].filter(Boolean);
let python = candidates.find((candidate) => {
  const result = spawnSync(candidate, ["-c", "import pytest, pyarrow, duckdb"], { cwd: root, stdio: "ignore", env: process.env });
  return result.status === 0;
});
if (!python) {
  console.error("warehouse tests require Python with pytest, pyarrow and duckdb (set QUANT_PYTHON)");
  process.exit(1);
}
run(python, [
  "-m", "pytest", "-q",
  "quant/tests/warehouse",
  "quant/tests/test_warehouse_queries.py",
  "quant/tests/alpha/test_yahoo_warehouse_adapter.py",
]);
