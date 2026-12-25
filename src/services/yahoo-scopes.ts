import { buildCatalogTasks, withTradingHours, probeTasksForMarket } from "../providers/yahoo-catalog.js";
import {
  type Manifest,
  type YahooTask,
} from "../providers/yahoo-contracts.js";
import { validateManifest } from "./yahoo-full.service.js";

export type ScopeKind = "symbol" | "market" | "universe" | "screen" | "search" | "industry" | "sector" | "probe";

export interface ScopePlan {
  kind: ScopeKind;
  key: string;
  manifest: Manifest;
  tasks: YahooTask[];
}

function probeMarkets(manifest: Manifest): string[] {
  const values = manifest.probeMarkets ?? [];
  return [...new Set(values.map((value) => value.trim().toUpperCase()).filter(Boolean))];
}

export function planScopes(manifest: Manifest, nowMs: number, scheduled = false): ScopePlan[] {
  const normalized = validateManifest(manifest);
  const base: Manifest = { ...normalized };
  const symbols = normalized.symbols ?? [];
  const regions = normalized.regions ?? [];
  const universes = normalized.universe ?? [];
  const queries = normalized.queries ?? [];
  const screens = normalized.screens ?? [];
  const sectors = normalized.sectors ?? [];
  const industries = normalized.industries ?? [];
  const probes = probeMarkets(normalized);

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
    if (!tasks.length) throw new Error(`required Yahoo scope ${key} has no tasks after filtering`);
    seen.add(key);
    plans.push({ kind, key, manifest: scopeManifest, tasks });
  };

  for (const symbol of symbols) {
    const upper = symbol.toUpperCase();
    const scopeManifest = { ...shared, symbols: [symbol] };
    push("symbol", `symbol:${upper}`, scopeManifest, buildScopeTasks(scopeManifest, nowMs));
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
