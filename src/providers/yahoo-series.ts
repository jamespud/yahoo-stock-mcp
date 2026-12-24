import seed from "./yahoo-template-seed.json" with { type: "json" };
import { YAHOO_SERIES_SPECS } from "./yahoo-financial-catalog.js";
import type { Manifest } from "./yahoo-contracts.js";
import type { TemplateField } from "./yahoo-template-parser.js";

export type SeriesField = {
  key: string;
  period: string;
  unit: string;
  names: Record<string, string | string[]>;
  ambiguous: boolean;
};
export type FieldCatalog = Map<string, SeriesField>;

// Retain every conflicting claim so another ID cannot silently take a discarded name.
export function addName(names: SeriesField["names"], layout: string, name: string) {
  const prior = Object.hasOwn(names, layout) ? names[layout] : undefined;
  if (prior === name || (Array.isArray(prior) && prior.includes(name))) return false;
  names[layout] = prior ? [prior, name].flat() : name;
  return true;
}

export function registerField(catalog: FieldCatalog, field: TemplateField, strategy?: Manifest["strategy"]) {
  if (
    !/^EQ[A-Z0-9]{3,12}$/.test(field.id) ||
    !/^[a-zA-Z]\w{0,199}$/.test(field.name) ||
    !/^[a-zA-Z]\w{0,64}$/.test(field.template)
  )
    return;
  // Extend the probe schedule without changing the source evidence saved for future runs.
  const periods =
    strategy === "exhaustive" && field.template !== "valuation"
      ? field.periods.concat(field.template.startsWith("balanceSheet") ? ["6M"] : ["6M", "9M"])
      : field.periods;
  for (const period of periods) {
    if (!/^(?:1M|3M|6M|9M|12M|TTM)$/.test(period)) continue;
    const key = field.id + "_" + period;
    const f: SeriesField = catalog.get(key) ?? {
      key,
      period,
      names: {},
      unit: field.unit,
      ambiguous: false,
    };
    if (
      (f.unit && field.unit && f.unit !== field.unit) ||
      Object.values(f.names).some((name) => name !== field.name)
    )
      f.ambiguous = true;
    f.unit ||= field.unit;
    addName(f.names, field.template, field.name);
    catalog.set(key, f);
  }
}

// Extracted metadata only. New observations remain separate from this offline fallback.
export function seedCatalog(strategy: Manifest["strategy"] = "full"): FieldCatalog {
  const fields: FieldCatalog = new Map();
  for (const [id, unit, periods, names] of seed as [string, string, string[], Record<string, string>][]) {
    for (const [template, name] of Object.entries(names)) {
      registerField(fields, { id, unit, template, name, periods }, strategy);
    }
  }
  for (const spec of YAHOO_SERIES_SPECS) {
    if (!fields.has(spec.key))
      fields.set(spec.key, {
        key: spec.key,
        unit: "",
        period: spec.period,
        names: { [spec.statement]: spec.field },
        ambiguous: false,
      });
  }
  fields.set("shares_out", {
    key: "shares_out",
    period: "point",
    names: { shares: "SharesOutstanding" },
    unit: "shares",
    ambiguous: false,
  });
  return fields;
}

export function mappingOf(f: SeriesField) {
  if (f.ambiguous) return null;
  const name = Object.values(f.names)[0];
  if (!name || Array.isArray(name)) return null;
  // Never promote an unknown replacement ID or the supplemental line to canonical revenue.
  if (name === "TotalRevenue" && !/^(?:EQT07_|(?:annual|quarterly|trailing)TotalRevenue$)/.test(f.key))
    return null;
  return name;
}
