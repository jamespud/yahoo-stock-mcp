# Reference

[Back to README](../README.md) | [Usage](./USAGE.md) | [中文参考](./REFERENCE.zh-CN.md)

This document contains the detailed project reference that is intentionally kept out of the README.

## Tests

```bash
# Requires no database service: a local SQLite file, initialised with `yahoo-stock-mcp db:init`
# test:db creates and drops its own throwaway database, so it needs CREATE DATABASE - set
# YAHOO_STOCK_MCP_TEST_ADMIN_DATABASE_URL when the configured user may not create databases
npm run test:cli        # CLI behaviour: version / help / unknown-command handling (no DB required)
npm run test:skills     # skills/ structure and tool-name references checked against the live tools/list (no DB required)
npm run test:providers  # provider-priority and provider extraction tests (no DB required)
npm run test:indicators # technical-indicator fixtures and edge cases (no DB required)
npm run test:db         # query + migration layer in a throwaway database: queries, LIMIT binding, legacy-schema replay
npm run test:db-bootstrap # optional missing-database bootstrap integration (needs YAHOO_STOCK_MCP_TEST_ADMIN_DATABASE_URL)
npm run test:mcp        # protocol layer: initialize/tools/list/tools/call end-to-end + stdin close exit
npm run test:yahoo-full # lossless capture, catalog, discovery, pagination, budget/resume and storage
npm run verify:yahoo-full -- --replay  # offline verifier
npm run verify:yahoo-full -- --db /path/to/archive.db --runId "$RUN_ID"
npm run verify:yahoo-matrix -- --output matrix.json
npm test                # every group
```

`verify:yahoo-full -- --db` uses a private copy to rebuild leaves from redacted bodies and compare the SQLite archive with paginated stdio MCP payloads, leaves and coverage. For catalog v5 it checks the saved field plan, rebuilds series and history requests from captures, and compares all four `get_yahoo_series` views. It also checks business fields and task counts. Exit codes are 0 for complete, 1 for blocked and 2 for limited. Verification rejects a changing source. Set `RUN_ID` to the target run or omit `--runId` for the latest run.

`verify:yahoo-matrix` calls live providers. It compares the last seven complete UTC days by default and accepts `--from YYYY-MM-DD --to YYYY-MM-DD`. Empty or mismatched timestamp sets, OHLCV differences, missing core metadata and regressions in known valued financial fields fail verification.

Tests use a dedicated `ZZTEST` symbol and clean up automatically. `test:db` goes further and runs
`scripts/test-db.ts` inside a throwaway database created and dropped by
`scripts/test-db-isolated.ts`, so the migration replay never rewrites the configured database.

## Skills

Agent-facing workflows built on these tools ship in [`skills/`](../skills/README.md):
`stock-research`, `technical-analysis`, `earnings-event-research`, `stock-data-setup`,
`sector-rotation`, `options-analysis`, and `dividend-research`, sharing one
[`data-policy`](../skills/references/data-policy.md). Each skill's `SKILL.md` lists the tools it
uses, and `npm run test:skills` verifies those names against the running server.

## MCP tools

| Tool | Description |
|---|---|
| `sync_provider` | Archive an Investing quote, snapshot or experimental daily bars, or one page of Yahoo supplemental data |
| `get_provider_data` | Read archived data offline. Use `view: "history"` to find snapshot IDs and pin `snapshotId` when paging |
| `get_yahoo_details` | Read archived summary arrays or earnings calendars by `runId`, Yahoo `symbol` and `view` |
| `compare_providers` | Compare Investing and Yahoo statement values by symbol, metric and period. Pin versions with `snapshotId` and `yahooRunId` |
| `sync_stock` | Full/incremental sync of one stock into SQLite |
| `sync_yahoo` | Persistent exhaustive Yahoo capture with explicit scopes, outputs, budgets and resume IDs |
| `probe_yahoo` | Read-only market diagnostics without business snapshots or budget changes |
| `get_yahoo_coverage` | Per-run/dataset task, capture, reconstructed-leaf, byte and issue coverage |
| `get_yahoo_history` | Cursor-paginated lossless JSON Pointer leaf query |
| `get_yahoo_payload` | Redacted raw capture chunks or one exact JSON Pointer value |
| `get_yahoo_series` | Page through fields, templates, symbol capabilities and observations with value basis by runId |
| `get_yahoo_analytics` | Check, build (optional `jobId` resume), or query the optional versioned DuckDB/Parquet warehouse; `latest`/`requireLatest` reports `not_ready` without rows when lagging |
| `get_yahoo_catalog` | Built-in exhaustive catalog and fixed coverage floor |
| `search_symbol` | Search stored instruments by symbol/name |
| `get_quote` | Latest quote + key metrics |
| `get_bars` | Historical candles (1d/1wk/1mo) |
| `get_profile` | Company profile |
| `get_financials` | The three financial statements |
| `get_ratios` | Valuation / financial ratios |
| `get_dividends` | Dividend history & summary |
| `get_analyst_forecast` | Analyst consensus & price target |
| `get_earnings` | Earnings history & estimates |
| `get_holders` | Institutional holders |
| `get_news` | News |
| `get_options` | Option chain snapshot (queried after being synced to DB) |
| `get_option_quote` | Live option quotes straight from Yahoo (on demand, no local DB needed): underlying quote + optional expiry/strike/direction filters |
| `get_company_events` | Forward-looking event calendar: next earnings / call / ex-dividend / dividend dates (Yahoo `calendarEvents` + Investing `next_release_date`) |
| `get_insider_transactions` | Insider trading: executive/director buys & sells, shares, amounts (Yahoo `insiderTransactions`) |
| `get_analyst_actions` | Analyst upgrades/downgrades & target-price changes (Yahoo `upgradeDowngradeHistory`) |
| `get_earnings_trend` | Quarterly earnings estimate trend: EPS/revenue estimates, growth, 7/30/60/90-day revisions (Yahoo `earningsTrend`) |
| `get_recommendation_trend` | Analyst rating trend (monthly strong buy/buy/hold/sell/strong sell) |
| `get_fund_holders` | Mutual fund ownership (Yahoo `fundOwnership`) |
| `get_short_interest` | Short-interest snapshot: shares short, short ratio, % of float (Yahoo `defaultKeyStatistics`) |
| `get_holder_breakdown` | Ownership breakdown: insider/institutional %, institutional float, institutional count (Yahoo `majorHoldersBreakdown`) |
| `get_intraday_bars` | Minute-level bars (1m/5m/15m/30m/60m, queried after being synced to DB) |
| `get_indicators` | Compute 42 technical indicators (SMA/EMA/RSI/MACD/KDJ/BBANDS/ATR/ADX/OBV/...) from stored bars: date-aligned series + latest value per channel |
| `list_indicators` | Self-describing catalog of every supported indicator: group, parameters, defaults/ranges, output channels, warm-up length |
| `list_sectors` | Sector catalog: the 11 GICS sectors + SPY benchmark, mapped to SPDR sector ETFs |
| `get_sector_performance` | Sector rotation view: each sector's latest price + 1d/5d/20d change ranking vs SPY benchmark |
| `get_sector_members` | Sector constituents (sector ETF `topHoldings`, incl. weights) |
| `sync_sectors` | Sync all sector ETF quotes (~30 days of bars) and constituents |

These four provider tools reject unknown arguments. To replay the newest Investing snapshot offline,
call `sync_provider` with only `dataset: "snapshot"`, `symbol` and `replaySnapshotId` (case-sensitive).
Omitting `replaySnapshotId` requests a live sync.

`get_financials` returns `fieldSources` and `fieldValueBases` alongside each period's fields. A
value basis is `reported`, `restated`, or `unknown`. It identifies the winning provider value and
does not establish when that value first became knowable.

## Canonical ratio metrics

Yahoo and Investing.com use different field names and, for some percentages, different units. The sync/query layer normalizes common aliases to stable public metric IDs before applying provider priority. Examples include `pe_ttm`, `pe_forward`, `ps_ttm`, `pb_mrq`, `net_margin_pct_ttm`, `gross_margin_pct_ttm`, `operating_margin_pct_ttm`, `roe_pct_ttm`, `roa_pct_ttm`, `dividend_yield_pct_ann`, and `payout_ratio_pct_ttm`.

Percentage metrics with `_pct_` in the ID are stored as percentage points (for example, `25.3` means 25.3%). Existing databases that still contain legacy provider field names are normalized on read; within the configured primary provider the newest observation wins, while the fallback provider only fills a missing canonical metric.

## Technical indicators

`get_indicators` computes everything locally from `daily_bars` / `intraday_bars` — no extra data source,
no schema change.

42 indicators in seven groups:

- **Trend / moving averages (9)**: SMA, EMA, WMA, DEMA, TEMA, HMA, KAMA, BBANDS, SAR
- **Momentum (8)**: RSI, MACD, STOCH, KDJ, STOCHRSI, WILLR, CCI, MFI
- **Oscillators / trend strength (9)**: ADX, ROC, MOM, CMO, TRIX, ULTOSC, AROON, AO, KST
- **Volume (6)**: VWAP, OBV, ADL, ADOSC, CMF, FI
- **Volatility (5)**: TRANGE, ATR, NATR, STDDEV, ANNVOL
- **Price transforms (4)**: TYPPRICE, MEDPRICE, WCLPRICE, AVGPRICE
- **Regression (1)**: LINEARREG (value, slope, intercept, forecast, ±k standard-error channel)

Conventions:

- `basis=adjusted` by default: OHLC is rescaled by `adjClose/close`; intraday bars are always raw.
- Formulas follow TA-Lib conventions; the deliberate deviations (degenerate-window values for
  RSI/STOCH/KDJ/WILLR, rolling VWAP, the first bar's true range) are noted in the corresponding implementation comments and indicator summaries.
- Call `list_indicators` for each indicator's parameters and valid ranges.

## Data checklist

For the "watch the market, position early" use case, the following dimensions are added on top of the per-stock fundamentals, all fetched from existing **Yahoo quoteSummary / Investing GraphQL** endpoints:

| Dimension | Table | Source |
|---|---|---|
| Forward-looking event calendar | `company_events` | Yahoo `calendarEvents` + Investing `next_release_date` (next earnings/dividend) |
| Insider transactions | `insider_transactions` | Yahoo `insiderTransactions` |
| Analyst actions | `analyst_actions` | Yahoo `upgradeDowngradeHistory` (upgrades/downgrades/target changes) |
| Earnings estimate trend | `earnings_trend` | Yahoo `earningsTrend` (quarterly EPS/revenue estimate + 7/30/60/90-day revisions) |
| Recommendation trend | `recommendation_trend` | Yahoo `recommendationTrend` (monthly rating distribution) |
| Fund holders | `fund_holders` | Yahoo `fundOwnership` |
| Short interest | `short_interest` | Yahoo `defaultKeyStatistics` (sharesShort/shortRatio/% of float) |
| Holder breakdown | `holder_breakdown` | Yahoo `majorHoldersBreakdown` (insider/institutional %) |
| Minute bars | `intraday_bars` | Yahoo chart v8 (1m/5m/15m/30m/60m) |
| Sector catalog & rotation | `sectors` / `sector_members` | GICS 11 sectors + SPY benchmark, sector ETF (XLC..XLU/SPY) quotes + `topHoldings` constituent weights |

> Indices / ETFs / cross-assets (e.g. `^GSPC`, `^VIX`, `SPY`, `TLT`) can be synced directly as symbols: Yahoo natively serves index quotes, and any Investing side failures are skipped automatically, so Yahoo data still lands in the DB.

