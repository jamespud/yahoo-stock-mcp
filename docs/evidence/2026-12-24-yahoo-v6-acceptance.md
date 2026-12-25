# Yahoo v6 acceptance report

See the [December 25 repair and revalidation report](2026-12-25-yahoo-v6-repair.md) for the later implementation and results.

Date: 2026-12-24
Branch: `codex/yahoo-v6-design`
Commit: `c1bfd29` (implementation includes `2678eaa`, `2d081f5`, `0f4cad3`, `c1bfd29`)

## Result

| Area | Result | Evidence |
|---|---|---|
| Core Yahoo v6 implementation | PASS | `npm test`, `npm run test:yahoo-full` |
| v6 contracts and failure fixtures | PASS | `npm run test:v6` |
| Optional warehouse | PASS | `npm run test:v6-warehouse` on Node 22.24.0, 24.24.0 and 26.13.0 |
| Quant research boundaries | PASS | `npm run test:quant-alpha`, `npm run test:quant-regression` |
| Node 22.24.0 base install without Python | PASS | `YAHOO_STOCK_MCP_PYTHON=/nonexistent npm test` |
| Node 24.24.0 base install without Python | PASS | `YAHOO_STOCK_MCP_PYTHON=/nonexistent npm test` |
| SQLite schema bootstrap | PASS | `npm run test:sqlite-bootstrap` (22 migrations, 71 tables) |
| Package contents | PASS | `npm run verify:pack` (264 files) |
| Real Yahoo upstream matrix | LIMITED | bounded probe returned HTTP 403/429 with `businessWrites=0` |

## Commands and observed results

- `npm test` passed on Node `v26.13.0`.
- Node `v22.24.0` and `v24.24.0` both passed full `npm test` with
  `YAHOO_STOCK_MCP_PYTHON=/nonexistent`. The optional warehouse test skipped as designed
  when Python is absent.
- `npm run test:yahoo-full`: 149 Yahoo regression tests passed, followed by the
  SQLite/stdio-MCP replay verifier.
- `npm run test:v6`: 28 tests passed with the optional Python runtime available; 27 passed
  and 1 skipped when Python was disabled.
- `npm run test:v6-warehouse`: 2 Node tests and 9 Python tests passed on Node 22.24.0, 24.24.0 and 26.13.0.
- `npm run test:quant-alpha`: 438 passed.
- `npm run test:quant-regression`: 652 passed, 25 skipped.
- `npm run test:quant-mcp` and `npm run test:quant-data-validity` passed.
- `npm run typecheck`, `npm run build`, and `npm run verify:pack` passed.

## Live provider probe

A bounded read-only probe of the US market was run with a six-request ceiling and a
1 MiB byte ceiling. Direct access returned HTTP 403 for market summary, market time,
chart, and fundamentals timeseries. The crumb-required screener and quote-summary
probes also returned crumb HTTP 403. The project proxy at `127.0.0.1:17890` was
reachable, but a direct curl through it returned HTTP 429 for market summary.

Observed result: `status: "limited"`, `businessWrites: 0`. The probe is classified as
an upstream access limitation, not a local implementation failure. The full online
matrix remains unverified until Yahoo access recovers or an authorized egress path is
provided.

## Not covered in this lab

- The historical 1,319-response frozen v5 reference archive is not present on this host.
  The v5 import-to-v6 acceptance path was exercised with a synthetic frozen archive in
  `verify_v6_imports_v5_source_before_archive_checks`.
- Optional warehouse tests were run with the repository Python 3.14 environment on all
  three Node versions; the Python-disabled Node 22/24 runs prove the base package does
  not require Python.
- No production database pointer was changed, no long-running scheduler was started,
  and no push or PR was created.
