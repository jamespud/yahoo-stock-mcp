# yahoo-stock-mcp

[![npm version](https://img.shields.io/npm/v/yahoo-stock-mcp.svg)](https://www.npmjs.com/package/yahoo-stock-mcp)

[English](./README.md) | [中文](./README.zh-CN.md)

> **Unofficial provider integrations / data-use notice**
>
> Yahoo Finance and Investing.com integrations in this project are unofficial. This project is not affiliated with, sponsored by, endorsed by, or authorized by Yahoo or Investing.com / Fusion Media.
>
> Access to, storage of, and reuse or redistribution of upstream data may be restricted by provider terms and data licenses. Users are responsible for determining whether their use — including full-history sync, `sync --all`, local retention, and downstream use — complies with applicable terms, licenses, and law. This project grants no rights to upstream data.
>
> **Provider-access policy:** transport compatibility may use ordinary protocol-level options such as standard TLS version selection, normal HTTP header casing, and a user-configured forward proxy. A bounded fallback across supported TLS profiles is allowed. The project must not implement CAPTCHA or JavaScript challenge solving, IP/account/identity rotation, credential spoofing, or unbounded retry behavior intended to defeat an explicit access denial. Recognized challenge/access-denial responses are surfaced as provider failures.
>
> Provider terms can change. Review the current [Yahoo Terms of Service](https://legal.yahoo.com/us/en/yahoo/terms/otos/) and [Investing.com Terms and Conditions](https://www.investing.com/about-us/terms-and-conditions) for the jurisdiction and use case that apply to you.

An MCP server for stock-market data with unofficial Yahoo Finance and Investing.com integrations, backed by a local SQLite database.

## v0.6.0 release notes

**Upgrading from 0.5.x?** Stop writers and [import the SQLite snapshot into a new directory](docs/USAGE.md#upgrading-from-05x) before restarting MCP. A populated legacy database cannot be upgraded in place with `db:migrate`. Keep the original for rollback.

**Review scheduled syncs.** `sync --full` now defaults to Yahoo `all`, including batch runs. Request counts and storage can grow substantially. Use `--full --yahoo compact` for core data or preview broader coverage with `--dry-run`.

This release adds resumable Yahoo capture, minute-bar revision checks, and an optional as-of analytics warehouse. Alpha research adds experiment tracking and walk-forward validation. See [research limits](docs/QUANT_ALPHA_STATUS.md) before interpreting results.

## What it does

- syncs quotes, fundamentals, ratios, dividends, earnings, holders, news, options, events, and sector data;
- supports exhaustive Yahoo capture: 3,559 template candidates plus legacy financial fields and share history, every returned option expiration, all chart intervals, market/taxonomy/screener traversal, public same-origin endpoint discovery, bounded WebSocket push capture, content-addressed gzip archiving with reconstructable JSON Pointer leaves, frozen scope runs and resumable budgets ([modes and resource usage](docs/USAGE.md#exhaustive-yahoo-capture));
- provides an optional DuckDB/PyArrow warehouse for as-of member, daily, financial, option and news queries plus strict Quant daily-bar inputs ([Quant research](docs/QUANT_ALPHA_RESEARCH.md));
- stores normalized data in a local SQLite database and exposes it through MCP tools;
- computes 42 technical indicators locally from stored bars;
- uses Yahoo for standard daily and intraday bars, with Investing daily archives available on request;
- supports scheduled live-provider contract checks;
- ships agent [skills](./skills/README.md) that turn those tools into repeatable research workflows.

## Documentation

- **[Usage](./docs/USAGE.md)** — install, database setup, sync commands, MCP client config, environment variables, and proxy setup.
- **[Reference](./docs/REFERENCE.md)** — MCP tools, tests, indicators, canonical metrics, and detailed data coverage.
- **[Skills](./skills/README.md)** — installable Agent Skills for company, sector, options, dividend, earnings, and technical research workflows, plus how to verify them.
- **[中文使用说明](./docs/USAGE.zh-CN.md)** / **[中文参考](./docs/REFERENCE.zh-CN.md)**

## Codex plugin

The repository also ships a portable Agent Plugin that bundles all ten skills with the MCP server
configuration. Add this repository as a Codex marketplace source:

```bash
codex plugin marketplace add jamespud/yahoo-stock-mcp
```

Then install **Yahoo Stock MCP** from that marketplace in a supported Plugins Directory. The bundled
stdio server runs the npm package version matching the plugin manifest. Node.js >= 22.13 and local
`YAHOO_STOCK_MCP_*` configuration are required. Initialise a new database with `db:init` and set
`YAHOO_STOCK_MCP_SQLITE_PATH` in the client to the same file. Credentials are never stored
in the plugin files. For skill-only installation, see [skills/README.md](./skills/README.md).

## Data sources

- **Yahoo Finance (unofficial):** bars, quoteSummary, options, news, fundamentals-timeseries.
- **Investing.com (unofficial):** GraphQL quotes, financial statements, ratios, dividends, estimates, earnings, profile, executives, and holders.
- **Bars default to Yahoo.** Set `source: "investing"` for separate Investing archives in `get_bars` and daily `get_indicators`. These observations stay out of Quant. Direct history retrieval is experimental and returned HTTP 403 in testing. See [provider usage](docs/USAGE.md).

Yahoo is the primary provider by default; Investing fills gaps. Set `YAHOO_STOCK_MCP_PRIMARY_PROVIDER=investing` to reverse the precedence.

## Investing availability

The Investing integration uses a native Node transport with a bounded TLS compatibility profile and optional HTTP/HTTPS forward proxy support. It does not solve challenge pages. If supported profiles are rejected or Investing is otherwise unreachable, the provider failure is surfaced explicitly and a sync may report `partial`.

The scheduled live-provider canary hard-gates Yahoo and Investing data-contract/unit regressions. Investing network or access availability may report `DEGRADED` instead of failing the job because hosted-runner egress can be blocked independently of the provider contract. The canary is low-frequency and does not populate the project database or publish a data feed.

## Upgrading from v0.4.0

> **v0.5.0 is a breaking release: MySQL support has been removed.** SQLite is now the only backend,
> and there is no automatic data migration in this release.

If you have data in a MySQL database created by v0.4.x:

1. **Back it up first.** The database is untouched by the upgrade, but nothing in v0.5.0 will read it.
2. **Re-sync into SQLite** if you want to keep using this project. Be aware that a re-sync does
   **not** guarantee recovery of all history — some historical bars, news items and financial
   observations may no longer be available from the upstream providers.
3. **To keep reading the old data, stay on v0.4.x.** Old and new installs can coexist.

A one-off MySQL → SQLite migration tool is **deferred** and not part of v0.5.0. The historical
v0.4.0 schema is preserved in the repository under `scripts/mysql-to-sqlite/fixtures/` for that
future work; it is not shipped in the npm package.

If any of `YAHOO_STOCK_MCP_DATABASE_URL` or `YAHOO_STOCK_MCP_DB_*` is still set, the server refuses
to start and tells you so rather than silently creating an empty database.

## Requirements

- Node.js >= 22.13
- A local SQLite file, with no external database service required
- Provider access subject to the notices and upstream terms above

For setup and commands, continue with **[docs/USAGE.md](./docs/USAGE.md)**.

### Quant research platform

Use `public-data` to sync and verify [public datasets](docs/PUBLIC_DATA.zh-CN.md). Set `YAHOO_STOCK_MCP_PUBLIC_DATA_DIR` to their parent directory to enable read-only MCP access independently of quant tools.

An optional Python runtime provides typed DSL/DAG compilation, multi-timeframe point-in-time data, asynchronous shared-cash portfolio backtests, explicit corporate actions, performance analysis and immutable Parquet results. It also supports bounded grid optimization, walk-forward evaluation, cross-sectional screening, a constrained NumPy feature path, immutable Alpha datasets/factors, deterministic LightGBM model sets, Top-K portfolios, current option snapshots and licensed historical option backtests. See [Alpha research](docs/QUANT_ALPHA_RESEARCH.md). Python lifecycle strategies use an opt-in Docker sandbox with an operator-pinned image. Set `QUANT_ENABLED=1` to expose quant tools; see [setup, examples and research limits](quant/README.md). Local Yahoo OHLC defaults to an unverified price basis and requires an explicit raw-price assertion before broker execution.
