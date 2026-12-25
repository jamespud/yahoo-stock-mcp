# Yahoo v6 review follow-up

Review baseline `fb7596d`. Implementation through `99c5182` on 2026-12-25. The [core plan](../superpowers/plans/2026-12-24-yahoo-v6-core.md) and [analytics plan](../superpowers/plans/2026-12-24-yahoo-v6-analytics.md) define the acceptance criteria. Tests used native processes, temporary homes and isolated databases. The production installation was unchanged.

## Review coverage

| Findings | Change | Regression evidence |
| --- | --- | --- |
| 1, 2, 3, 25 | Bind financial values to the run, capture, object, commit and frozen admission metadata. Preserve the verified baseline on conflict. | `test-v6-project-evidence.ts`, `test-v6-project-guards.ts`, Python warehouse input and partition tests |
| 4, 5, 21 | Verify the actual partition predicates, board and active observation round. Withhold ambiguous symbols from dispatch. | `test-v6-screen-evidence.ts`, `test-v6-members.ts`, `test-v6-acceptance.ts` |
| 6, 7, 15 | Check per-run freshness across parent generations. Isolate option observations by security and expiry. Reclaim expired jobs with a new owner. | `test-v6-warehouse.ts`, `test_warehouse_queries.py`, `test_warehouse_partitions.py` |
| 8, 26 | Check expiry after selecting membership. Model a delay only when explicitly requested for exploration. | `test_yahoo_warehouse_adapter.py`, `test_yahoo_warehouse_jobs.py`, Alpha MCP contract and workflow tests |
| 9, 10, 17 | Reject unverifiable WAL tails and nonempty legacy migrations. Verify database and object directory ownership before collection. | `test-v6-import.ts`, `test-v6-recovery.ts`, `test-sqlite-bootstrap.ts` |
| 11, 12, 24 | Bind each child to its selected instrument. Preserve independent projection results. Route stock refresh through the archive executor. Propagate dry-run exits and reject unknown schedule flags. | `test-v6-command-gaps.ts`, `test-v6-dispatch-outputs.ts`, `test-cli.ts` |
| 13, 14, 18 | Verify current ownership before sending. Respect zero-delay throttling and separately count received and stored bytes. | `test-v6-request-accounting.ts` |
| 16 | Interrupt dependency checks at the deadline. Persist preflight and output IDs, reuse active builds, and preserve acquisition retries. | `test-v6-dispatch-outputs.ts`, `test-v6-warehouse.ts` |
| 19, 20 | Select the oldest eligible background work. Persist observed sessions, directory versions and independent refresh times. | `test-v6-scheduler.ts`, clock and scheduled dispatch tests in `test-v6-dispatch-outputs.ts` |
| 22, 23 | Count the selected scopes, expose unknown expansion bounds and separate speculative requests before settlement. | `test-v6-command-gaps.ts`, `test-v6-dispatch-outputs.ts`, `test-yahoo-verifier.ts` |

## Installation and protocol checks

- Node 22.24.0 and 24.24.0 each passed `npm run typecheck`, `npm run build`, `npm test` and `npm run verify:pack`. The optional runtime was pointed at a missing executable. The v6 subset on each passed 216 and skipped 18 optional checks.
- Node 26.13.0 with `REQUIRE_WAREHOUSE_TESTS=1 npm run test:v6` passed all 234. The package check found 278 shipped files and 219 required paths.
- A fresh Python 3.14.6 environment from `uv sync --project quant --locked --extra warehouse` had PyArrow 26.0.1 and DuckDB 1.5.6. LightGBM was absent. `npm run test:v6-warehouse` passed 17 Node and 146 Python tests. Job tests requiring training packages ran in the full environment.
- `npm run test:quant-regression` passed 799 tests. All 25 skips require a trusted sandbox image. The regression walk-forward check passed four windows and 36 evaluations. `test:quant-mcp`, `test:quant-data-validity`, `test:quant-alpha-mcp` and `test:quant-alpha-e2e` passed. The retry fixture now expires the first lease within the claim transaction and asserts a second attempt.

## Archive and warehouse

Imported the same read-only v5 archive used for the [previous checks](2026-12-25-yahoo-v6-repair.md). Its SHA-256 remained `1c6a0a076e0041256c8aa52e96ea65dd8163a081c7dd7fb797be1bd0d1b6c4b3`. Applied the remaining migrations to the isolated copy through `0030_yahoo_refresh_identity`, built two more generations and ran backup and restore.

The Node 22 and 24 packaged replays used separate tarballs. All reported archive, paging and snapshot results matched after excluding the tarball digest. The restored archive contained 1,319 captures and 1,319 references, including 39 evidence-only responses. Packaged stdio replay counted 4,511,252 leaves across 1,659 payload pages and 9,992 history pages. No corrupt objects, missing references, missing metadata or leaf mismatches were reported. The database and compressed objects occupied 36,396,700 bytes against the 2,897,358,848-byte baseline. Warehouse files used an additional 34,788,615 bytes. Final WAL and staging sizes were zero. Peak temporary storage was not measured.

The last two generations were `gen-9a3e688c-2982-4ed2-a5d9-d04534198239` and `gen-f70fcf8b-077a-40e7-82ec-eacb8dbb534d`. They used frozen input `8098567fdb7db3fd0e05008c6ed960c6` through 1,319, with no pending jobs or inputs. Builds took 11.108 and 10.792 seconds. After restore, all pages matched across both generations using US scope, a 500-row page size and a cutoff of 2026-12-25 00:00 UTC.

| Query | Rows | Pages | SHA-256 prefix of ordered page results | Interpretation |
| --- | ---: | ---: | --- | --- |
| Daily | 11,601 | 24 | `7e898635ac82c61d` | No reported gaps |
| Options | 2,746 | 6 | `7800ba138d7bf230` | 21 expiries in the archive. The expected contract denominator is unknown. |
| Members | 0 | 1 | `4f53cda18c2baa0c` | No published membership partition in this fixture |
| Financials | 0 | 1 | `4f53cda18c2baa0c` | Strict availability checks excluded 4,276 historical observations |

## Live checks and limits

The bounded market controls used `--live --max-requests 24 --max-bytes 1048576`. Direct access returned HTTP 403 for all 18 checks. Via the project proxy, US, HK and JP passed six controls each, spending 8, 6 and 6 requests respectively. The total was 132,614 received bytes and zero business writes.

Separately, a scheduled AAPL quote with US scope and a six-request ceiling planned two logical tasks. Its first pass completed with four HTTP attempts including authentication, and persisted the shortened US session ending at 18:00 UTC on December 24. An immediate second pass returned a future retry time and left the attempt count at four.

These controls do not certify market-wide membership, ranking or coverage beyond the original top 10,000. The frozen fixture still reports `rankComplete=false`. The eight-symbol live history sweep and streaming controls from the earlier report were not repeated. Old observations without a verifiable source revision remain unsuitable for strict historical research.
