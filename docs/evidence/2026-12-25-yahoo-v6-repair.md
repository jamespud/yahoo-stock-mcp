# Yahoo v6 repair and revalidation

Tested on 2026-12-25 UTC at `25874da` on `codex/yahoo-v6-design`. The two [core](../superpowers/plans/2026-12-24-yahoo-v6-core.md) and [analytics](../superpowers/plans/2026-12-24-yahoo-v6-analytics.md) plans define the checks. All databases, object stores, schedules and warehouse generations were isolated. No production switch, publication or background collection took place.

## Offline checks

| Check | Outcome |
| --- | --- |
| Node 22.24.0 and 24.24.0, optional Python disabled | Both passed `npm run typecheck`, `npm run build`, `npm test` and `npm run verify:pack`. Each passed 149 Yahoo tests and 159 v6 checks, skipping only the two optional warehouse recovery cases. |
| Node 26.13.0 with optional Python enabled | `REQUIRE_WAREHOUSE_TESTS=1 npm run test:v6` passed 161/161. Schema bootstrap covers migrations 0001–0025 and 74 application tables. |
| Python 3.14 warehouse | `npm run test:v6-warehouse` passed 10 Node checks and 107 Python checks. |
| Research | `test:quant-regression` passed 750 with 25 skips. `test:quant-alpha` passed 492. `test:quant-data-validity` passed all three checks. `test:quant-mcp` passed including restart. |

The execution tests cover budget persistence on interrupted creation, simultaneous scheduling, fair dispatch, per-host authentication and data cooldowns, probe checkpoints, cumulative group limits and bounded streams. Recovery tests cover unpublished warehouse output, retry with the same job ID, verified backup and restore, truncated objects and invalid paths. Projection tests exercise offline rebuilding and reject missing evidence.

### Frozen v5 archive

Use a frozen test source and a fresh target for each import. The baseline bytes below apply to this fixture only.

```bash
node --import tsx scripts/verify-yahoo-v6.ts --source "$V5_ARCHIVE" \
  --target "$LAB/v6" --baseline-bytes 2897358848 --output "$LAB/import.json"
node --import tsx src/cli.ts db:backup-yahoo --root "$LAB/v6" --target "$LAB/backup"
node --import tsx src/cli.ts db:restore-yahoo --backup "$LAB/backup" --target "$LAB/restore"
node --import tsx scripts/verify-yahoo-v6.ts --db "$LAB/restore" --output "$LAB/restore.json"
node --import tsx scripts/verify-yahoo-v6.ts --db "$LAB/v6" --packed \
  --baseline-bytes 2897358848 --output "$LAB/packed.json"
```

All five commands exited 0. Source SHA-256 stayed `1c6a0a076e0041256c8aa52e96ea65dd8163a081c7dd7fb797be1bd0d1b6c4b3`. The importer and restored archive agreed on 1,319 captures, 1,280 nonempty bodies, 1,111 unique nonempty digests, 39 evidence-only captures and 4,511,252 leaves. The empty digest accounts for the 1,112th object. No missing references, object corruption or leaf mismatches were reported. Original ranking remained unproved.

| Node 24 measurement | Result |
| --- | --- |
| Frozen source / SQLite incl. indexes / compressed objects | 2,897,358,848 / 11,530,240 / 16,252,572 bytes |
| Stored / restored | 27,782,812 bytes (0.96% of baseline) / 27,799,196 bytes |
| WAL and staging at measurement | Both 0 bytes. Peak staging and savings from eliminating automatic market fanout were not measured. |
| Import and verification | 59.58 s, peak RSS 478,460 KiB |
| Packaged stdio MCP run including build and verification | 70.09 s, peak RSS 518,912 KiB |
| Payload / history | 118,436,991 bytes in 1,659 pages / 4,511,252 leaves in 9,992 pages, 4,393,818,223 logical scan bytes |
| Fixed series snapshots | 6,697 fields, 4,747 observations, 17 templates, 6,846 capabilities |
| Cursor tests | 12 invalid cursors rejected, 5 concurrent snapshot checks, 4 legacy offset checks, empty continuations followed by a match |
| AAPL archived options | 21 expirations, 2,746 distinct contracts |

A separate Node 26 storage read on the restored library took 101.12, 3.83 and 3.05 ms for the first three 500-row pages in a fresh process. Repeating those pages took 3.57, 3.27 and 3.72 ms. Each scanned 534,866 logical bytes. Host caches were left intact.

### Warehouse and research boundaries

The restored archive supplied 1,101 eligible object references through commit index 1,319. Input `aa18e2aad4b1fef0911049091dc76944` produced generations `gen-70a5509e-8dfc-419e-9f7d-fb4a60205abd` and `gen-a7826b63-3e6b-4f88-9558-a063ae175330` in 10.076 and 11.112 seconds. The combined build/query process peaked at 640,524 KiB RSS. Restored warehouse directory size was 17,262,615 bytes including directories. Both generations reached the same input boundary.

After backing up and restoring both generations, the US queries as of 2026-12-25 00:00 UTC returned identical ordered row hashes across all pages.

| Dataset | Rows | SHA-256 prefix or exclusion |
| --- | ---: | --- |
| Daily | 11,601 | `ae75340b393bf4a7` |
| Options | 2,746 | `93c560d893f81d38` |
| Members | 0 | The v5 source lacks published membership evidence. |
| Financials | 0 | Each generation retains 4,276 raw rows. All lack frozen version evidence and verified availability. Strict reads excluded all 4,276. |

Raw OHLC remains unadjusted. Separate fixtures exercise same-month corrections, unavailable and conflicting observations, inherited members, exchange calendars, point-in-time exclusion and recovery of the last valid generation. No historical membership or publication time was inferred.

## Online checks

Direct market controls received HTTP 403. With the configured project proxy, `verify-yahoo-v6.ts --live --target "$LAB/live" --max-requests 24 --max-bytes 1048576` exited 0. All six checks per market passed with 20 attempts (US 8, HK 6, JP 6), 130,411 bytes and zero business writes. This command covers market controls only.

### Scope and directory checks

AAPL and MSFT quote collection paused after 3 attempts (exit 2). Resuming the group with a cumulative ceiling of 9 completed both with 6 total attempts (exit 0). The AAPL options and quote run with archive and standard outputs used 23 attempts and 892,787 bytes. It returned 20 expirations and 2,615 distinct contracts.

Separate depth-zero universe runs used quote selection with discovery off. Each exited 2. These counts describe candidate identities at the time of collection. No L1 fanout is implied.

| Market | Attempts / ceiling | Bytes / ceiling | Pages | Reported total | Equity matches | ETFs excluded |
| --- | --- | --- | ---: | ---: | ---: | ---: |
| US | 86 / 110 | 45,402,669 / 100,663,296 | 84 | 19,980 | 19,951 | 29 |
| HK | 35 / 44 | 12,767,833 / 67,108,864 | 33 | 8,134 | 8,132 | 2 |
| JP | 18 / 24 | 8,492,064 / 67,108,864 | 16 | 3,837 | 3,825 | 12 |

Yahoo omitted complete rule evidence for all three markets. The US partition also lacked `intradaymarketcap` evidence and only 250 original identities were observed directly. A prior US run matched 19,953 and excluded 27 ETFs. Full membership, equivalence to the original ranking and a precise gain over the original top 10,000 remain unverified. The standalone `day_gainers` run used 3 attempts and 113,921 bytes. Its 42 raw candidates stayed outside verified membership because the rule uses nested OR and BTWN outside the supported AND comparisons.

### Financial and share coverage

`canary:yahoo-templates` found 13 layouts with 3,559 financial keys and no observed mapping losses or changes. A separate bounded check used `seriesTasks`, `readSeriesPage` and the frozen research sample, with those keys plus `shares_out` per symbol. The two cutoff times were the check time and 2025-07-01 UTC. The first batch stopped after five complete symbols, then the remaining three ran separately. Completed sets used 660 and 396 attempts and 4,941,453 and 2,793,259 captured bytes respectively. Each symbol retained every previously valued reference key.

| Symbol | Valued keys in latest window | Distinct observations | Added older financials | Share observations | Financial date range |
| --- | ---: | ---: | ---: | ---: | --- |
| JPM | 701 | 3857 | 684 | 738 | 1998-06-30 – 2026-12-21 |
| BRK-B | 606 | 4676 | 593 | 1855 | 1991-12-31 – 2026-12-21 |
| 0700.HK | 744 | 3410 | 297 | 965 | 2005-12-31 – 2026-12-23 |
| 7203.T | 667 | 3507 | 599 | 534 | 2000-03-31 – 2026-12-23 |
| BABA | 673 | 4302 | 527 | 1510 | 2006-12-31 – 2026-12-21 |
| PLD | 681 | 3271 | 557 | 485 | 1998-12-31 – 2026-12-21 |
| MSFT | 671 | 4021 | 702 | 768 | 1991-06-30 – 2026-12-21 |
| AAPL | 575 | 3000 | 497 | 472 | 1991-09-30 – 2026-12-21 |

Total distinct observations were 30,044, including 7,327 share observations and 4,456 older financial observations. Across the two windows, 32 key/window matches were absent and 5 were marked invalid. These counts can include repeated keys. They do not establish that every candidate is usable. JPM and BRK-B each returned 4 annual and 5 quarterly restated EQT07 observations.

`verify:yahoo-matrix` exited 0. All 997 core keys returned metadata on each of AAPL, MSFT, JPM, BRK-B and 0700.HK. The counts with finite values were 388, 477, 369, 357 and 409 respectively. Annual, quarterly and trailing revenue were present for all five.

### Independent upstream limits

- `canary:providers` passed Yahoo and Investing. Native 1m / 5m counts matched the reference for AAPL (1,771 / 355) and 0700.HK (1,474 / 299).
- Eight-second streams returned two verified BTC-USD prices. AAPL and 0700.HK connected with zero valid prices. Equity streaming remains unverified.
- Separate AAPL checks used 10 HTTP attempts. Download returned 401. EQT07_6M, EQT07_9M and trailingTotalAssets returned 404. EQT07_12M returned 200 with four observations. These samples do not establish availability for other instruments or accounts.
