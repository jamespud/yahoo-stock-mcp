// node scripts/generate-yahoo-research.mjs <2026-12-24 capture directory>
// Offline only. Read the bundles as text and reconstruct field declarations
// from allowlisted tokens. Never evaluate code or copy whole assets.
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gzipSync } from "node:zlib";

const directory = process.argv[2];
assert.ok(directory, "Supply the research capture directory");
const read = (file) => readFileSync(join(directory, file), "utf8");
const json = (file) => JSON.parse(read(file + ".json"));

function template(file) {
  const source = read(file);
  const asset = source.match(/sourceMappingURL=([\w-]+\.[\w-]+\.js)\.map\s*$/)?.[1];
  assert.ok(asset, file);
  const sourceUrl = "https://s.yimg.com/uc/finance/nimbus/_app/immutable/chunks/" + asset;
  if (file === "valuationWidget.js") {
    const entries = [...source.matchAll(/\b([A-Za-z][A-Za-z0-9]*):"(EQ[A-Z0-9]{3})"/g)];
    assert.equal(entries.length, 10);
    const pairs = entries.map(([, name, id]) => `${name}:"${id}"`);
    return { sourceUrl, text: `{${pairs.join(",")}}` };
  }
  // Keep title and level for the row grammar, discard nesting and display logic.
  const pattern = /\{key:"([A-Za-z0-9]+)",title:"([A-Z0-9_]+)",dataId:"(EQ[A-Z0-9]{3})",level:(\d+),unitClass:"(currency|perShare|shares|ratio)"/g;
  const fields = [...source.matchAll(pattern)].map(([, name, title, id, level, unit]) =>
    `{key:"${name}",title:"${title}",dataId:"${id}",level:${level},unitClass:"${unit}"}`
  );
  assert.ok(fields.length > 0 && fields.length === source.match(/dataId:/g)?.length, file);
  return { sourceUrl, text: `[${fields.join(",")}]` };
}

const templates = [];
for (const kind of ["balanceSheet", "cashFlow", "incomeStatement"]) {
  for (const variant of ["B", "I", "N", "V"]) templates.push(template(`lazy-v2-${kind}_${variant}.js`));
}
templates.push(template("valuationWidget.js"));

function point(row) {
  const { dataIdV2, asOfDate, periodType, currencyCode } = row;
  assert.match(dataIdV2, /^EQ[A-Z0-9]{3}$/);
  assert.match(asOfDate, /^\d{4}-\d{2}-\d{2}$/);
  assert.match(periodType, /^(1M|3M|12M|TTM)$/);
  if (currencyCode !== undefined) assert.match(currencyCode, /^[A-Z]{3}$/);
  const result = { dataIdV2, asOfDate, periodType, currencyCode };
  for (const basis of ["reportedValue", "restatedValue"]) {
    if (row[basis] === undefined) continue;
    const { raw } = row[basis];
    assert.ok(Number.isFinite(raw));
    result[basis] = { raw };
  }
  return result;
}

// The extra valuation probe repeats 3M/TTM and adds 1M/12M. Preserve
// overlapping dates across windows for production deduplication.
let returned;
function windowData(baseFile, extraFile) {
  const base = json(baseFile);
  const extra = json(extraFile);
  for (const [key, rows] of Object.entries(extra)) {
    if (Object.hasOwn(base, key)) assert.deepEqual(base[key], rows, key);
    base[key] = rows;
  }
  const keys = Object.keys(base).sort();
  returned ??= keys;
  assert.deepEqual(keys, returned, baseFile);
  const data = {};
  for (const key of keys) {
    assert.match(key, /^EQ[A-Z0-9]{3}_(1M|3M|12M|TTM)$/);
    const rows = base[key];
    assert.ok(Array.isArray(rows));
    if (rows.length) data[key] = rows.map(point);
  }
  return data;
}

const symbols = ["AAPL", "MSFT", "JPM", "0700.HK", "BRK-B", "PLD", "7203.T", "BABA"];
const samples = symbols.map((symbol) => {
  const { meta, timestamp, shares_out } = json(`shares-${symbol}`);
  assert.deepEqual(meta, { symbol: [symbol], type: ["shares_out"] });
  assert.equal(timestamp.length, shares_out.length);
  assert.ok(timestamp.every(Number.isSafeInteger) && shares_out.every(Number.isFinite));
  return {
    symbol,
    latest: windowData(`raw-${symbol}`, `ex-${symbol}-now`),
    backfill: windowData(`union-${symbol}-2026-01-01`, `ex-${symbol}-2026-01-01`),
    shares: { meta, timestamp, shares_out },
  };
});

const destination = new URL("../tests/fixtures/yahoo-research/", import.meta.url);
mkdirSync(destination, { recursive: true });
const encoded = gzipSync(JSON.stringify({ templates, returned, samples }), { level: 9 });
writeFileSync(new URL("replay.json.gz", destination), encoded);
