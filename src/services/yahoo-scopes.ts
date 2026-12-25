import { buildCatalogTasks, datasetMatches, withTradingHours, probeTasksForMarket } from "../providers/yahoo-catalog.js";
import {
  type Manifest,
  type YahooTask,
} from "../providers/yahoo-contracts.js";
import { validateManifest, stockTasks, type StockPlan } from "./yahoo-full.service.js";

export type ScopeKind = "symbol" | "market" | "universe" | "screen" | "search" | "industry" | "sector" | "probe";

export interface ScopePlan {
  kind: ScopeKind;
  key: string;
  manifest: Manifest;
  tasks: YahooTask[];
}

export function normalizeScopeManifest(input: Manifest): Manifest {
  const manifest = validateManifest(input);
  if (manifest.symbols) manifest.symbols = [...new Set(manifest.symbols.map(s => s.toUpperCase()))];
  if (manifest.datasets) manifest.datasets = [...new Set(manifest.datasets.map(s => s.toLowerCase()))];
  return manifest;
}

function checkRequirements(manifest: Manifest, plans: ScopePlan[], nowMs: number) {
  const requested = new Set(manifest.datasets);
  if (manifest.streamSeconds) requested.add("stream");
  if (!requested.size) return;
  if (requested.has("stream") && !manifest.streamSeconds)
    throw new Error("dataset stream requires a bounded streamSeconds subscription window");

  // Selectors apply across the request. A market may supply the screen while
  // a symbol supplies the quote. An unconditional directory POST proves neither
  // that member work is possible nor that it survived the depth/window filters.
  const available = new Set(plans.flatMap(plan => plan.tasks.map(task => task.dataset)));
  const universe = plans.find(plan => plan.kind === "universe");
  if (universe) {
    const member = { ...universe.manifest, universe: undefined, symbols: ["SAMPLE"] };
    for (const task of buildCatalogTasks(member, nowMs)) available.add(task.dataset);
  }
  // Probe-only requests always run the fixed controls. Never count a control
  // as fulfilling a business dataset in a mixed request.
  if (plans.every(plan => plan.kind === "probe")) {
    for (const dataset of ["market", "screener", "quote", "summary", "chart", "series"]) available.add(dataset);
  }
  const missing = [...requested].filter(selector => ![...available].some(dataset => datasetMatches(selector, dataset)));
  if (missing.length)
    throw new Error("unknown or unavailable Yahoo datasets for the selected scopes and filters: " + missing.join(", "));
}

export function planScopes(manifest: Manifest, nowMs: number, scheduled = false,
  stockFor?: (symbol: string) => StockPlan | undefined
): ScopePlan[] {
  const normalized = normalizeScopeManifest(manifest);
  const base: Manifest = { ...normalized };
  const symbols = normalized.symbols ?? [];
  const regions = normalized.regions ?? [];
  const universes = normalized.universe ?? [];
  const queries = normalized.queries ?? [];
  const screens = normalized.screens ?? [];
  const sectors = normalized.sectors ?? [];
  const industries = normalized.industries ?? [];
  const probes = normalized.probeMarkets ?? [];

  const shared: Manifest = {
    ...base,
    symbols: undefined,
    regions: undefined,
    universe: undefined,
    queries: undefined,
    screens: undefined,
    sectors: undefined,
    industries: undefined,
    probeMarkets: undefined,
  };

  const plans: ScopePlan[] = [];
  const seen = new Set<string>();
  const push = (kind: ScopeKind, key: string, scopeManifest: Manifest, tasks: YahooTask[]) => {
    if (seen.has(key)) return;
    if (scheduled) tasks = withTradingHours(tasks, scopeManifest, nowMs);
    if (!tasks.length) throw new Error(`required Yahoo scope ${key} has no tasks after dataset and depth filtering`);
    seen.add(key);
    plans.push({ kind, key, manifest: scopeManifest, tasks });
  };

  for (const symbol of symbols) {
    const stock = stockFor?.(symbol);
    const scopeManifest: Manifest = { ...shared, symbols: [symbol] };
    if (stock?.compact) {
      scopeManifest.strategy = stock.full ? "full" : "incremental";
      scopeManifest.fullHistory = false;
      scopeManifest.includeDiscovery = false;
      scopeManifest.outputs = ["standard"];
      scopeManifest.datasets = ["quote", "summary", "chart", "statements", "options"];
      if (stock.compact.newsCount) scopeManifest.datasets.push("search");
    }
    const tasks = buildScopeTasks(scopeManifest, nowMs);
    push("symbol", `symbol:${symbol}`, scopeManifest, stock ? stockTasks(tasks, stock, nowMs) : tasks);
  }
  for (const region of regions) {
    const scopeManifest = { ...shared, regions: [region.toUpperCase()] };
    push("market", `market:${region.toUpperCase()}`, scopeManifest, buildScopeTasks(scopeManifest, nowMs));
  }
  for (const region of universes) {
    const scopeManifest = { ...shared, universe: [region.toUpperCase()] };
    push("universe", `universe:${region.toUpperCase()}`, scopeManifest, buildScopeTasks(scopeManifest, nowMs));
  }
  for (const screen of screens) {
    const scopeManifest = { ...shared, screens: [screen] };
    push("screen", `screen:${screen}`, scopeManifest, buildScopeTasks(scopeManifest, nowMs));
  }
  for (const query of queries) {
    const scopeManifest = { ...shared, queries: [query] };
    push("search", `query:${query}`, scopeManifest, buildScopeTasks(scopeManifest, nowMs));
  }
  for (const sector of sectors) {
    const scopeManifest = { ...shared, sectors: [sector.toLowerCase()] };
    push("sector", `sector:${sector.toLowerCase()}`, scopeManifest, buildScopeTasks(scopeManifest, nowMs));
  }
  for (const industry of industries) {
    const scopeManifest = { ...shared, industries: [industry.toLowerCase()] };
    push("industry", `industry:${industry.toLowerCase()}`, scopeManifest, buildScopeTasks(scopeManifest, nowMs));
  }
  for (const market of probes) {
    const scopeManifest = { ...shared, probeMarkets: [market] };
    push("probe", `probe:${market}`, scopeManifest, probeTasksForMarket(market, scopeManifest.lang ?? "en-US", nowMs));
  }

  checkRequirements(normalized, plans, nowMs);
  return plans;
}

function buildScopeTasks(manifest: Manifest, nowMs: number): YahooTask[] {
  // The scope manifest intentionally omits any other explicit scope. Yahoo's
  // quote and screener region values stay as request filters only.
  const scope = buildCatalogTasks({ ...manifest, includeDiscovery: manifest.includeDiscovery }, nowMs);
  const seen = new Set<string>();
  return scope.filter((task) => {
    if (seen.has(task.taskKey)) return false;
    seen.add(task.taskKey);
    return true;
  });
}
