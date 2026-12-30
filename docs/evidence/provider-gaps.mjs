// Read-only provider audit. Output contains aggregate evidence and public identifiers only.
import { httpFetch } from "../../src/providers/http.ts";
import { investingFetch } from "../../src/providers/investing-transport.ts";
import {
  resolveInvestingSymbol,
  fetchInvestingSnapshot,
  runWithInvestingRequestHandler,
} from "../../src/providers/investing.ts";
import { buildCatalogTasks, CATALOG_FLOOR_COUNTS } from "../../src/providers/yahoo-catalog.ts";
import { makeTask } from "../../src/providers/yahoo-contracts.ts";
import { YahooCaptureTransport } from "../../src/providers/yahoo-transport.ts";

const log = (sample, stats) => console.log(JSON.stringify({ sample, stats }));
log("catalog", { ...CATALOG_FLOOR_COUNTS, startedAt: new Date().toISOString() });
const transport = new YahooCaptureTransport();
const [calendar] = buildCatalogTasks({ symbols: ["AAPL"], datasets: ["calendar"] });
const fields = {
  earnings:
    "ticker companyshortname startdatetime epsestimate epsactual epssurprisepct eventname startdatetimetype intradaymarketcap",
  economic_event:
    "econ_release country_code startdatetime period after_release_actual consensus_estimate prior_release_actual originally_reported_actual",
  ipo_info:
    "ticker companyshortname exchange_short_name filingdate startdatetime amendeddate pricefrom priceto offerprice currencyname shares dealtype",
  splits: "ticker companyshortname startdatetime optionable old_share_worth share_worth",
};
for (const [entityIdType, names] of Object.entries(fields)) {
  const includeFields = names.split(" ");
  const body = { ...calendar.request.body, entityIdType, includeFields };
  if (entityIdType !== "earnings")
    body.query = {
      operator: "and",
      operands: [
        { operator: "gte", operands: ["startdatetime", "2026-11-01"] },
        { operator: "lt", operands: ["startdatetime", "2026-12-30"] },
      ],
    };
  for (const offset of [0, 50]) {
    body.offset = offset;
    const result = await transport.capture(makeTask({ ...calendar, request: { ...calendar.request, body } }));
    const data = JSON.parse(result.bodyText || "{}").finance?.result?.[0];
    const rows = data?.documents?.[0]?.rows ?? [];
    const dateColumn = data?.documents?.[0]?.columns?.findIndex((c) => c.id === "startdatetime");
    const dates = rows.map((r) => String(r[dateColumn]).slice(0, 10)).sort();
    log(entityIdType + "-" + offset, {
      dateRange: [dates.at(0), dates.at(-1)],
      status: result.status,
      total: data?.total,
      rows: rows.length,
      columns: data?.documents?.[0]?.columns?.map((c, i) => [
        c.id ?? c.label,
        rows.filter((r) => r[i] != null).length,
      ]),
    });
  }
}

for (const symbol of ["AAPL", "MSFT", "JPM", "QQQ", "0700.HK", "7203.T", "BRK-B"]) {
  let id;
  try {
    id = await resolveInvestingSymbol(symbol);
  } catch (e) {
    log(symbol, { resolution: e.message.includes("symbol not found") ? "not_found" : "failed" });
    continue;
  }
  const selections = {
    incomeStatement: "total_revenues_standard",
    balanceSheet: "total_assets",
    cashFlow: "cash_from_operations",
  };
  const statements = Object.entries(selections).flatMap(([name, field]) =>
    ["Annual", "Quarterly"].map(
      (period) =>
        name +
        period +
        ": " +
        name +
        "(periodType: " +
        period +
        ", reportsNum: 12) { reports { period_end_date indicators { " +
        field +
        " { value } } } }",
    ),
  );
  const query =
    "{ investingAsset(id: " +
    id.investingId +
    ", idType: INVESTING) { financials { " +
    statements.join(" ") +
    " } dividends { dividends(limit: 40) { data { div_date split_adj_div_amount } } } companies { owners(limit: 50) { holding_date } } } }";
  const { status, text } = await investingFetch("https://gql.api.investing.com/graphql", {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({ query, variables: {} }),
  });
  if (status !== 200) {
    log(symbol, { status });
    continue;
  }
  const { data, errors } = JSON.parse(text);
  const asset = data?.investingAsset;
  const stats = { ticker: id.ticker, exchange: id.exchange, errors: errors?.length ?? 0 };
  for (const [key, value] of Object.entries(asset?.financials ?? {})) {
    const rows = value?.reports ?? [];
    const valid = rows.filter(
      (r) => r.period_end_date && Number.isFinite(Object.values(r.indicators ?? {})[0]?.value),
    );
    stats[key] = [rows.length, valid.length, new Set(valid.map((r) => r.period_end_date)).size];
  }
  const dividends = asset?.dividends?.dividends?.data ?? [];
  log(symbol, {
    ...stats,
    dividends: dividends.length,
    uniqueDivDates: new Set(dividends.map((r) => r.div_date)).size,
    adjusted: dividends.filter((r) => r.split_adj_div_amount != null).length,
    owners: asset?.companies?.owners?.length,
  });
}

const [search] = buildCatalogTasks({ symbols: ["AAPL"], datasets: ["search"] });
const captured = await transport.capture(search);
const news = JSON.parse(captured.bodyText).news ?? [];
const ids = new Set(news.map((item) => item.uuid).filter(Boolean));
log("search", { status: captured.status, requested: search.request.query.newsCount, unique: ids.size });
for (const tab of ["news", "pressrelease", "all"]) {
  const slug = "list=finance-US-en-US-ticker-" + tab;
  const query = `query Feed($cc: ClientContext!, $list: LightyearListInput!, $rank: MLRecsInput!, $ctx:[GqlContext], $after:String){
    financeTickerList(list_input:$list,cc:$cc){
      mlRecsStream(mlRecsInput:$rank,first:25,after:$after){
        edges { node { asset(gqlContext:$ctx){
          __typename
          ... on Story { uuid previewUrl(cc:$cc) isPremiumNews contentAttributes {publishTime} }
          ... on Video { uuid previewUrl(cc:$cc) }
          ... on Outlink { uuid }
        } } }
        pageInfo { hasNextPage endCursor }
      }
    }
  }`;
  const variables = {
    cc: { device: "desktop", lang: "en-US", region: "US", site: "finance" },
    ctx: [{ listAlias: slug }],
    list: {
      slug,
      queryVariables: { tickerSymbol: ["AAPL"] },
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
          tickerSymbol: ["AAPL"],
          aboutnessWeight: 0,
          recencyWeight: 1,
          boostDurationHours: 16,
          halfLifeHours: 24,
        },
      },
    },
  };
  const found = new Set();
  for (let page = 1; page <= 2; page++) {
    const r = await httpFetch("https://nexus-finance-prod.media.yahoo.com/", {
      method: "POST",
      headers: { "content-type": "application/json", "x-yahoo-cg-client-name": "finance" },
      body: JSON.stringify({ query, variables }),
      signal: AbortSignal.timeout(20000),
    });
    const json = await r.json().catch(() => null);
    const feed = json?.data?.financeTickerList?.mlRecsStream;
    const rows = feed?.edges?.map((e) => e.node?.asset) ?? [];
    for (const a of rows) if (a?.uuid) found.add(a.uuid);
    log(tab + page, {
      status: r.status,
      errors: json?.errors?.length ?? 0,
      rows: rows.length,
      uniqueCumulative: found.size,
      notInSearch: [...found].filter((id) => !ids.has(id)).length,
      more: feed?.pageInfo?.hasNextPage,
    });
    if (!feed?.pageInfo?.hasNextPage || !feed.pageInfo.endCursor) break;
    variables.after = feed.pageInfo.endCursor;
  }
}
for (const symbol of ["AAPL", "JPM", "QQQ", "0700.HK", "VFIAX"]) {
  const r = await httpFetch(
    "https://query1.finance.yahoo.com/v2/ratings/?symbol=" +
      symbol +
      "&limit=100&offset=0&order_by=fin_score&desc=true&exclude_noncurrent=true",
    { signal: AbortSignal.timeout(20000) },
  );
  const j = await r.json().catch(() => ({}));
  const items = j.items ?? [];
  log(symbol + "-ratings", {
    status: r.status,
    total: j.total,
    rows: items.length,
    matched: items.filter((x) => x.ticker === symbol).length,
    counts: Object.fromEntries(
      [
        "analyst",
        "dir",
        "pt",
        "fin_score",
        "datapoints",
        "rating_current",
        "pt_current",
        "adjusted_pt_current",
        "announcement_date",
      ].map((k) => [k, items.filter((x) => x[k] != null).length]),
    ),
  });
  for (const task of buildCatalogTasks({ symbols: [symbol], datasets: ["summary"] })) {
    const res = await transport.capture(task);
    const modules = JSON.parse(res.bodyText || "{}").quoteSummary?.result?.[0] ?? {};
    const arrays = {};
    for (const [module, obj] of Object.entries(modules))
      for (const [k, v] of Object.entries(obj ?? {})) {
        if (Array.isArray(v) && v.length) arrays[module + "." + k] = v.length;
      }
    log(symbol + "-summary", { status: res.status, returned: Object.keys(modules), arrays });
  }
}
const history = await httpFetch(
  "https://api.investing.com/api/financialdata/historical/6408?start-date=2026-11-01&end-date=2026-11-30&time-frame=Daily&add-missing-rows=false",
  { headers: { "domain-id": "www", accept: "application/json" }, signal: AbortSignal.timeout(20000) },
);
log("Investing-AAPL-REST", {
  status: history.status,
  rows: (await history.json().catch(() => null))?.data?.length,
});

// Replay the exact production selection with expanded periods and counts, comparing dated cells with the original response.
for (const symbol of ["AAPL", "MSFT", "JPM", "BRK-B", "QQQ"]) {
  try {
    const snapshot = await runWithInvestingRequestHandler(
      async (method, url, headers, body) => {
        const req = JSON.parse(body);
        let original;
        if (req.query.includes("idType: INVESTING")) {
          // Reconstruct the v0.6.0 depth even when running on the expanded provider.
          const baselineQuery = req.query
            .replace(/^ +(balanceSheetQ|cashFlowQ):.*$/gm, "")
            .replace(/(incomeStatement\(periodType: \w+, reportsNum: )\d+/g, (_, prefix) => prefix + "8")
            .replace(
              /((?:balanceSheet|cashFlow)\(periodType: \w+, reportsNum: )\d+/g,
              (_, prefix) => prefix + "6",
            );
          const control = await investingFetch(url, {
            method,
            headers,
            body: JSON.stringify({ ...req, query: baselineQuery }),
          });
          const json = JSON.parse(control.text);
          if (control.status !== 200 || json.errors?.length || !json.data?.investingAsset?.financials)
            throw Error("control");
          original = json.data.investingAsset.financials;
          req.query = baselineQuery
            .replace(/reportsNum: \d+/g, "reportsNum: 20")
            .replace(
              /^ +(balanceSheet|cashFlow)\(periodType: Annual,.*$/gm,
              (line, name) => line + "\n" + name + "Q: " + line.trim().replace("Annual", "Quarterly"),
            );
        }
        const result = await investingFetch(url, { method, headers, body: JSON.stringify(req) });
        if (req.query.includes("idType: INVESTING") && result.status === 200) {
          const json = JSON.parse(result.text);
          const asset = json.data?.investingAsset;
          if (!asset) log(symbol + "-error", { errors: json.errors?.length });
          const stats = { errors: json.errors?.length ?? 0 };
          for (const name of [
            "incomeStatement",
            "incomeStatementQ",
            "balanceSheet",
            "balanceSheetQ",
            "cashFlow",
            "cashFlowQ",
          ]) {
            const baseline = new Set();
            for (const rep of original[name]?.reports ?? [])
              for (const [key, v] of Object.entries(rep.indicators ?? {})) {
                if (rep.period_end_date && Number.isFinite(v?.value))
                  baseline.add(rep.period_end_date + "|" + key);
              }
            const reports = asset?.financials?.[name]?.reports ?? [];
            const dates = new Set(),
              metrics = new Set(),
              cells = new Set(),
              extra = new Set();
            for (const rep of reports)
              for (const [key, v] of Object.entries(rep.indicators ?? {})) {
                if (!rep.period_end_date || !Number.isFinite(v?.value)) continue;
                dates.add(rep.period_end_date);
                metrics.add(key);
                const cell = rep.period_end_date + "|" + key;
                cells.add(cell);
                if (!baseline.has(cell)) extra.add(cell);
              }
            stats[name] = {
              dates: dates.size,
              fields: metrics.size,
              cells: cells.size,
              baseline: baseline.size,
              extra: extra.size,
              lost: [...baseline].filter((k) => !cells.has(k)).length,
            };
          }
          log(symbol + "-expanded", stats);
        }
        return result;
      },
      () => fetchInvestingSnapshot(symbol),
    );
    log(symbol + "-unused", {
      price: snapshot.latestPrice != null,
      high52: snapshot.high52Week != null,
      low52: snapshot.low52Week != null,
      executives: snapshot.profile.executives.length,
      epsHistory: snapshot.epsForecastHistory.length,
      institutionalShares: snapshot.institutionalHoldings.shares != null,
      institutionalValue: snapshot.institutionalHoldings.value != null,
      earnings: snapshot.earnings.length,
      earningsKeys: new Set(snapshot.earnings.map((r) => r.reportYear + "-" + r.reportMonth)).size,
    });
  } catch {
    log(symbol + "-expanded-failure", true);
  }
}
// Compare the same six production columns without changing the ticker predicate.
for (const symbol of ["AAPL", "MSFT", "JPM", "0700.HK"]) {
  for (const entityIdType of ["earnings", "sp_earnings"]) {
    const body = {
      ...calendar.request.body,
      entityIdType,
      query: { operator: "eq", operands: ["ticker", symbol] },
    };
    const res = await transport.capture(makeTask({ ...calendar, request: { ...calendar.request, body } }));
    const result = JSON.parse(res.bodyText || "{}").finance?.result?.[0];
    const doc = result?.documents?.[0],
      rows = doc?.rows ?? [];
    const col = (key) => doc?.columns.findIndex((c) => c.id === key);
    const dates = rows
      .filter((r) => r[col("ticker")] === symbol && r[col("epsactual")] != null)
      .map((r) => String(r[col("startdatetime")]).slice(0, 10))
      .sort();
    log(symbol + "-" + entityIdType, {
      status: res.status,
      total: result?.total,
      rows: rows.length,
      actual: dates.length,
      latestActual: dates.at(-1),
      actual2026: dates.filter((d) => d.startsWith("2026")).length,
    });
  }
}
for (const symbol of ["AAPL", "MSFT", "JPM"]) {
  const id = await resolveInvestingSymbol(symbol);
  const query =
    "{ investingAsset(id: " +
    id.investingId +
    ", idType: INVESTING) { earnings2 { current: annualForecast(yearsBack: 1, yearsForward: 2) { periods { report_year eps_actual eps_forecast } } expanded: annualForecast(yearsBack: 10, yearsForward: 5) { periods { report_year eps_actual eps_forecast } } } } }";
  const res = await investingFetch("https://gql.api.investing.com/graphql", {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({ query, variables: {} }),
  });
  const json = JSON.parse(res.text);
  const stats = { status: res.status, errors: json.errors?.length ?? 0 };
  for (const [k, v] of Object.entries(json.data?.investingAsset?.earnings2 ?? {})) {
    const rows = v?.periods ?? [];
    stats[k] = {
      years: new Set(rows.map((r) => r.report_year)).size,
      actual: rows.filter((r) => r.eps_actual != null).length,
      forecast: rows.filter((r) => r.eps_forecast != null).length,
    };
  }
  log(symbol + "-forecast", stats);
}
