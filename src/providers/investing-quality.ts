import { isValidIsoDate } from "../validation.js";
import type { FinancialField } from "./types.js";

function invalid(field: FinancialField): boolean {
  return (
    field.source !== "investing" ||
    !["INCOME", "BALANCE", "CASHFLOW"].includes(field.statementType) ||
    !["ANNUAL", "QUARTERLY", "LTM"].includes(field.periodType) ||
    !isValidIsoDate(field.periodEnd) ||
    typeof field.providerKey !== "string" ||
    !field.providerKey.trim() ||
    typeof field.fieldName !== "string" ||
    !field.fieldName.trim() ||
    !Number.isFinite(field.value)
  );
}

/** Assess a single asset's snapshot without changing its observation history. */
export function assessInvestingFinancials(fields: FinancialField[]): { field: FinancialField; flags: string[] }[] {
  const groups = new Map<string, FinancialField[]>();
  // Storage uses the display name, so two distinct keys could overwrite each other.
  const names = new Map<string, string>();
  const collisions = new Set<string>();
  for (const field of fields) {
    const period = [field.statementType, field.periodType, field.periodEnd];
    const key = JSON.stringify([...period, field.providerKey ?? field.fieldName]);
    const group = groups.get(key);
    if (group) group.push(field);
    else groups.set(key, [field]);

    const name = JSON.stringify([...period, field.fieldName]);
    const previous = names.get(name);
    if (previous && previous !== key) {
      collisions.add(previous);
      collisions.add(key);
    }
    names.set(name, key);
  }

  return Array.from(groups, ([key, group]) => {
    const first = group[0];
    const flags: string[] = [];
    const mixedCurrency = group.some((f) => f.currency !== first.currency);
    const mixedValues = new Set(group.map((f) => f.value)).size > 1;
    if (
      collisions.has(key) ||
      mixedCurrency ||
      mixedValues ||
      group.some(
        (f) => f.fieldName !== first.fieldName || (f.valueBasis ?? "unknown") !== (first.valueBasis ?? "unknown"),
      )
    )
      flags.push("conflict");
    if (group.some((f) => !/^[A-Z]{3}$/.test(f.currency) || f.currency === "XXX")) flags.push("unknownCurrency");
    if (group.some(invalid)) flags.push("invalid");

    // Never expose an arbitrary winner. Unknown currency alone still permits inspection.
    const field = { ...first };
    if (flags.includes("conflict") || flags.includes("invalid")) field.value = null;
    if (mixedCurrency || flags.includes("unknownCurrency")) field.currency = "UNKNOWN";
    return { field, flags };
  });
}

export function trustedInvestingFinancials(fields: FinancialField[]): FinancialField[] {
  return assessInvestingFinancials(fields)
    .filter((row) => !row.flags.length)
    .map((row) => row.field);
}
