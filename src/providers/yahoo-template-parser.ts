export interface TemplateField {
  template: string;
  id: string;
  name: string;
  unit: string;
  periods: string[];
}

const ROOT = "https://s.yimg.com/uc/finance/nimbus/_app/immutable/";

// Match the original spelling. URL resolution would also accept dot segments,
// backslashes, credentials and other aliases outside the captured import grammar.
function asset(url: string) {
  if (!url.startsWith(ROOT)) return;
  const path = url.slice(ROOT.length);
  const file = /^(entry|nodes|chunks)\/([\w-]+)\.[\w-]{1,64}\.js$/.exec(path);
  if (!file) return;
  const [, dir, stem] = file;
  if (dir === "entry") return stem === "app" ? ({ kind: "entry" } as const) : undefined;
  if (/^\d{1,6}$/.test(stem)) return { kind: dir === "nodes" ? "node" : "index", stem } as const;
  if (dir !== "chunks") return;
  if (stem === "ValuationMeasuresToolbar") return { kind: "valuation" } as const;
  const match = /^lazy-v2-((balanceSheet|cashFlow|incomeStatement)_[BINV])$/.exec(stem);
  if (match) return { kind: "statement", template: match[1], statement: match[2] } as const;
}

export function parseTemplate(sourceUrl: string, text: string): TemplateField[] {
  const source = asset(sourceUrl);
  const fields: TemplateField[] = [];
  if (source?.kind === "valuation") {
    const pair = /[{,]\s*([A-Z][A-Za-z0-9]{0,127})\s*:\s*"(EQ[A-Z0-9]{3})"\s*(?=[,}])/g;
    for (const [, name, id] of text.matchAll(pair)) {
      // The feature-gated diluted metric isn't in the nine standard valuation probes.
      const periods = name === "DilutedMarketCap" ? ["3M", "TTM"] : ["3M", "TTM", "1M", "12M"];
      fields.push({ template: "valuation", id, name, unit: "", periods });
    }
  } else if (source?.kind === "statement") {
    // Match a single row prefix, never crossing into a heading's children.
    const row = /\{\s*key:\s*"([A-Z][A-Za-z0-9]{0,127})",\s*title:"[A-Z0-9_]{1,160}",\s*dataId:"(EQ[A-Z0-9]{3})",\s*level:\d+,\s*unitClass:"(currency|perShare|ratio|shares)"\s*(?=[,}])/g;
    for (const [, name, id, unit] of text.matchAll(row)) {
      const periods = source.statement === "balanceSheet" ? ["12M", "3M"] : ["12M", "3M", "TTM"];
      fields.push({ template: source.template, id, name, unit, periods });
    }
  }
  return fields;
}

// SvelteKit records [page, [layouts...]]. The financial layout owns the
// statement switch. The key-statistics page itself imports the valuation map.
function routeNodes(text: string): Set<string> {
  const ids = new Set<string>();
  const routes = /"\/\(app\)\/quote\/\[symbol\]\/(key-statistics|\(financials\)\/(?:financials|cash-flow|balance-sheet))":\[(\d+),\[([\d,]+)\]\]/g;
  for (const [, route, page, layouts] of text.matchAll(routes)) {
    ids.add(route === "key-statistics" ? page : layouts.split(",").at(-1)!);
  }
  return ids;
}

// SvelteKit stores both fetched responses and the app bootstrap in script
// elements. Consume each body as a whole so payloads cannot add attributes.
function* scripts(html: string) {
  const tags = /<!--[\s\S]*?-->|<script(?=[\s>])((?:[^"'><]|"[^"]*"|'[^']*')*)>([\s\S]*?)(?:<\/script\s*>|$)/gi;
  for (const [, attrs, body] of html.matchAll(tags)) {
    if (attrs !== undefined) yield { attrs, body };
  }
}

// Skip quoted text, comments and assigned regex literals in these bundles.
// In particular, Vite's dependency table isn't a crawl list.
const importTokens = new RegExp([
  /=\s*\/(?![*/])(?:\\.|\[(?:\\.|[^\]\\\r\n])*\]|[^/\\\[\r\n])+\//.source,
  /\/\/[^\n\r]*|\/\*[\s\S]*?\*\//.source,
  /"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|`(?:[^`\\]|\\.)*`/.source,
  /\bimport\b/.source,
].join("|"), "g");

function* imports(text: string) {
  const dynamic = /\s*\(\s*"([^"\s]{1,256})"\s*\)/y;
  const named = /\s*\{[\w$\s,]+\}\s*from\s*"\.\.\/(chunks\/[\w.-]+)"/y;
  for (const match of text.matchAll(importTokens)) {
    if (match[0] !== "import") continue;
    dynamic.lastIndex = named.lastIndex = match.index + match[0].length;
    const specifier = dynamic.exec(text)?.[1];
    const path = named.exec(text)?.[1];
    if (specifier || path) yield { specifier, path };
  }
}

const SEED = /^https:\/\/finance\.yahoo\.com\/quote\/[^/?#]+\/(?:financials|cash-flow|balance-sheet|key-statistics)\/?(?:\?[^#]*)?$/;

/** One hop only. Fetch and deduplicate returned URLs in the caller. */
export function templateLinks(sourceUrl: string, text: string): string[] {
  const links = new Set<string>();
  if (SEED.test(sourceUrl)) {
    for (const { body } of scripts(text)) {
      if (!body.includes(ROOT)) continue;
      for (const { specifier } of imports(body)) {
        if (specifier && asset(specifier)?.kind === "entry") links.add(specifier);
      }
    }
    return [...links];
  }

  const source = asset(sourceUrl);
  if (source?.kind !== "node" && source?.kind !== "entry" && source?.kind !== "index") return [];
  const ids = source.kind === "entry" ? routeNodes(text) : undefined;
  for (const { specifier, path } of imports(text)) {
    if (source.kind === "node" && path) {
      const target = asset(ROOT + path);
      if (target?.kind === "valuation" || (target?.kind === "index" && target.stem === source.stem)) {
        links.add(ROOT + path);
      }
    } else if (ids && specifier?.startsWith("../nodes/")) {
      const url = ROOT + specifier.slice(3);
      const target = asset(url);
      if (target?.kind === "node" && ids.has(target.stem)) links.add(url);
    } else if (source.kind === "index" && specifier?.startsWith("./")) {
      const url = ROOT + "chunks/" + specifier.slice(2);
      if (asset(url)?.kind === "statement") links.add(url);
    }
  }
  return [...links];
}

const SERIES = /^https:\/\/query[12]\.finance\.yahoo\.com\/ws\/fundamentals-timeseries\/v1\/finance\/timeseries\/(?:[A-Za-z0-9._^=-]|%5E|%3D)+\?/i;
const TYPE = /^(?:shares_out|EQ[A-Z0-9]{3}_(?:1M|3M|6M|9M|12M|TTM)|(?:annual|quarterly|trailing)[A-Z][A-Za-z0-9]{0,127})$/;

export function embeddedTypes(html: string): string[] {
  const types = new Set<string>();
  for (const { attrs } of scripts(html)) {
    for (const [, name, , value] of attrs.matchAll(/\s([\w:-]+)\s*=\s*(["'])(.*?)\2/gs)) {
      if (name.toLowerCase() !== "data-url" || !SERIES.test(value)) continue;
      const url = new URL(value.replace(/&(?:amp|#38|#x26);/gi, "&"));
      for (const list of url.searchParams.getAll("type")) {
        for (const type of list.split(",")) {
          if (TYPE.test(type)) types.add(type);
        }
      }
    }
  }
  return [...types];
}
