# Yahoo 数据正确性恢复 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 恢复分钟线区间完整性、年季营收及新闻条数控制，保证缺失能被同步状态或 CI 发现。

**Architecture:** 请求窗口和新旧字段适配放在 Yahoo provider，业务完整性由同步服务判断。SQLite 随金额一起保存数值依据，查询按字段返回。确定性回归覆盖历史故障，在线探测独立核对上游契约。

**Tech Stack:** Node.js >=22.13.0、TypeScript、tsx、node:assert/strict、undici MockAgent、SQLite、GitHub Actions。

**Spec:** [Yahoo 数据正确性恢复验收规格](../specs/yahoo-data-correctness.md)

## Global Constraints

- 使用当前工作树的 `afc9b3b` 作为诊断基线。开始执行时记录 `git rev-parse HEAD`、`git status --short` 和 `node --version`。缺依赖时运行 `npm ci`。不把历史行数写死在在线用例里。
- 维持现有工具名、入参、字段名、配置、来源优先级、金额精度、限流与网络重试。仅增加可兼容读取的逐字段依据。无新增运行时依赖。
- 每项先独立复现失败再修复。离线测试禁用真实网络，使用临时库。在线探测不写库，不记录 Cookie、crumb 或代理凭据。排除生产回填及无关数据扩容。
- 顺序为 1 → 2 → 3 → 4 → 5。2 为 3 提供持久化能力，5 汇总前四项。共享文件按任务串行编辑。每次只暂存本任务文件，已存在的用户修改按 hunk 隔离。

## Review Focus

1. 越界尾点、页边界重复与整页休市不能造成后续交易日消失。任务 1。
2. 旧库升级或不同来源争写时，金额与依据必须来自同一行。任务 2。
3. 同期新旧键相互冲突、错币种或新键仅有重述值时，仍按同一规则选值。任务 3。
4. 零条、少返、超返及缺少 news 数组时，清晰区分配置、合法结果与结构错误。任务 4。
5. 净利润仍在但营收缺失、新闻截断掩盖参数失效或分钟线非空却跳日时，探测应独立失败。任务 5。

---

## 文件分工

|职责|文件|
|---|---|
|请求、解析、字段类型|`src/providers/yahoo.ts`、`src/providers/types.ts`|
|同步、冲突更新、按字段返回|`src/services/sync.service.ts`、`src/services/query.service.ts`|
|仅追加迁移|新建 `db/sqlite/migrations/0003_financial_value_basis.sql`|
|网络边界离线回归|新建 `scripts/test-yahoo-correctness.ts`，接入 `package.json` 的 `test:providers`|
|已有契约和真实临时库|`scripts/test-providers.ts`、`scripts/test-sqlite-bootstrap.ts`、`scripts/test-sqlite-sync-e2e.ts`|
|在线断言与入口|新建 `scripts/yahoo-contracts.ts`，修改 `scripts/provider-canary.ts`，沿用 `.github/workflows/provider-canary.yml`|
|用户可见语义|`docs/REFERENCE.md`、`docs/REFERENCE.zh-CN.md`，涉及镜像文档时用仓库同步命令生成|

### Task 1. 修复盘中分页和越界过滤（A1、A2）

**Files:** `src/providers/yahoo.ts`、`scripts/test-yahoo-correctness.ts`、`scripts/test-sqlite-sync-e2e.ts`、`package.json`。

**Interfaces:** 保持 `fetchYahooIntradayBars(symbol: string, interval: "1m" | "5m" | "15m" | "30m" | "60m", from?: string, to?: string): Promise<IntradayBar[]>`。复用 `httpJson`、`SECONDS_PER_POINT`，不改 `fetchYahooBars`。

- [ ] **1.1 写离线回归**。新脚本先清代理、设请求延迟为零，再动态导入 provider。复用 E2E 的 MockAgent 模式，按请求参数记录页区间，关闭外网，结束时恢复 dispatcher。在 `test:providers` 原命令成功后执行 `tsx scripts/test-yahoo-correctness.ts`。用例 `intraday advances by requested bounds` 固定 2026-12-16 至 23 日 UTC。1m 首页面内点为 16 日 14:30，另附 22 日 21:00 的错误尾点。第二页返回边界点，中间一页空，最后一个有数据的页面正常返回同一尾点且价格不同。按页注入起点前一秒、终点、乱序、重复点、无效 close。对五种周期分别验证下列断言。

```ts
assert.equal(pages.length, Math.ceil((end - start) / (1500 * seconds)))
assert.deepEqual(pages.map(([lo], i) => lo), [start, ...pages.slice(0, -1).map(([, hi]) => hi)])
assert.equal(pages.at(-1)?.[1], end)
assert.deepEqual(bars.map(x => [x.ts, x.close]), expectedInWindow)
```

- [ ] **1.2 增加写入回归**。在 E2E 将原宽泛 chart 拦截限定为日线，盘中按实际请求窗口返回相对时间的独立样本。`intraday sync is repeatable` 两次调用 `syncOne("FIX", {full:false,intraday:"1m"})`，断言 `assert.equal(second.intraday, first.intraday)`，查询 `intraday_bars` 的有序时间及价格与预期一一相等。另在空库第二页返回 `chart.error`，断言 `assert.equal(result.components.intraday.status,"failed")` 和 `assert.equal(count(db,"intraday_bars"),0)`。
- [ ] **1.3 验红**。分别运行 `npm run test:providers` 和 `npm run test:sqlite-sync-e2e`，确认旧游标从越界点推进导致缺页，不能以 mock 未匹配替代复现。
- [ ] **1.4 实现**。显式 to 为次日 UTC 00:00 排他上界，未传则维持当前秒。`hi = Math.min(lo + 1500 * secPerPoint, end)`。仅采纳 `lo <= ts && ts < hi` 的安全整数秒和有限 close，先按原索引配对 OHLCV，再按秒去重排序。正常页无论是否有点都令 `lo = hi`。缺 result 或有时间戳却无 quote 结构时报错。完整结果没有时间戳可继续。保持全部页成功后才走现有写库逻辑。
- [ ] **1.5 验绿**。重跑 1.3 两条命令并运行 `npm run test:indicators`，要求全部通过，核对 1m 共 8 页、5m 共 2 页。
- [ ] **1.6 提交**。`git add src/providers/yahoo.ts scripts/test-yahoo-correctness.ts scripts/test-sqlite-sync-e2e.ts package.json`，`git commit -m "fix(yahoo): prevent intraday pagination from skipping sessions"`。

### Task 2. 保留金额依据并验证升级（B2）

**Files:** `db/sqlite/migrations/0003_financial_value_basis.sql`、`src/providers/types.ts`、`src/services/sync.service.ts`、`src/services/query.service.ts`、`scripts/test-sqlite-bootstrap.ts`、`scripts/test-sqlite-sync-e2e.ts`、`docs/REFERENCE.md`、`docs/REFERENCE.zh-CN.md`。

**Interfaces:** `FinancialField.valueBasis?: "reported" | "restated" | "unknown"`。保持 `saveFinancials`、`getFinancials` 入参，新增 `periods[].fieldValueBases`，键与 `fieldSources` 一致。

- [ ] **2.1 写迁移及读回测试**。`financial basis survives upgrade` 用 `loadSqliteMigrations().slice(0,2)` 建库并插入旧记录，再运行全部迁移两次。更新原有新库迁移清单及版本计数。`financial basis follows winning provider` 直接调用 `saveFinancials`，覆盖两种主来源、两种写入顺序、同源更新和空值不覆盖。用 `getFinancials` 读回同名同周期同日期的单行。

```ts
assert.deepEqual(firstUpgrade, ["0003_financial_value_basis"])
assert.deepEqual(secondUpgrade, [])
assert.equal(legacy.value_basis, "unknown")
assert.deepEqual([period.fieldSources[name], period.fieldValueBases[name]], [winner, basis])
assert.equal(Number(period.fields[name]), expectedAmount)
assert.equal(stored.currency, expectedCurrency)
```

- [ ] **2.2 验红**。分别运行 `npm run test:sqlite-bootstrap` 与 `npm run test:sqlite-sync-e2e`，确认缺迁移或字段依据，旧金额基线保持有效。
- [ ] **2.3 持久化**。仅新增迁移，为 `financial_statements` 添加 `value_basis TEXT NOT NULL DEFAULT 'unknown' CHECK (value_basis IN ('reported','restated','unknown'))`。不改 0001、0002、唯一键或来源标识。`saveFinancials` 同步调整列、参数、占位符和 `priorityReplaceClause`，在 source 后追加新参数并保持金额索引 5。未标注的写入用 unknown。查询逐字段透传依据，文档说明该标记不提供历史可知时点。
- [ ] **2.4 验绿**。重跑 2.2，另跑 `npm run test:sqlite-upsert`、`npm run test:sync-writes`、`npm run test:sqlite-db`、`npm run test:mcp` 和 `npm run check:skill-references`。新旧库、混合来源、金额精度及既有工具均通过。
- [ ] **2.5 提交**。按本节 Files 暂存并检查 `git diff --cached --stat`，执行 `git commit -m "feat(storage): retain per-field financial value basis"`。

### Task 3. 恢复年季营收并检测部分缺失（B1 至 B3）

**Files:** `src/providers/yahoo.ts`、`src/services/sync.service.ts`、`scripts/test-providers.ts`、`scripts/test-yahoo-correctness.ts`、`scripts/test-sqlite-sync-e2e.ts`。

**Interfaces:** 使用任务 2 的 `valueBasis`。保留 `buildYahooFundamentalsUrl(symbol: string, types: string[], nowMs?: number): string`、`parseYahooFundamentalsResponse(resp: any, types: string[]): FinancialField[]` 及 `fetchYahooFundamentals(symbol: string, types: string[]): Promise<FinancialField[]>`。在 yahoo.ts 内共享 `expandYahooFundamentalTypes(types: string[]): string[]`，供 URL 和解析白名单使用。

- [ ] **3.1 写请求和解析测试**。`revenue expands only requested periods` 验证旧键保持顺序，去重后仅追加对应新键，不改变 `period1=0`、`period2` 和不含营收的原列表。`revenue accepts restatements by period` 覆盖旧键只有 meta，新键仅有 `restatedValue.raw`。用 `2026-09-30` 的 AAPL 同日年季数据断言下列结果。保留原有 meta-only、空数组和未请求字段测试，既有旧营收断言仅增加 `valueBasis:"reported"`。

```ts
assert.deepEqual(typesSent, ["annualTotalRevenue", "quarterlyTotalRevenue", "EQ2CG_12M", "EQ2CG_3M"])
assert.deepEqual(revenue.map(x => [x.periodType, x.value, x.valueBasis]).sort(), [
  ["ANNUAL", 478834000000, "restated"], ["QUARTERLY", 114477000000, "restated"]
])
assert.equal(revenue.every(x => x.fieldName === "Total Revenue" && x.source === "yahoo" && x.statementType === "INCOME"), true)
```

- [ ] **3.2 写冲突和同步回归**。`reported wins independent of response order` 正反序对照，旧值 0 仍胜出，旧值无效时选择有效新值，年季同日并存。新键 periodType 错配、日期非法、NaN、无币种、TTM 不得进入结果。`equity revenue gap is visible` 用独立 mock 标的覆盖年季齐全、仅年报、缺季度营收但有季度净利、年季营收全缺、ETF 与空数组。固定 `FIX` 原夹具只有年报，仍应通过。模拟缺失时断言：

```ts
assert.equal(result.status, "partial")
assert.equal(result.components.yahooFundamentals.status, "failed")
assert.match(result.warnings.join(" "), /quarterlyTotalRevenue/)
assert.equal(savedNetIncome, 250000)
assert.equal(firstFullState.full_synced, 0)
```

- [ ] **3.3 验红**。独立运行 `npm run test:providers` 和 `npm run test:sqlite-sync-e2e`，确认旧实现未请求新键、重述值无法读回且误报完整。若首条断言提前退出，分开运行目标场景。
- [ ] **3.4 实现映射**。为两对键声明显式映射，旧键保持原分类逻辑，`EQ2CG_12M` 要求 12M，`EQ2CG_3M` 要求 3M。新键要求非空币种和合法日期，拒绝用默认 USD 补未知币种。按营收期间类型及日期选择完整一条，跨键冲突保留有效旧记录及其原币种，不能单独拼接币种。相同来源同键同日期异值或异币种报错，完全重复则去重。无关字段沿用旧接口。增加 `assert.throws(() => parseYahooFundamentalsResponse(conflictingRows, requested), /conflicting/i)`。
- [ ] **3.5 实现完整性检查**。`syncOne` 先保存可用行。对 `summary?.modules.quoteType?.quoteType === "EQUITY"`，逐个检查存在财报行的期间类型是否至少有一条有效 Total Revenue。完全零行也视为失败。用既有 `failed("yahooFundamentals", error)` 记录缺失键，保留 count，只有完整时置 ok。既有失败处理、批量汇总、非股票与未知类型的默认策略不变。此项只判断期间类型有无数据，不推断每家公司应有几个季度。
- [ ] **3.6 验绿并复查**。重跑 3.3 和 `npm run test:sync-state`。新值经 syncOne、SQLite、getFinancials 后金额、币种及依据一致，重复同步不增行。检查部分失败不清除既有成功水位，恢复后能成功。
- [ ] **3.7 提交**。按本节 Files 暂存，执行 `git commit -m "fix(yahoo): recover revenue series and flag missing periods"`。

### Task 4. 恢复新闻数量控制（C1）

**Files:** `src/providers/yahoo.ts`、`scripts/test-yahoo-correctness.ts`、`scripts/test-sqlite-sync-e2e.ts`。

**Interfaces:** `fetchYahooNews(symbol: string, count: number): Promise<NewsItem[]>`，不改变 `saveNews`。

- [ ] **4.1 写 HTTP 边界测试**。`news respects zero and requested cap` 用含特殊字符的标的验证 q 编码，0 次调用后核对网络计数。请求 3 条分别模拟 7、2、0 条、缺字段和非数组。`news links obey configured count` 在隔离 E2E 进程加载 config 前设置数量 1，返回两条，重复同步后仅第一条关联且不重复。

```ts
assert.deepEqual(await fetchYahooNews("AAPL", 0), [])
assert.equal(requests.length, 0)
assert.equal(params.get("newsCount"), "3")
assert.equal(params.has("news_count"), false)
assert.deepEqual(over.map(x => x.id), ["a", "b", "c"])
assert.deepEqual([short.length, empty.length], [2, 0])
await assert.rejects(fetchYahooNews("BAD", 3), /news/i)
```

- [ ] **4.2 验红**。分别运行 `npm run test:providers` 和 `npm run test:sqlite-sync-e2e`，确认旧参数、零条仍联网及超量落库。
- [ ] **4.3 实现**。count 为零直接返回 []，正数用 `URLSearchParams` 构造 q 和 newsCount。先验证数组，再按原序取前 count 条并使用原映射。维持成功空数组和网络错误的区分。
- [ ] **4.4 验绿**。重跑 4.2，附加 `npm run test:cli`。零条无请求，少返不补齐，超返不写入额外关联。
- [ ] **4.5 提交**。按本节 Files 暂存，执行 `git commit -m "fix(yahoo): respect configured news limits"`。

### Task 5. 让探测识别静默缺失并验收（D1、D2）

**Files:** `scripts/yahoo-contracts.ts`、`scripts/provider-canary.ts`、`scripts/test-yahoo-correctness.ts`。工作流仍调用 `npm run canary:providers`。

**Interfaces:** 在无顶层网络操作的 `scripts/yahoo-contracts.ts` 导出 `assertRevenueCoverage(fields: FinancialField[]): void`、`assertIntradayParity(reference: IntradayBar[], actual: IntradayBar[]): void`、`assertNewsLimit(raw: unknown, limit: number): void`。保留原 check 汇总失败及退出码逻辑。

- [ ] **5.1 写独立断言回归**。`canary rejects partial data` 模拟非空利润表只剩净利、仅年报、原始新闻超量、缺页、重复时间戳、相同时间不同价格及空对照。补充合法零条新闻和完全一致的正例。

```ts
assert.throws(() => assertRevenueCoverage([netIncome, annualRevenue]), /quarterlyTotalRevenue/)
assert.throws(() => assertRevenueCoverage([netIncome]), /annualTotalRevenue/)
assert.throws(() => assertIntradayParity(reference, reference.slice(1)), /missing/)
assert.throws(() => assertIntradayParity([], []), /empty/)
assert.throws(() => assertNewsLimit({ news: Array(7).fill({}) }, 3), /newsCount/)
assert.doesNotThrow(() => assertNewsLimit({ news: [] }, 3))
```

- [ ] **5.2 验红**。运行 `npm run test:providers`，在临时空断言实现下确认漏行和超量用例失败。完成后替换空实现。
- [ ] **5.3 加固已有探测**。原三表、数值及非全零断言全部保留。在 `FUNDAMENTAL_TYPES` 增加 `quarterlyTotalRevenue`，年季均须出现有限 `Total Revenue` 且依据已知。输出各期记录数、最新期末和依据。原 `fetchYahooNews("AAPL", 3)` 检查保留并限制返回上限。另用项目 `httpJson` 直接请求 `/v1/finance/search?q=AAPL&newsCount=3`，检查原始 news 数组及上限。离线验证生产 URL，在线验证上游接受参数。
- [ ] **5.4 添加分钟对照**。固定运行开始时 UTC 日期 D，取 D−7 至 D−1 共七个完整 UTC 日，分别检查 1m 和 5m。用 `httpJson` 单次请求 `/v8/finance/chart/AAPL`，参数取相同 interval、period1、排他 period2、`includePrePost=false`。独立按原数组索引筛选窗内有限 close，与任务 1 函数输出逐时间比较。要求两侧非空、无重复、时间集合一致且 OHLCV 一致，差异记录周期、数量及第一个不匹配点。避免复用生产分页或清洗函数制作期望。保持现有 10 分钟超时，不把 Yahoo 异常归为 Investing 降级。
- [ ] **5.5 离线验收**。依次执行 `npm run typecheck`、`npm test`、`git diff --check`。全部退出 0。复查临时库连续两次同步，缺页、部分营收和新闻超限用例各自独立触发对应断言。
- [ ] **5.6 在线验收**。Node 22 在可达 Yahoo 的出口执行 `npm run canary:providers`。本机可沿用已核对的 `YAHOO_STOCK_MCP_PROXY_URL=http://127.0.0.1:17890`。记录时间、提交、出口类型、各项计数和退出码。AAPL 年季、三表、1m/5m、新闻及既有 Yahoo 检查必须通过。用 JPM、0700.HK 额外调用 `fetchYahooFundamentals` 与 `fetchYahooSummary`，按可匹配财年和币种对照年度营收，记录无可比期间的原因。代理受限或远端尚未跑时明确列为未验证。
- [ ] **5.7 提交与交接**。仅暂存本节 Files，执行 `git commit -m "test(canary): detect partial Yahoo data loss"`。交接记录区分本机验证和 GitHub 同一提交的结果。仅在有对应远端运行时核对实际日志。另列历史缺口核查清单，不写生产库。

## 上线与恢复边界

- 版本切换前保存 SQLite 一致性备份并验证可读。先在副本升级及复跑；失败时用原版本及对应备份验证恢复。避免旧写入器继续写入已标注的重述行。
- 对已有库按标的、周期和日期比较可取时间戳集合，按报表期间比较营收与依据。`--full` 不会自动突破盘中回溯窗口。新闻关联只能验证仍可获取的范围。重跑后记录补入、仍缺和已超窗的记录，禁止将缺口补零。
- 本计划结束时分别报告代码测试、隔离库、在线样本、远端 CI 和历史库状态。生产部署及历史回填另行执行。
