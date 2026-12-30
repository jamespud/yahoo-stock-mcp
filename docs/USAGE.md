# Usage

[Back to README](../README.md) | [中文使用说明](./USAGE.zh-CN.md)

This guide covers installation, database setup, sync commands, MCP client configuration, environment variables, and proxy configuration.

## Install

```bash
npm install -g yahoo-stock-mcp
```

Requires Node.js >= 22.13. Use `db:init` to create a local SQLite database. No external database service is required.

### Codex repository plugin

Add this repository as a marketplace source:

```bash
codex plugin marketplace add jamespud/yahoo-stock-mcp
```

Then install **Yahoo Stock MCP** from that marketplace in a supported Plugins Directory. The plugin bundles all repository skills and a portable stdio MCP declaration pinned to the same version as `package.json`. Database and proxy secrets remain local configuration; the plugin does not contain credentials.

For skills without the bundled MCP server, use Codex's built-in `$skill-installer` as documented in [`skills/README.md`](../skills/README.md).

## Upgrading from 0.5.x

Stop the server and sync jobs. Back up the original database and use a consistent SQLite snapshot, including any uncheckpointed WAL data. The importer accepts schemas 0001–0007 and upgrades only a copy. The examples use a snapshot called `stocks.db` and a new target directory. Check the space estimate before running the second command.

```bash
yahoo-stock-mcp db:import-yahoo --source ./stocks.db --target ./v6-import --dry-run
yahoo-stock-mcp db:import-yahoo --source ./stocks.db --target ./v6-import
```

After the import returns `"sealed": true`, set `YAHOO_STOCK_MCP_SQLITE_PATH` in **both** the shell and the MCP client to the absolute path of `./v6-import/stocks.db`. The importer keeps the source filename. Restart MCP and check a known symbol with `get_bars` and `get_financials`. To roll back, stop the new version and use the previous package with the original database. Writes to the copy will stay there.

Review batch jobs before restarting them. `--full` now selects Yahoo `all` by default. Add `--yahoo compact` for core data or `--dry-run` to inspect the plan.

## Quick start (npm global install)

The package already ships compiled `dist/`, so no local build step is needed — just use the `yahoo-stock-mcp` command:

```bash

# 0. CLI basics (no database needed)
yahoo-stock-mcp --version        # print version
yahoo-stock-mcp --help           # print usage (also: yahoo-stock-mcp help sync)

# 1. Set the SQLite file used by sync and server.
#    Without this, db:init uses a per-user data directory:
#      Linux   ${XDG_DATA_HOME:-~/.local/share}/yahoo-stock-mcp/stocks.db
#      macOS   ~/Library/Application Support/yahoo-stock-mcp/stocks.db
#      Windows %APPDATA%\yahoo-stock-mcp\stocks.db
export YAHOO_STOCK_MCP_SQLITE_PATH="$HOME/stocks.db"

# 2. Initialise the database (creates the file and applies every migration).
yahoo-stock-mcp db:init

# 3. Fetch historical bars and core fundamentals for one stock
yahoo-stock-mcp sync --symbol NVDA --full --yahoo compact

# Incremental sync afterwards (only new data)
yahoo-stock-mcp sync --symbol NVDA

# Incremental sync and also pull 15m bars (1m/5m/15m/30m/60m)
yahoo-stock-mcp sync --symbol NVDA --intraday 15m

# Sync every stored symbol
yahoo-stock-mcp sync --all --full --yahoo compact

# Sync all GICS sector ETFs + constituents (sector rotation data)
yahoo-stock-mcp sync --sectors

# 4. Start the MCP server (stdio)
yahoo-stock-mcp server
```

## Exhaustive Yahoo capture

The `all` mode is a persistent, resumable capture engine. It stores redacted raw responses in content-addressed gzip objects, reconstructs lossless JSON Pointer leaves on read, and keeps manifests, budgets and standard projections in SQLite. Unknown nested fields remain readable without changing a hand-written parser first.

```bash
# Plan only: no network and no database writes
yahoo-stock-mcp sync --yahoo all --symbol AAPL --dry-run

# Full capture: 3,559 template candidates plus legacy fields, 45 summary modules, 13 chart intervals,
# every option expiration, search/research, market/taxonomy/screener, and same-origin discovery
yahoo-stock-mcp sync --yahoo all --symbol AAPL --stream-seconds 60

# Pause at a budget, then continue the same run
yahoo-stock-mcp sync --yahoo all --symbol AAPL --max-requests 500
yahoo-stock-mcp sync --yahoo all --resume <runId> --max-requests 5000

# Explicit market-universe traversal (persisted as a resumable Yahoo queue)
yahoo-stock-mcp sync --yahoo all --universe US,HK

# Select the smaller V6 capture scope
yahoo-stock-mcp sync --symbol AAPL --full --yahoo compact
```

CLI `--full` selects `all` by default. Incremental runs remember the scope per symbol. For one or all symbols, `--yahoo compact` selects a smaller V6 plan with quotes, profiles, daily bars, optional intraday bars, core statements, the initial options response and the first news page. It skips additional expirations and news pages. The same archive, validation and standard projection pipeline populates conventional tables and can register new symbols.

Both scopes support previews, budgets and resume. Batch runs share a budget. Paused and budgeted runs skip the separate Investing refresh. MCP `sync_yahoo` defaults to the archive. Its manifest can explicitly request standard projection or analytics. Use `sync_stock` for conventional tables.

A manifest can target searches, industries and saved screens independently. For example, use `--manifest file.json` with `{"queries":["Apple"],"industries":["semiconductors"],"screens":["day_gainers"],"includeDiscovery":false}`. Explicit options override manifest values. Dry runs only plan new runs and cannot be combined with `--resume`.

Request and byte budgets are cumulative per run. The budget ledger also records UTC day and market dimensions; optional `global`, `global:day:<UTC-date>`, `market:<REGION>`, and `market:<REGION>:day:<UTC-date>` limits are enforced as the minimum remaining allowance. Authentication, retries, redirects and stream handshakes consume requests. A response that would exceed the archive ceiling pauses without committing a partial body. HTTP 429 is isolated by host so another Yahoo host can continue; the same host resumes after `retryAt`. MCP pauses outstanding work after a 20-second slice. A symbol scope never injects a market-wide screener. Permanent leaf tables are retired, duplicate bodies share one compressed object, and `--universe` is the only mode that expands discovered members into per-symbol work. Set a budget before using it. A changing screener snapshot gets one fresh attempt. A second mismatch fails the run.

Exit code `0` means all required work completed, `2` means an upstream limitation, empty result or resumable pause remains, and `1` means a real failure/pending blocker. `sync_yahoo`, `probe_yahoo`, `get_yahoo_coverage`, `get_yahoo_history`, `get_yahoo_payload`, `get_yahoo_series`, `get_yahoo_analytics`, and `get_yahoo_catalog` expose the same state and lossless rows over MCP. New historical rows are `pointInTimeSafe=false` and are not auto-injected into Alpha.

### v6 archive, scopes and optional analytics

Each explicit symbol, market, universe, screen, query, sector, industry or probe becomes an independent required scope run. `--market US,HK` captures market scope without symbol fanout. A manifest may request `outputs: ["archive"]`, `["standard"]`, or `["analytics"]`; standard projection replays archived objects without a second Yahoo request, and analytics is preflighted before the first HTTP call. MCP pauses at a 20-second slice. Shared fetch work is bound to the frozen snapshot, scope, language, region, dataset, rule version, canonical request and fixed window; it is reused only inside the 5-minute freshness window and never for real-time streams. Frozen inputs also bind member versions and scoped watermarks, and incremental warehouse generations carry forward unaffected parent partitions.

Run `db:init` for a fresh database or `db:migrate` for an existing v6 database. Scopes in a group share request and archive byte ceilings. Resume with the group ID and use a higher cumulative ceiling to extend a budget. Foreground scheduling persists the run ID and next due time. It stops at the budget and respects per-host cooldowns. If a request fails before a response arrives and can be retried, the scheduler keeps the run ID and spent budget. Run the same manifest again at or after `retryAt` to fetch only unfinished tasks. Use `--cycles 1` for one pass. A completed stream window ends the schedule even when cycles remain. Start another window explicitly.

Use `schedule --dry-run` with the same manifest and ceiling to inspect the initial scopes without network or database writes. The estimate counts logical tasks. Authentication and redirects can spend additional requests. Pagination (including the earnings calendar), history, option expiries and member expansion can leave the upper bound unknown. Scheduled quote collection includes a budgeted market-time check. The directory runs daily, while close refreshes require a matching session with explicit UTC offsets. Earnings and template changes trigger financial work, with a weekly recheck. Short-window data refreshes every five minutes in an observed session and every six hours outside it.

Default download, speculative 6M/9M and additional trailing keys, and unverified dynamic paths are diagnostics. A known access restriction stays visible in coverage. Selecting the corresponding dataset explicitly makes it required. A transport failure or integrity error still blocks success.

`sync_stock` projects saved Yahoo responses for the selected instrument, then runs the independent Investing refresh. A full refresh advances its success timestamp only when Yahoo collection, standard projection and Investing all succeed. Pass the returned `resumeId` to `sync_yahoo.resume` after a pause. For an analytics build started via `get_yahoo_analytics`, reuse the same `inputId` and returned job `id` as `jobId`. A worker can continue between calls. A committed job can be read again after the optional runtime is removed.

Run `db:migrate` on existing v6 databases to apply migrations through 0037. The CLI can retry failed local projections without another request when the archive is unchanged. Quote, bar and option writes use observation times to prevent older replays from replacing newer data. Existing bars and options have no inferred observation time. Migration 0032 converts Yahoo intraday timestamps to UTC seconds for bounded queries and preserves the existing canonical row on collision.

Migration 0033 lets new quote-only runs share an identical frozen field catalog and skip financial probe planning. Historical field queries still use each run’s own `runId`. Sync state and completion records commit together. After a local commit failure, resuming reuses the saved Investing result when available.

In `get_quote`, once a trade has a market timestamp, an older or undated trade cannot replace it. `quote.runId`, `captureId`, `observedAt` and `marketTime` describe the trade when a price is available. Bid and ask updates carry separate `bidEvidence` and `askEvidence`. If a currency correction invalidates the last quote, its archived response remains available and the current price is empty until a matching trade arrives.

A manifest must be able to satisfy each requested dataset within its selected scopes, depth and time range. For example, options require depth 3 or higher when depth is specified. Streaming requires `streamSeconds`. The same checks apply to previews. A class share such as `BRK-B` retains its underlying ticker even when Yahoo uses `BRKB` in the contract ID.

Financial replay rechecks conflicts and selects the latest trusted observation across currencies and bases for each standard field. Reported values win ties. When evidence for a published Yahoo value becomes invalid, replay restores the previous trusted projection or withdraws the value if none remains.

`get_financials` returns whole statement periods. It reports `truncated` and `truncationReasons` when results exceed 5,000 fields or 5,000 quality entries. Filter by statement and period to narrow the result. Revenue checks use the validated quote type after collection, so an ETF can report limited coverage without failing a company revenue check.

Standard intraday bars, indicators and new analytics builds use regular sessions. Extended responses remain available in the archive. For windows previously mixed by v6, sync each affected interval again while Yahoo still serves the window. A regular refresh replaces extended observations identified by projection receipts in that window. Rows without provenance are left alone.

Migration 0034 records the latest Yahoo 1m and 5m evidence. Refresh both intervals for existing data. When both are available, each native 5m bar is checked against five consecutive complete, closed regular minutes for the same instrument, exchange and currency. Prices use single precision and volumes use exact integer sums. Closing prints stay in the archive. The check makes no extra requests.

`get_intraday_bars` marks a matching 5m bar `consistent` and one without enough evidence `unconfirmed`. Agreement within Yahoo does not establish exchange accuracy. A disagreement makes sync `limited` and withholds the bar from standard reads and indicators. Reads report `qualityGapCount` and up to 20 `qualityGaps` for the date range. Indicators include a warning. Refreshing the affected interval rechecks the bar and can restore the native value with its original observation time.

For `1m`, the original values stay in the result. Each affected bar carries `disputedWindowStartMs` (UTC milliseconds). A dispute identifies a five-minute window, without identifying which input changed. `minuteRisk` counts the eligible minutes and distinct windows across the requested range. For example, `{"affectedCount":95,"windowCount":19,"excludedCount":0}` leaves the gap count unchanged. `windows` shows up to 20 examples and `truncated` signals more. `get_indicators` reports the risk of the inputs it used, including warm-up rows, and warns when affected minutes contributed.

Use a paired recheck to refresh disputed windows for one symbol. Preview is offline and does not write to the database. Execution requires a positive request ceiling. An optional `--max-bytes` caps captured bytes. Resume uses cumulative limits for the same run.

```bash
yahoo-stock-mcp sync --symbol AAPL --recheck-disputes --dry-run
yahoo-stock-mcp sync --symbol AAPL --recheck-disputes --max-requests 4
yahoo-stock-mcp sync --resume <runId> --max-requests 8
```

Only complete, newer pairs publish together. Exit 0 means success, 2 means paused or limited, and 1 means failure. The target counts describe the original disputes. For each interval, `recheck.revisions` counts changes committed as evidence and `recheck.deferredRevisions` counts comparable changes held back. Both include changes outside the target windows. A successful run can still have deferred changes.

Revision pages include both groups. Rows with `published: false` give the `reason` and the two capture references. An isolated minute with no native 5m parent has no `windowStartMs`. Earlier completed runs retain their original history and only contain committed changes. Page them via `get_yahoo_coverage` with `{"view":"revisions","runId":"<runId>","limit":20,"offset":0}` and follow `nextOffset`. Build a new analytics generation to see committed changes.

A daily response with inconsistent OHLC ranges and other valid closed bars is `limited`. The sync reports the number skipped and up to five dates. Invalid ranges are excluded from bars and analytics. An entirely invalid response still fails. A matching options root with no listed expiries is also `limited`.

Offline import accepts a consecutive, checksum-verified migration history starting at 0001 and ending at any version through 0007. Only the separate copy is upgraded. Import follows symlinks to locate the database and its WAL. Preview and import both reject databases with multiple hard links because a different filename may have its own WAL. Use an independent, consistent SQLite snapshot.

Yahoo v6 Alpha datasets use `availability_policy=observed` by default. Explicitly select `modeled_bar_end_plus_delay` in exploratory mode to model a five-minute delay. Legacy observations without verifiable revision evidence remain excluded from strict reads.

`get_yahoo_history` limits scans by uncompressed bytes. Objects up to 4 KiB can exceed the soft `scanBytes` limit. Larger objects can span several scans before any rows are returned. Even on an empty page, pass any `nextCursor` as `cursor` with the same filters to continue.

```bash
# Explicit market and scope combinations
yahoo-stock-mcp sync --yahoo all --market US,HK --max-requests 300
yahoo-stock-mcp sync --yahoo all --universe US --max-requests 500

# Explicit bounded foreground scheduling; server startup never starts a scheduler
yahoo-stock-mcp schedule --manifest ./market.json --max-requests 300 --dry-run
yahoo-stock-mcp schedule --manifest ./market.json --max-requests 300 --cycles 3

# Read-only market diagnostics; no business snapshot or budget change
yahoo-stock-mcp probe --market US --max-requests 8 --max-bytes 1048576

# Offline import from 0001–0007 and verified backup/restore
yahoo-stock-mcp db:import-yahoo --source old.db --target ./v6-import --dry-run
yahoo-stock-mcp db:import-yahoo --source old.db --target ./v6-import
yahoo-stock-mcp db:backup-yahoo --root ./data --target ./backup
yahoo-stock-mcp db:restore-yahoo --backup ./backup --target ./restored

# Optional warehouse (Python >=3.12, pyarrow and duckdb)
yahoo-stock-mcp analytics check
yahoo-stock-mcp analytics build --input-id <inputId> --job-id <optional-resume-id>
yahoo-stock-mcp analytics query --generation-id <generationId> --request '{"query":"daily","market":"US","asOfMs":1700000000000}'
yahoo-stock-mcp analytics query --generation-id latest --request '{"query":"members","requireLatest":true,"asOfMs":1700000000000}'
yahoo-stock-mcp analytics query --generation-id latest --request '{"query":"intraday","symbols":["AAPL"],"view":"bars","requireCorroboration":true,"excludeDisputedMinutes":true}'
```

With `requireLatest` enabled, a query returns `state: "not_ready"` and no rows if the requested generation is behind or publication is pending. The `pendingCommits` count includes relevant committed captures missing from the published generations, even before an input is frozen. The count also includes published financial evidence invalidated by a conflict in another market while the current generation still trusts it. Disable this option to read a pinned older generation. Member queries with `asOfMs` check expiry after selecting the newest version visible at that time.

The default `intraday` view, `observations`, preserves revisions. Summing it can count volume repeatedly. For totals, use `view: "bars"` and sum each interval separately. Each market, symbol, interval and start time has one latest eligible observation visible at `asOfMs`. Conflicting ties fail the query. Selection and dispute filtering precede counting and pagination. Set `requireCorroboration: true` to also exclude unconfirmed 5m bars. Checks use only evidence visible in the pinned generation at the cutoff. Build a new generation for older partitions missing session evidence. Restart pagination after upgrading or switching views.

In `intraday` bars, `excludeDisputedMinutes: true` removes 1m rows belonging to disputed windows before pagination. It works independently of `requireCorroboration`. By default these rows retain their marker. Each page repeats the same `minuteRisk` summary for the whole query. Only excluded rows increase `qualityGapCount`. A range starting or ending inside a window still uses adjacent evidence. Restart pagination when changing either flag.

Reusing a committed `--job-id` returns the original result without starting Python. A new job can resume after an interrupted build.

The base npm install still requires no Python. A request with `outputs:["analytics"]` fails before network access when the optional runtime is unavailable. Published Parquet generations are immutable; queries reject missing, tampered or cross-library manifests. Research reads use the same evidence rule in SQLite and Parquet and exclude missing or conflicting availability evidence.

### Verifying a local archive from the source checkout

Use an independent v5 snapshot, a new import directory and a fresh output filename outside the archive. The verifier refuses to overwrite an existing report.

```bash
node --import tsx scripts/verify-yahoo-v6.ts --source ./old.db --target ./audit-import --packed --output ./audit.json
```

Import verification uses the source database size for the 25% storage target. With `--db`, pass the original size as `--baseline-bytes` to evaluate this target. Without a baseline the space result is unverified. The verifier checks capture bindings and compares receipted daily and intraday closes at matching observation times. `--packed` adds local npm package replay over stdio. The separate `--live` controls sample three markets and do not certify full directory coverage.

For separate offline checks, use `--space-policy split` without `--baseline-bytes` or `--live`. The following limits are examples.

```bash
node --import tsx scripts/verify-yahoo-v6.ts --source ./old.db --target ./split-import --space-policy split --max-bytes 150000000 --max-total-bytes 500000000
```

Read `results.storage` for the three outcomes. `fidelity` requires archive integrity and, with a source snapshot, the same business columns and rows including duplicates. Without a source, business fidelity is unverified. `compression` reports the Yahoo table and index pages plus unique compressed objects relative to the original Yahoo pages. This diagnostic and the legacy `space` result do not decide the split exit code. `capacity` enforces configured limits. `--max-bytes` covers the database, WAL and objects. `--max-total-bytes` includes the warehouse, counting staging once. An unmeasurable or exceeded limit fails verification. Unset limits are reported as unconfigured.

### Template catalog and backfill

During offline import, migration 0006 adds registry and observation tables. Earlier compact syncs labelled supplemental disclosure as total revenue. For existing Yahoo restated Total Revenue only, migration copies the original text to unverified_yahoo_revenue on the same row and clears value. Standard queries omit quarantined values until a verified sync repopulates the period. Reported, unknown, other providers and old raw captures remain unchanged.

Migration 0007 saves the initial list of eligible extension keys for each symbol independently of request batches. Catalog `2026-12-24.v5` requires a new capture. Older archives remain readable, but their runs cannot be resumed or verified with the v5 verifier.

```bash
yahoo-stock-mcp sync --yahoo all --symbol JPM --strategy full --max-requests 300
yahoo-stock-mcp sync --yahoo all --symbol JPM --strategy incremental --dry-run
yahoo-stock-mcp sync --yahoo all --symbol JPM --strategy exhaustive --dry-run
```

| Strategy | Collection |
|---|---|
| `full` (default) | Bundled and previously discovered fields, new templates and history |
| `incremental` | Keeps core checks and skips 149 trailing balance-sheet probes. Defers metadata-only and restricted extension keys for 7 days and unsupported ones for 30 days. No history by default |
| `exhaustive` | Adds applicable 6M and 9M probes to full. Empty responses do not count as observations |

Manifest `fullHistory` overrides the history default. Each non-TTM financial series moves its cutoff to one second before the oldest observation saved on the page. Keys with matching cutoffs share requests. An empty history page ends backfill for that key. Invalid observations flag a limitation and cannot establish a history boundary. Shares use timestamps directly. TTM is kept separately. History consumes the same request budget. The offline dry run shows the bundled plan. Actual requests depend on prior probes, discovery, retries and backfill. Setting `"includeDiscovery":false` retains the catalog snapshot.

Call MCP `sync_yahoo` with `{"manifest":{"symbols":["JPM"],"strategy":"full","maxRequests":300}}`. Pass its runId to `get_yahoo_series`, e.g. `{"runId":"<runId>","symbol":"JPM","key":"EQT07_12M","view":"observations"}`. Views include `fields` (catalog and mapping), `templates` (source and drift), `capabilities` (per-symbol key status) and `observations` (values and provenance). Pass `nextCursor` as `cursor` with the same view and filters to read up to 500 rows per page from a fixed snapshot, even during writes.

`EQT07` represents total revenue. `EQ2CG` represents supplemental disclosure. Observations retain reported/restated basis and currency. Conflicting observations remain separate and are marked conflict. Conflicting template names or units leave canonical unset. Neither period end nor capture time establishes when information became public. Extended data stays in the MCP archive without automatic Alpha ingestion.

Run `npm run canary:yahoo-templates` from a source checkout. The provider workflow checks templates and AAPL daily, expands to eight symbols on Sundays, and rotates a full catalog and history probe across these symbols on the first of each month. The checks compare mappings within each layout. Monthly checks also require previously valued fields where a baseline exists and observations older than the current window. Diagnostics never change the local database. New syncs pin their own catalog and resumptions use the saved task queue.

### Independent snapshots and financial comparisons

Migration 0035 adds `provider_snapshots` and a period discriminator to earnings. Existing rows retain `UNKNOWN` because previously overwritten data cannot be reconstructed. After refresh, use `period_type` in get_earnings to distinguish annual and quarterly rows. Migration 0036 clears placeholder annual months and marks legacy Investing USD statement currencies UNKNOWN. Standard financial reads exclude these unverified rows. Migration 0037 copies the remaining Investing statements to `investing_statement_history` before future standard writes can replace them. Inspect this table by local_symbol, period_end and field_name. Already overwritten values cannot be recovered.

Only snapshots captured with the local ownership policy can be replayed. Earlier archives remain available for audit. Sync a fresh snapshot after upgrading. The newest snapshot can be replayed only for its original instrument. Deleting that instrument invalidates its binding, even if the ID is reused. A failed initial registration can be retried while the symbol is still free. Raw and history views remain available for audit. Invalid numeric fields and impossible earnings periods block projection. A missing earnings field preserves the previous value. Standard earnings reads hide legacy UNKNOWN rows superseded by a quarterly forecast for the same month. Offline replay never refreshes the Yahoo quote timestamp.

Each CLI request below accepts the same JSON as the corresponding MCP tool and an optional `--sqlite <path>`.

```bash
yahoo-stock-mcp provider read --request '{"dataset":"daily","symbol":"AAPL","view":"series"}'
yahoo-stock-mcp provider sync --request '{"dataset":"quote","symbol":"AAPL"}'
yahoo-stock-mcp provider read --request '{"dataset":"quote","symbol":"AAPL","view":"prices"}'
yahoo-stock-mcp provider sync --request '{"dataset":"snapshot","symbol":"AAPL"}'
yahoo-stock-mcp provider read --request '{"dataset":"snapshot","symbol":"AAPL","view":"epsForecastHistory"}'
yahoo-stock-mcp provider sync --request '{"dataset":"splits","from":"2026-11-01","to":"2026-12-01"}'
yahoo-stock-mcp provider compare --request '{"symbol":"AAPL","period":"ANNUAL","metric":"revenue","alignment":"monthEnd"}'
yahoo-stock-mcp provider details --request '{"runId":"<runId>","symbol":"AAPL","view":"sp_earnings"}'
```

- For Investing daily bars call `sync_provider` with `dataset=daily`, symbol and `page={url,text}`. The client supplies the English equity or ETF [historical page](https://www.investing.com/equities/apple-computer-inc-historical-data) URL and text. Include the heading ending in (ticker), Daily, MM/DD/YYYY - MM/DD/YYYY and the complete pipe or tab table on separate lines without reader line numbers. The server does not fetch this URL. It requires a live GraphQL quote. For recognized US venues, quoteCheck uses New York time and accepts only the regular close window from 15:59:59 through 16:00:00, with a half-cent tolerance. Other venues use UTC dates. A different or unconfirmed batch returns partial and remains available in data/raw only. Series, bars and indicators default to the latest eligible batch. A missing or conflicting venue blocks sync. A session later than the quote quarantines the entire batch. no_common_date permits older history with structural checks only. Indicator latest values are null when unavailable on the asOf date. The client_page source label indicates that authenticity and completeness are unverified.
- Read `dataset=daily` by symbol with `get_provider_data`. Use data for one batch or series for the last import per session across matching URL, scope and Investing ID up to snapshotId. Pin snapshotId while paging. volumeRounded flags approximate K/M/B conversions. Missing volume and adjusted closes stay null. These records stay separate from backtest inputs.
- Call `get_bars` with `{"symbol":"AAPL","source":"investing","interval":"1wk","limit":4}`. Optional snapshotId pins the archive cutoff. Daily rows also identify the contributing rowSnapshotId. Weekly and monthly counts include only available sessions in the requested range. A missing volume makes the bucket volume null. Explicit yahoo and investing never fall back. Omit source for the existing behavior.
- Call `get_indicators` with `{"symbol":"AAPL","source":"investing","basis":"raw","indicators":["SMA(5)"]}`. Investing supports daily inputs with optional snapshotId. Default adjusted mode rejects missing adjusted closes. Indicators use observed sessions only and may span gaps.
- Experimental direct mode accepts `{"dataset":"daily","symbol":"AAPL","from":"2026-01-01","to":"2026-02-01"}` via sync_provider without page. Dates use [from,to). GraphQL resolves the ID before one Investing history request. Live checks returned HTTP 403. Only mock responses have verified successful parsing. Denials do not write or trigger fallback. Direct archives use investing_rest and have no adjusted closes. Use raw indicators. Pin snapshotId to select an origin and revision cutoff, otherwise the latest batch selects the origin.
- Investing GraphQL `quote` captures the latest price and 52-week range in one request. Run sync for each observation. The `prices` view lists local quote captures for the selected Investing ID, newest source timestamp first. For repeated timestamps it shows the last revision up to snapshotId. Use history for all versions. It neither backfills OHLCV nor writes daily bars.
- **sync_provider** can register a new Investing symbol via snapshot. Regular stock refreshes also archive Investing responses. Each statement requests 20 annual and 20 quarterly reports, dividends request 40 entries and annual forecasts request 10 years back and 5 forward. Actual coverage varies. Standard writes are atomic after archiving. To retry only the newest archived snapshot offline, pass `{"dataset":"snapshot","symbol":"AAPL","replaySnapshotId":12}` with the actual ID. The financialQuality counts distinguish archived observations from eligible fields. Inspect components and warnings for failures. This standalone operation does not mark Yahoo complete.
- Explicit Yahoo supplements are single pages outside the V6 budget and resume ledger. Use UTC from and exclusive to without a symbol for economic_event, ipo_info and splits. Out-of-range records stay in raw. droppedOutOfRange counts exclusions. Follow nextOffset even on an empty page. Pass nextOffset as offset for calendars and symbol ratings. Pass nextCursor as cursor for symbol news, pressrelease and all. Keep filters unchanged and check event IDs or UUIDs for overlap.
- **get_provider_data** lists IDs with view history. Pin snapshotId for paging. Yahoo supplements use data. Investing views include quote, financials, ratios, dividends, profile, earnings, forecast, holders, epsForecastHistory and institutionalHoldings. Pages default to 50 rows and allow up to 200. For raw JSON, offset is in UTF-16 code units and limit counts blocks of 512 units. Follow nextOffset. Snapshots accumulate on disk.
- **compare_providers** uses trusted Yahoo statement projections from sync_stock or standard outputs. Pin snapshotId and yahooRunId as needed. Select ANNUAL or QUARTERLY and revenue, assets, netIncome, grossProfit, operatingIncome, operatingCashFlow or capex. Exact dates are the default. Optional monthEnd pairs unique dates in the same month within seven days of Yahoo month end. Both dates are retained. Difference is Investing minus Yahoo as an exact decimal string when comparable. Per-call prefer defaults to yahoo and falls back on missing data. Incompatible currencies block selection. Investing currently lacks a reporting currency. UNKNOWN and conflicting fields remain in the archive and cannot be selected. Read flags via view financials and use raw for original observations. Only trusted Yahoo dates participate in monthEnd. Check reporting basis and revisions before use. These results are not point-in-time safe.
- **get_yahoo_details** reads an existing run by Yahoo ticker and runId. Request `{"symbols":["AAPL"],"datasets":["summary","calendar"],"includeDiscovery":false}` via sync_yahoo. Select sp_earnings or earnings for distinct calendars with latestActual, or filings, officers, insiders, gaap, nonGaap, gaapTrend, nonGaapTrend, holdings, weights, actions, indexTrend or brokerages. Missing arrays return present=false. Filings are index entries.


## Command reference

```text
Usage: yahoo-stock-mcp <command> [options]

Commands:
  server                 Start the MCP server over stdio (default with no arguments)
  db:init                Create the database if missing, then bootstrap schema + migrations
  db:migrate             Apply pending migrations to a v6 database
  db:import-yahoo        Upgrade a 0.5.x SQLite snapshot into a separate directory
  sync                   Pull stock data from Yahoo Finance / Investing.com into SQLite
  schedule               Run explicit bounded foreground Yahoo scheduling slices
  probe                  Run read-only Yahoo market diagnostics
  analytics             Check, build or query the optional versioned warehouse
  version                Print the version number
  help [command]         Show general help, or help for a specific command

Options:
  -h, --help             Show this help
  -v, --version          Print the version number
```

Run `yahoo-stock-mcp help sync` (or `yahoo-stock-mcp sync --help`) for sync options.
`--version` / `-v` / `version` all print `yahoo-stock-mcp <version>`.

## Run from source (development / contribution)

```bash
npm install
npm run build       # TypeScript
npm run db:init     # for an existing v6 database use npm run db:migrate instead
npm run server      # stdio
```

## Database migrations

`db/sqlite/migrations/0001_initial.sql` is the canonical baseline. Released schema changes are
immutable, ordered files under `db/sqlite/migrations/`; applied versions and SHA-256 checksums are
stored in `schema_migrations`. Use `db:init` for a new database and `db:migrate` for an existing v6 database.
For older SQLite databases follow [Upgrading from 0.5.x](#upgrading-from-05x).

SQLite DDL is transactional, so a migration either applies completely or not at all. Editing a
released migration is rejected on the next run because its checksum no longer matches.

## Client integration (Claude Desktop / Cursor / Codex)

```json
{
  "mcpServers": {
    "yahoo-stock-mcp": {
      "command": "yahoo-stock-mcp",
      "args": ["server"],
      "env": {
        "YAHOO_STOCK_MCP_SQLITE_PATH": "/path/to/stocks.db",
        "YAHOO_STOCK_MCP_PROXY_URL": "http://127.0.0.1:17890"
      }
    }
  }
}
```

> `command` relies on `yahoo-stock-mcp` being on PATH (satisfied after a global npm install); if not globally installed, use the source path instead: `node /path/to/yahoo-stock-mcp/dist/cli.js server`. All config vars use the `YAHOO_STOCK_MCP_` prefix so they never collide with other apps' `DATABASE_URL` / `PROXY_URL` / `USER_AGENT`.

## Notes

- Full sync: pulls all daily bars from `YAHOO_STOCK_MCP_BARS_START_DATE` (default `2000-01-01`) + all fundamentals + an options snapshot + news + the data checklist (events/insiders/analysts/earnings trend/short interest/funds, etc.).
- Incremental sync: replays a small recent daily-bar window around `sync_state.last_bar_date` so partial current-day candles/provider corrections are refreshed, then upserts the results; it also refreshes quotes, ratios, estimates, news, the options snapshot and the data checklist.
- Minute bars: `--intraday <1m|5m|15m|30m|60m>` pulls the last 7 days of minute bars into `intraday_bars` (idempotent upsert).
- On the first `sync --sectors` or `sync_sectors`, an empty sector list gets 11 GICS ETFs and SPY as the benchmark. Existing selections are preserved. Use `get_sector_performance` for the ranking.
- `get_options` reads stored contracts expiring today (UTC) or later. Supply `expiration` as `YYYY-MM-DD` to select one date, including an expired chain if stored. If all stored contracts have expired, the default response contains empty lists. `get_option_quote` fetches the latest quotes directly from Yahoo on demand (incl. underlying price, optional expiry, strike, and direction filters) — no prior sync required.
- News is normalized as shared article metadata in `news_articles` plus per-instrument links in `instrument_news`; the same Yahoo article can therefore appear for multiple synced symbols without duplicating the article row.
- Yahoo dividend history rows are only written when Yahoo supplies both the dividend amount and its ex-date; missing dates are never synthesized from the local clock.
- All writes are idempotent upserts (`INSERT ... ON DUPLICATE KEY UPDATE`) and can be re-run safely.
- Rate limiting is process-wide for Node HTTP requests (default 300ms between request starts, shared by Yahoo and Investing Node transport); concurrent callers reserve distinct send slots. Yahoo crumb cache 25 min.

## Proxy configuration

`YAHOO_STOCK_MCP_PROXY_URL` configures the forward proxy used by network requests.

Supported forms:

```text
http://proxy.example:8080
https://proxy.example:443
http://user:password@proxy.example:3128
https://user:password@proxy.example:443
```

For the Investing GraphQL transport, HTTP and HTTPS forward proxies use CONNECT tunnelling. URL credentials are sent as HTTP Basic `Proxy-Authorization` on the CONNECT request. Percent-encode reserved characters in usernames or passwords.

The proxy is a connectivity option, not a challenge solver. If the upstream provider returns a recognized challenge/access-denial response after the transport's bounded compatibility profiles are exhausted, the provider call fails and that failure is surfaced.

## Environment variables

| Var | Default | Description |
|---|---|---|
| `YAHOO_STOCK_MCP_SQLITE_PATH` | per-user data directory for `db:init` | Set the same absolute SQLite path for sync and server |
| `YAHOO_STOCK_MCP_USER_AGENT` | Chrome 148 UA | Request fingerprint |
| `YAHOO_STOCK_MCP_REQUEST_DELAY_MS` | 300 | Per-request rate limit |
| `YAHOO_STOCK_MCP_PROXY_URL` | none | HTTP(S) proxy for all Node fetch requests, e.g. `http://127.0.0.1:17890`; Yahoo needs it from mainland China |
| `YAHOO_STOCK_MCP_BARS_START_DATE` | 2000-01-01 | Full-sync start date |
| `YAHOO_STOCK_MCP_PRIMARY_PROVIDER` | yahoo | Which source has priority when both return a value (yahoo/investing); the other fills only what the primary lacks |
| `YAHOO_STOCK_MCP_NEWS_COUNT` | 20 | News count per fetch |
| `YAHOO_STOCK_MCP_OBJECT_ROOT` | `<sqlite>-objects` | Content-addressed redacted gzip object root |
| `YAHOO_STOCK_MCP_WAREHOUSE_ROOT` | `<sqlite>-warehouse` | Optional immutable Parquet warehouse root |
| `YAHOO_STOCK_MCP_PYTHON` | local `.venv` or `python3` | Python interpreter used by the optional warehouse worker |
| `QUANT_ENABLED` | unset | Set to `1` to register Quant MCP tools |


## Upgrading from v0.4.0

v0.5.0 removed MySQL support and does not provide an automatic data migration. Back up your MySQL
database before upgrading; to keep using this project, re-sync into SQLite (a re-sync does not
guarantee recovery of all history), or stay on v0.4.x to keep reading the old data. Setting any
`YAHOO_STOCK_MCP_DATABASE_URL` / `YAHOO_STOCK_MCP_DB_*` variable now makes the server refuse to
start rather than silently create an empty database.
