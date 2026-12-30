import { assessInvestingFinancials } from "../src/providers/investing-quality.js";
import type { FinancialField } from "../src/providers/types.js";
import { calendarRowsInWindow, yahooCalendarDocument } from "../src/providers/yahoo-supplements.js";

const DAY_MS = 86_400_000;

export function recentYahooActual(data: unknown, symbol: string, now = Date.now()): string {
  const doc = yahooCalendarDocument(data);
  if (!doc) throw Error("Invalid Yahoo earnings calendar");
  const ids: string[] = doc.columns.map((column: { id: string }) => column.id);
  const ticker = ids.indexOf("ticker");
  const actual = ids.indexOf("epsactual");
  const start = ids.indexOf("startdatetime");
  if ([ticker, actual, start].includes(-1)) throw Error("Missing Yahoo earnings calendar columns");

  const observations = [];
  for (const row of doc.rows) {
    if (!Array.isArray(row) || row.length !== ids.length) throw Error("Invalid Yahoo earnings calendar row");
    if (row[ticker] === symbol && row[actual] != null) observations.push({ startdatetime: row[start] });
  }

  // Normalize Yahoo timestamps in UTC. Keep future actuals visible to the clock-skew check.
  const from = new Date(now - 150 * DAY_MS).toISOString().slice(0, 10);
  const rows = calendarRowsInWindow(observations, from, "9999-12-31");
  const latest = Math.max(...rows.map((row) => Date.parse(row.startdatetime)));
  const age = (now - latest) / DAY_MS;
  if (!(age >= -1 && age <= 150)) throw Error(`no recent ${symbol} earnings actual within 150 days`);
  return new Date(latest).toISOString().slice(0, 10);
}

export function assertInvestingHistory(fields: FinancialField[], symbol: string): void {
  // Coverage can include observations with unknown currency, unlike trusted sync writes.
  const usable = assessInvestingFinancials(fields).filter(({ flags }) =>
    flags.every((flag) => flag === "unknownCurrency"),
  );
  for (const statement of ["INCOME", "BALANCE", "CASHFLOW"]) {
    for (const period of ["ANNUAL", "QUARTERLY"]) {
      const dates = new Set<string>();
      for (const { field } of usable) {
        if (field.statementType === statement && field.periodType === period) dates.add(field.periodEnd);
      }
      if (dates.size < 12) throw Error(`short ${symbol} ${period} ${statement} history: ${dates.size}/12 valid periods`);
    }
  }
}
