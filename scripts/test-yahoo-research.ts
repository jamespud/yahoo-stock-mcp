// Offline replay of the 2026-12-24 captures. The CSV exports are independent
// oracles, never inputs to the production parser or the fixture generator.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { gunzipSync } from "node:zlib";
import { observationKey, readObservations } from "../src/providers/yahoo-observations.js";
import { parseTemplate } from "../src/providers/yahoo-template-parser.js";

type Window = Record<string, unknown[]>;
interface Replay {
  templates: { sourceUrl: string; text: string }[];
  returned: string[];
  samples: { symbol: string; latest: Window; backfill: Window; shares: unknown }[];
}

const file = new URL("../tests/fixtures/yahoo-research/replay.json.gz", import.meta.url);
assert.ok(existsSync(file), "Missing offline fixture from scripts/generate-yahoo-research.mjs");
const replay: Replay = JSON.parse(gunzipSync(readFileSync(file)).toString("utf8"));
const fields = replay.templates.flatMap(({ sourceUrl, text }) => parseTemplate(sourceUrl, text));
const requested = [...new Set(fields.flatMap(({ id, periods }) => periods.map((period) => `${id}_${period}`)))];

// Pin the CSV projections below without keeping a second copy of the dataset.
function digest(rows: unknown[]) {
  return createHash("sha256").update(rows.map((r) => JSON.stringify(r)).sort().join("\n")).digest("hex");
}

test("13 Yahoo templates retain all field mappings, units and period combinations", () => {
  assert.equal(replay.templates.length, 13);
  assert.equal(new Set(fields.map((r) => r.template)).size, 13);
  assert.equal(new Set(fields.map((r) => r.id)).size, 1370);
  assert.equal(fields.length, 3224);
  // catalog.csv, one row per template_mapping entry and ID.
  assert.equal(
    digest(fields.map(({ template, id, name, unit }) => [template, id, name, unit])),
    "deba99a37a93d63a51ed25a8219d9e72eb1c2dcc339ff387d1a4288b1f939a34",
  );
  assert.equal(requested.length, 3559);
  assert.equal(digest(requested), "f5e4ed0791c308feab99c520f38a0a13237d9de14340d8231e0236811ddc467a");
  const returned = new Set(replay.returned);
  assert.equal(returned.size, 3557);
  assert.deepEqual(requested.filter((key) => !returned.has(key)).sort(), ["EQWNT_3M", "EQWNT_TTM"]);
});

test("financial windows add 3506 observations and agree on all 11269 overlapping values", () => {
  // All 16 responses have the same set of returned keys. Restore the Yahoo
  // result envelopes including metadata-only rows, leaving omitted keys absent.
  function readWindow(symbol: string, data: Window) {
    const results = replay.returned.map((key) => ({
      meta: { symbol: [symbol], type: [key] },
      ...(data[key] && { [key]: data[key] }),
    }));
    return readObservations(symbol, results, requested);
  }
  assert.equal(replay.samples.length, 8);
  const latest = replay.samples.flatMap((s) => readWindow(s.symbol, s.latest));
  const backfill = replay.samples.flatMap((s) => readWindow(s.symbol, s.backfill));
  const combined = new Map(latest.map((row) => [observationKey(row), row]));
  assert.equal(latest.length, 18261);
  assert.equal(combined.size, 18261);
  assert.equal(new Set(backfill.map(observationKey)).size, backfill.length);
  let overlap = 0;
  for (const row of backfill) {
    const key = observationKey(row);
    const prior = combined.get(key);
    if (prior) {
      assert.equal(row.value, prior.value, key);
      overlap++;
    } else {
      combined.set(key, row);
    }
  }
  assert.equal(overlap, 11269);
  assert.equal(combined.size - latest.length, 3506);
  assert.equal(combined.size, 21767);
  const rows = [...combined.values()];
  assert.equal(new Set(rows.map((r) => r.key)).size, 1519);
  // observations.csv, columns symbol through raw (including the Yahoo basis).
  assert.equal(
    digest(rows.map((r) => [r.symbol, r.key, r.date, r.period, r.currency, r.basis + "Value", r.value])),
    "2e6468dae55a8948f4d2f316b3662bddc4c1eb5dc098f102f5e1c1fb296f14f0",
  );
});

test("shares preserve multiple distinct values at one timestamp and deduplicate repeated results", () => {
  const readShares = () => replay.samples.flatMap(({ symbol, shares }) => readObservations(symbol, [shares], ["shares_out"]));
  const rows = readShares();
  assert.equal(rows.length, 7319);
  assert.equal(new Set(rows.map((r) => `${r.symbol}/${r.timestamp}`)).size, 6417);
  assert.equal(new Set([...rows, ...readShares()].map(observationKey)).size, 7319);
  // shares.csv, symbol, timestamp_s and shares_out paired by source_index.
  assert.equal(
    digest(rows.map((r) => [r.symbol, r.timestamp, r.value])),
    "249e7cd41eda9f7719262ed5a51576cf45b515317527c82a7ba5490c6ae61138",
  );
});
