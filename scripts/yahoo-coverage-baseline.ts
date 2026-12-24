import { readFileSync } from "node:fs";
import berkshire from "../tests/fixtures/yahoo-research/brk-b-core.json" with { type: "json" };

// Frozen per-symbol positive evidence. Newly added keys cannot offset missing ones.
// The 2026-12-23 table contains identifiers and integer counts, without quoted cells.
const [header, ...rows] = readFileSync(
  new URL("../docs/evidence/2026-12-23-yahoo-core-coverage.csv", import.meta.url),
  "utf8",
)
  .trim()
  .split(/\r?\n/)
  .map((line) => line.split(","));
const known = new Map<string, string[]>([["BRK-B", berkshire]]);
for (const symbol of ["AAPL", "MSFT", "JPM", "0700.HK"]) {
  const column = header.indexOf(symbol);
  if (column < 0 || rows.length !== 994) throw new Error("Invalid Yahoo financial baseline");
  const keys = rows.filter((row) => Number(row[column]) > 0).map((row) => row[0]);
  // These three standard revenue keys were added to the matrix on 2026-12-24.
  known.set(symbol, [...keys, "EQT07_12M", "EQT07_3M", "EQT07_TTM"]);
}

export function missingCoreValues(symbol: string, actual: Set<string>) {
  return (known.get(symbol.toUpperCase()) ?? []).filter((key) => !actual.has(key));
}
