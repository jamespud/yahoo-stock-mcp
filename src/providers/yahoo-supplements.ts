import { isValidIsoDate } from "../validation.js";
import { httpFetch } from "./http.js";
import { makeTask } from "./yahoo-contracts.js";
import { YahooCaptureTransport } from "./yahoo-transport.js";

export const calendars = {
  economic_event:
    "econ_release country_code startdatetime period after_release_actual consensus_estimate prior_release_actual originally_reported_actual",
  ipo_info:
    "ticker companyshortname exchange_short_name filingdate startdatetime amendeddate pricefrom priceto offerprice currencyname shares dealtype",
  splits: "ticker companyshortname startdatetime optionable old_share_worth share_worth",
} as const;

export interface Supplement {
  dataset: keyof typeof calendars | "ratings" | "news" | "pressrelease" | "all";
  symbol?: string;
  from?: string;
  to?: string;
  offset?: number;
  cursor?: string;
}

export function calendarRowsInWindow(rows: Record<string, unknown>[], from: string, to: string) {
  return rows
    .map((row) => ({ ...row, startdatetime: calendarInstant(row.startdatetime) }))
    .filter((row) => row.startdatetime.slice(0, 10) >= from && row.startdatetime.slice(0, 10) < to);
}

async function jsonRequest(url: string, init: RequestInit = {}) {
  const res = await httpFetch(url, { ...init, redirect: "error", signal: AbortSignal.timeout(20000) });
  if (!res.ok) throw Error("Yahoo supplement HTTP " + res.status);
  const text = await res.text();
  return { text, raw: JSON.parse(text) };
}

function nextOffset(offset: number, count: number, total: number) {
  if (!Number.isSafeInteger(total) || total < 0 || (!count && offset < total))
    throw Error("Invalid Yahoo page or total");
  return offset + count < total ? offset + count : null;
}

export function yahooCalendarDocument(data: any) {
  const result = data?.finance?.result?.[0];
  if (data?.finance?.error) return undefined;
  for (const doc of [result?.documents?.[0], result]) {
    if (!Array.isArray(doc?.rows) || !Array.isArray(doc.columns) || !doc.columns.length) continue;
    const columns = doc.columns.map((c: any) => (typeof c === "string" ? { id: c } : c));
    const ids = columns.map((c: any) => c?.id);
    if (ids.some((id: unknown) => typeof id !== "string" || !id.trim()) || new Set(ids).size !== ids.length)
      continue;
    return { ...doc, columns };
  }
  return undefined;
}

// Yahoo may omit the zone or use a compact offset such as +0000.
const calendarTime =
  /^(\d{4}-\d{2}-\d{2})(?:[T ]((?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d+)?)?)(Z|[+-](?:[01]\d|2[0-3]):?[0-5]\d)?)?$/;

function calendarInstant(value: unknown) {
  const match = typeof value === "string" && calendarTime.exec(value);
  if (!match || !isValidIsoDate(match[1])) throw Error("Invalid Yahoo calendar startdatetime");
  const [, date, time = "00:00:00", zone = "Z"] = match;
  return new Date(date + "T" + time + zone).toISOString();
}

export async function yahooSupplement(input: Supplement) {
  const { dataset, symbol, offset = 0 } = input;
  if (Object.hasOwn(calendars, dataset)) {
    const { from, to } = input;
    if (!from || !to || !isValidIsoDate(from) || !isValidIsoDate(to) || from >= to)
      throw Error("Invalid Yahoo calendar window");
    const includeFields = calendars[dataset as keyof typeof calendars].split(" ");
    const body = {
      entityIdType: dataset,
      includeFields,
      offset,
      size: 50,
      sortField: "startdatetime",
      sortType: "DESC",
      query: {
        operator: "and",
        operands: [
          { operator: "gte", operands: ["startdatetime", input.from] },
          { operator: "lt", operands: ["startdatetime", input.to] },
        ],
      },
    };
    const task = makeTask({
      dataset: "calendar",
      scopeKey: "market:US",
      variant: dataset + ":" + offset,
      request: {
        host: "query1.finance.yahoo.com",
        method: "POST",
        path: "/v1/finance/visualization",
        query: { lang: "en-US", region: "US" },
        body,
      },
    });
    const capture = await new YahooCaptureTransport().capture(task);
    if (capture.status !== 200 || capture.error) throw Error("Yahoo calendar HTTP " + capture.status);
    const raw = JSON.parse(capture.bodyText);
    const doc = yahooCalendarDocument(raw);
    if (!doc) throw Error("Invalid Yahoo calendar");
    const keys = doc.columns.map((c: any) => c.id);
    if (!includeFields.every((k) => keys.includes(k))) throw Error("Missing Yahoo calendar columns");
    const observations = [];
    for (const r of doc.rows) {
      if (!Array.isArray(r) || r.length !== keys.length) throw Error("Invalid Yahoo calendar row");
      const row = Object.fromEntries(includeFields.map((k) => [k, r[keys.indexOf(k)]]));
      observations.push(row);
    }
    const rows = calendarRowsInWindow(observations, from, to);
    const total = raw.finance.result[0].total;
    return {
      raw: capture.bodyText,
      rows,
      total,
      droppedOutOfRange: doc.rows.length - rows.length,
      nextOffset: nextOffset(offset, doc.rows.length, total),
    };
  }
  if (!symbol) throw Error("symbol required");
  if (dataset === "ratings") {
    const query = new URLSearchParams({
      symbol,
      offset: String(offset),
      limit: "100",
      order_by: "fin_score",
      desc: "true",
      exclude_noncurrent: "true",
    });
    const { raw, text } = await jsonRequest("https://query1.finance.yahoo.com/v2/ratings/?" + query);
    const rows = raw.items;
    if (!Array.isArray(rows) || rows.some((r) => r?.ticker !== symbol || !r.analyst))
      throw Error("Invalid Yahoo ratings");
    return { raw: text, rows, total: raw.total, nextOffset: nextOffset(offset, rows.length, raw.total) };
  }
  const slug = "list=finance-US-en-US-ticker-" + dataset;
  const query = `query Feed($cc: ClientContext!, $list: LightyearListInput!, $rank: MLRecsInput!, $ctx:[GqlContext], $after:String){
    financeTickerList(list_input:$list,cc:$cc){
      mlRecsStream(mlRecsInput:$rank,first:25,after:$after){
        edges { node { asset(gqlContext:$ctx){
          __typename
          ... on Story { uuid title previewUrl(cc:$cc) isPremiumNews contentAttributes {publishTime} }
          ... on Video { uuid title previewUrl(cc:$cc) }
          ... on Outlink { uuid headline url displayTime }
        } } }
        pageInfo { hasNextPage endCursor }
      }
    }
  }`;
  const variables = {
    after: input.cursor,
    cc: { device: "desktop", lang: "en-US", region: "US", site: "finance" },
    ctx: [{ listAlias: slug }],
    list: {
      slug,
      queryVariables: { tickerSymbol: [symbol] },
      getFullList: true,
      enableQueryTimeLicenseCheck: true,
      enableBlockedContent: false,
      filterClientContext: false,
      disableDedupe: false,
    },
    rank: {
      count: 200,
      instance: "FINANCE",
      rankInput: {
        financeQuoteNewsV2: {
          tickerSymbol: [symbol],
          aboutnessWeight: 0,
          recencyWeight: 1,
          boostDurationHours: 16,
          halfLifeHours: 24,
        },
      },
    },
  };
  const { raw, text } = await jsonRequest("https://nexus-finance-prod.media.yahoo.com/", {
    method: "POST",
    headers: { "content-type": "application/json", "x-yahoo-cg-client-name": "finance" },
    body: JSON.stringify({ query, variables }),
  });
  const stream = raw.data?.financeTickerList?.mlRecsStream;
  if (raw.errors?.length || !Array.isArray(stream?.edges) || typeof stream.pageInfo?.hasNextPage !== "boolean")
    throw Error("Invalid Yahoo news feed");
  const rows = stream.edges.map((edge: any) => edge.node?.asset);
  if (rows.some((item: any) => !item?.uuid)) throw Error("Missing Yahoo news identity");
  const nextCursor = stream.pageInfo.hasNextPage ? stream.pageInfo.endCursor : null;
  if (stream.pageInfo.hasNextPage && (!nextCursor || nextCursor === input.cursor || !rows.length))
    throw Error("Yahoo news cursor stalled");
  return { raw: text, rows, nextCursor };
}
