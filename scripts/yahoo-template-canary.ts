import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { fileURLToPath } from "node:url";
import { makeTask } from "../src/providers/yahoo-contracts.js";
import { YahooCaptureTransport } from "../src/providers/yahoo-transport.js";
import { parseTemplate, templateLinks, type TemplateField } from "../src/providers/yahoo-template-parser.js";
import { seedCatalog } from "../src/providers/yahoo-series.js";
import { seriesTasks } from "../src/providers/yahoo-catalog.js";
import { readSeriesPage } from "../src/services/yahoo-backfill.js";
import { observationKey } from "../src/providers/yahoo-observations.js";

// Frozen observations indicate which metrics actually had data for each
// instrument. A template key alone does not establish availability.
type Baseline = { symbol: string; latest: Record<string, { asOfDate: string }[]> };
const corpus: { samples: Baseline[] } = JSON.parse(
  gunzipSync(readFileSync(new URL("../tests/fixtures/yahoo-research/replay.json.gz", import.meta.url))).toString(),
);
const core = ["EQT07_12M", "EQT07_3M", "EQ2CG_12M", "EQHEI_12M", "EQIBT_1M", "shares_out"];
export function probePlan(day: Date) {
  const history = day.getUTCDate() === 1;
  const symbols =
    day.getUTCDay() === 0 || history
      ? ["AAPL", "JPM", "BRK-B", "MSFT", "PLD", "0700.HK", "7203.T", "BABA"]
      : ["AAPL"];
  const keys = history ? [...seedCatalog().keys()].filter((k) => k.startsWith("EQ") || k === "shares_out") : core;
  return { symbols, history, keys, day };
}

// Diagnostic only. A scheduled job must not update a user's archive or publish source bodies.
export async function checkTemplates(plan: ReturnType<typeof probePlan>, transport: YahooCaptureTransport) {
  const queue = new Set(
    ["financials", "balance-sheet", "cash-flow", "key-statistics"].map(
      (name) => "https://finance.yahoo.com/quote/AAPL/" + name + "/",
    ),
  );
  const fields: TemplateField[] = [];
  const errors: string[] = [];
  for (const source of queue) {
    const url = new URL(source);
    const page = url.host === "finance.yahoo.com";
    const task = makeTask({
      scopeKey: "templates:shared",
      variant: url.pathname,
      dataset: page ? "discovery-page" : "discovery-asset",
      request: {
        method: "GET",
        host: url.host,
        path: url.pathname,
        purpose: page ? "discovery-page" : "discovery-asset",
        persistBody: false,
      },
    });
    const res = await transport.capture(task);
    if (res.status !== 200) {
      errors.push("layout HTTP " + res.status);
      continue;
    }
    for (const link of templateLinks(source, res.bodyText)) {
      if (queue.size >= 64) {
        errors.push("layout traversal limit");
        break;
      }
      queue.add(link);
    }
    fields.push(...parseTemplate(source, res.bodyText));
  }
  const layouts = new Set(fields.map((f) => f.template));
  const baseline = seedCatalog();
  const claims = new Set<string>();
  const live = new Set<string>(),
    changed = new Set<string>();
  for (const f of fields)
    for (const p of f.periods) {
      const k = f.id + "_" + p;
      live.add(k);
      claims.add(f.template + "/" + k);
      const known = baseline.get(k);
      if (known && (known.names[f.template] !== f.name || known.unit !== f.unit)) changed.add(k);
    }
  const added = [...live].filter((k) => !baseline.has(k));
  const missing = [...baseline.keys()].filter((k) => k.startsWith("EQ") && !live.has(k));
  const lostClaims = [...baseline.values()]
    .filter((f) => f.key.startsWith("EQ"))
    .flatMap((f) =>
      Object.keys(f.names)
        .map((layout) => layout + "/" + f.key)
        .filter((claim) => !claims.has(claim)),
    );
  if (lostClaims.length)
    errors.push("missing layout mappings: " + lostClaims.length + " including " + lostClaims[0]);
  if (layouts.size < 13) errors.push("missing financial layouts");
  if (changed.size || missing.length) errors.push("layout semantics or coverage changed");
  const symbols: Record<string, { valued: number; observations: number; backfill: number }> = {};
  for (const symbol of plan.symbols) {
    const sample = corpus.samples.find((s) => s.symbol === symbol);
    if (!sample) throw new Error("Missing coverage baseline for " + symbol);
    const oldest = new Map<string, string>();
    const values = new Set<string>(),
      seen = new Set<string>();
    // Rotate through a full symbol once per month. Keep the cross-market controls bounded.
    const target = plan.symbols[plan.day.getUTCMonth() % plan.symbols.length];
    const keys = [...new Set([...(symbol === target ? plan.keys : core), ...added.slice(0, 110)])];
    let backfill = 0;
    const ends = [plan.day.getTime()];
    if (plan.history && symbol === target) ends.push(Date.UTC(plan.day.getUTCFullYear() - 1, 6, 1));
    for (const end of ends)
      for (const task of seriesTasks(symbol, keys, end)) {
        const capture = await transport.capture(task);
        const result = readSeriesPage(task, capture);
        if (result.hasError) errors.push(symbol + " invalid timeseries HTTP " + capture.status);
        for (const r of result.observations) {
          const id = observationKey(r);
          if (end === ends[0]) {
            if (!oldest.has(r.key) || r.date < oldest.get(r.key)!) oldest.set(r.key, r.date);
            if (!r.key.startsWith("EQT07_") || (r.basis === "restated" && r.currency)) values.add(r.key);
          } else if (
            !seen.has(id) &&
            r.basis !== "shares" &&
            r.period !== "TTM" &&
            r.date < (oldest.get(r.key) ?? "")
          ) {
            backfill++;
          }
          seen.add(id);
        }
      }
    const monthly = plan.history && symbol === target;
    const controls = core.filter((key) => key === "shares_out" || sample.latest[key]);
    if (monthly) {
      for (const [key, rows] of Object.entries(sample.latest))
        if (rows.some((v) => Date.parse(v.asOfDate) < ends[0])) controls.push(key);
      if (!backfill) errors.push(symbol + " no older financial observations");
    }
    const lost = [...new Set(controls)].filter((key) => !values.has(key));
    if (lost.length)
      errors.push(symbol + " missing valued series: " + lost.length + " including " + lost.slice(0, 5).join(","));
    symbols[symbol] = { valued: values.size, observations: seen.size, backfill };
  }
  return {
    layouts: layouts.size,
    keys: live.size,
    added,
    missing: missing.length,
    missingMappings: lostClaims.length,
    changed: [...changed],
    symbols,
    errors,
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const transport = new YahooCaptureTransport();
  transport.signal = AbortSignal.timeout(8 * 60 * 1000);
  const report = await checkTemplates(probePlan(new Date()), transport);
  console.log(JSON.stringify(report, null, 2));
  if (report.errors.length) process.exitCode = 1;
}
