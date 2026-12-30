import { venue } from "./venue.js";
import { httpFetch } from "./http.js";
import { isValidIsoDate } from "../validation.js";

const months = "Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec".split(" ");

function sessionDate(input: string) {
  const match = /^([A-Z][a-z]{2}) (\d{1,2}), (\d{4})$/.exec(input);
  if (!match) throw Error("Invalid Investing session date");
  const month = months.indexOf(match[1]) + 1;
  const date = [match[3], String(month).padStart(2, "0"), match[2].padStart(2, "0")].join("-");
  if (!isValidIsoDate(date)) throw Error("Invalid Investing session date");
  return date;
}

function decimal(input: string) {
  if (!/^(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d+)?$/.test(input)) throw Error("Invalid Investing number");
  const n = Number(input.replaceAll(",", ""));
  if (!Number.isFinite(n)) throw Error("Invalid Investing number");
  return n;
}

function parseVolume(input: string) {
  if (input === "-" || input === "—") return { volume: null, volumeRounded: false };
  const unit = input.slice(-1);
  const scale = unit === "K" ? 1e3 : unit === "M" ? 1e6 : unit === "B" ? 1e9 : 1;
  const n = decimal(scale === 1 ? input : input.slice(0, -1)) * scale;
  const volume = scale === 1 ? n : Math.round(n);
  if (!Number.isSafeInteger(volume)) throw Error("Invalid Investing volume");
  return { volume, volumeRounded: scale !== 1 };
}

function cells(line: string) {
  return line
    .replace(/^\||\|$/g, "")
    .split(/\||\t/)
    .map((x) => x.trim());
}

// Accept the English page's visible table, never execute or fetch caller-provided content.
export function parseInvestingDaily(text: string, ticker: string) {
  const lines = text
    .split(/\r?\n/)
    .map((x) => x.trim())
    .filter(Boolean);
  const alias = /\(([^()]+)\)$/.exec(lines.shift() ?? "")?.[1];
  // Investing labels US class B shares BRKb on the website but BRK.B in GraphQL.
  const webTicker = ticker.replace(/[.-]([A-Z])$/, (_, c) => c.toLowerCase());
  if (alias !== ticker && alias !== webTicker) throw Error("Investing page ticker mismatch");
  if (lines.shift() !== "Daily") throw Error("Expected Daily frequency");
  const range = /^(\d{2})\/(\d{2})\/(\d{4}) - (\d{2})\/(\d{2})\/(\d{4})$/.exec(lines.shift() ?? "");
  if (!range) throw Error("Expected Investing page date range");
  const start = range[3] + "-" + range[1] + "-" + range[2],
    end = range[6] + "-" + range[4] + "-" + range[5];
  if (!isValidIsoDate(start) || !isValidIsoDate(end) || start > end) throw Error("Invalid Investing page range");
  const header = cells(lines.shift() ?? "").join("|");
  const adjusted = header === "Date|Close|Adj. Close|Open|High|Low|Vol.|Change %";
  if (!adjusted && header !== "Date|Price|Open|High|Low|Vol.|Change %")
    throw Error("Unexpected Investing daily columns");
  if (/^[-: |\t]+$/.test(lines[0] ?? "")) lines.shift();
  const bars = [];
  let skippedEvents = 0;
  for (const line of lines) {
    const values = cells(line);
    const date = sessionDate(values[0]);
    if (date < start || date > end) throw Error("Investing date outside displayed range");
    if (/^[\d.]+ Dividend$/.test(values[1]) && values.slice(2).every((x) => !x)) {
      skippedEvents++;
      continue;
    }
    if (values.length !== (adjusted ? 8 : 7)) throw Error("Incomplete Investing daily row");
    if (bars.length && date >= bars[bars.length - 1].date) throw Error("Expected unique descending sessions");
    const close = decimal(values[1]);
    const adjClose = adjusted && values[2] !== "-" ? decimal(values[2]) : null;
    const [open, high, low] = values.slice(-5, -2).map(decimal);
    if (low <= 0 || low > Math.min(open, close) || high < Math.max(open, close) || adjClose === 0)
      throw Error("Invalid Investing OHLC range");
    bars.push({ date, open, high, low, close, adjClose, ...parseVolume(values[values.length - 2]) });
  }
  if (!bars.length) throw Error("Empty Investing daily table");
  return { start, end, skippedEvents, bars };
}

// The website uses inclusive calendar bounds. The sync contract uses [from,to).
export function investingWindow(from?: string, to?: string) {
  if (!from || !to || from >= to || !isValidIsoDate(from) || !isValidIsoDate(to))
    throw Error("Investing daily requires page or from < to (exclusive)");
  const end = new Date(Date.parse(to) - 86_400_000).toISOString().slice(0, 10);
  return { start: from, end };
}

function rawNumber(value: unknown) {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && /^\d+(?:\.\d+)?$/.test(value)) return decimal(value);
  throw Error("Invalid Investing raw number");
}

export async function fetchInvestingDaily(investingId: number, window: ReturnType<typeof investingWindow>) {
  const url = "https://api.investing.com/api/financialdata/historical/" + investingId;
  const params = new URLSearchParams({
    "start-date": window.start,
    "end-date": window.end,
    "time-frame": "Daily",
    "add-missing-rows": "false",
  });
  const requestUrl = url + "?" + params;
  const response = await httpFetch(requestUrl, {
    headers: { "domain-id": "www", accept: "application/json" },
    signal: AbortSignal.timeout(20000),
    redirect: "error",
  });
  if (response.status !== 200) {
    await response.body?.cancel();
    throw Error("Investing historical HTTP " + response.status + " for investingId " + investingId);
  }
  const raw = await response.text();
  const body = JSON.parse(raw);
  if (!Array.isArray(body?.data) || !body.data.length)
    throw Error("Empty or invalid Investing historical response");
  const dates = new Set<string>();
  const bars = body.data.map((r: Record<string, unknown>) => {
    const timestamp = r?.rowDateTimestamp;
    if (typeof timestamp !== "string" || !/^\d{4}-\d{2}-\d{2}T00:00:00(?:\.0+)?Z$/.test(timestamp))
      throw Error("Invalid Investing historical timestamp");
    const date = timestamp.slice(0, 10);
    if (!isValidIsoDate(date) || date < window.start || date > window.end || dates.has(date))
      throw Error("Duplicate or out-of-range Investing historical session");
    dates.add(date);
    const open = rawNumber(r.last_openRaw),
      high = rawNumber(r.last_maxRaw),
      low = rawNumber(r.last_minRaw),
      close = rawNumber(r.last_closeRaw);
    const volume = r.volumeRaw == null || r.volumeRaw === "" ? null : rawNumber(r.volumeRaw);
    if (
      low <= 0 ||
      low > Math.min(open, close) ||
      high < Math.max(open, close) ||
      (volume !== null && (!Number.isSafeInteger(volume) || volume < 0))
    )
      throw Error("Invalid Investing historical OHLCV");
    return { date, open, high, low, close, adjClose: null, volume, volumeRounded: false };
  }) as ReturnType<typeof parseInvestingDaily>["bars"];
  bars.sort((a, b) => b.date.localeCompare(a.date));
  return { url, requestUrl, raw, daily: { ...window, bars, skippedEvents: 0 } };
}

// A live quote may precede the US closing auction. Neither an intraday mismatch
// nor a conflicting close should replace a previously accepted daily batch.
export function checkDailyQuote(
  bars: ReturnType<typeof parseInvestingDaily>["bars"],
  quote: { latestPriceAt: string; latestPrice: number; identity: { exchange?: string | null } },
) {
  const exchange = quote.identity.exchange?.trim();
  if (!exchange) return "unconfirmed";
  const us = ["NASDAQ", "NYSE", "NYSEARCA", "AMEX"].includes(venue(exchange));
  const at = new Date(quote.latestPriceAt);
  const session = us
    ? new Intl.DateTimeFormat("sv-SE", {
        timeZone: "America/New_York",
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
        hourCycle: "h23",
      }).format(at)
    : quote.latestPriceAt;
  const date = session.slice(0, 10);
  // An older matching close cannot validate later sessions in the same batch.
  if (bars.some((row) => row.date > date)) return "unconfirmed";
  const bar = bars.find((row) => row.date === date);
  if (!bar) return "no_common_date";
  const time = session.slice(11, 19);
  if (us && (time < "15:59:59" || time > "16:00:00")) return "unconfirmed";
  return Math.abs(bar.close - quote.latestPrice) <= 0.005 ? "match" : "different";
}
