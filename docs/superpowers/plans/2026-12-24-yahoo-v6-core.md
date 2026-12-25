# Yahoo v6 核心采集与归档 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 按调用者选择的范围获取 Yahoo 数据，验证覆盖边界，实现预算续跑和无损低占用归档。

**Architecture:** 同一请求按范围拆为独立运行，共享受限取数队列。SQLite 保存提交清单、标准数据与修订，gzip 对象保存脱敏正文，叶子按需还原。CLI 和 stdio MCP 调用同一执行器。

**Tech Stack:** Node.js、TypeScript、node:sqlite、node:zlib、undici、Zod、tsx、node:test、MCP SDK。

**Spec:** [已确认的 Yahoo v6 设计](../specs/2026-12-24-yahoo-v6-design.md) · 设计初稿 `3169e9f` · v5 基线 `bc8fb15`

## Global Constraints

- Node 22（最低 22.13.0）和 24 均验收。基础 npm 安装无 Python 依赖。TypeScript 使用 NodeNext 和严格类型。已发布迁移 0001–0007 保持原校验和。
- 只用隔离目录、临时 HOME 和显式 SQLite 路径。禁用生产默认路径，旧库只读，禁用自动迁移和切换。禁止提交原始响应、数据库、凭据和机器路径。
- 仅匿名公开读请求，凭据先脱敏。MCP 禁止透传路径、任意 URL 和 SQL。仅来源、身份、时点均有依据的数据可进入相应研究路径。禁止自动进入 Alpha。
- 明确区分通过、受限、失败、未验证。父请求按必需项聚合，失败退出 1，暂停或受限退出 2，全部完成退出 0。诊断项不得掩盖完整性错误。
- 每步优先复用现有代码。测试代码块列出测试名及关键断言，变量由该步指定的真实模块或测试夹具产生。红灯须对应目标行为，环境和依赖错误不算红灯。

- MCP 切片 20 秒。增量复查间隔为仅元数据或受限 7 天、不支持 30 天。每 10 个可用槽至少 1 个给最老后台任务。全局和市场按 UTC 日结算，运行预算跨日累计。
- 基础存储同口径上限为 v5 的 25%。已测库 2,897,358,848 字节，对应 724,339,712 字节。分析副本、临时峰值分别报告，禁止通过漏采或移除必需索引达标。

## Review Focus

1. 只请求 AAPL 或指定一个榜单，报价地区及默认 US 不应暗中扩展任务。C1、C2。
2. 已交接租约的旧写者在 UTC 跨日后返回，不能覆盖新结果或重扣额度。C3、C4。
3. 页长变化、分区碰到相同值、缺值或成员跨区移动，不能假报完整。C6、C7。
4. 对象重用、相同抓取 ID 跨库、超大数字和空容器不能造成错误反查或游标串库。C10、C11。
5. 旧库有进行中任务或 WAL，新目标磁盘不足时仍能原样启动旧版。C12、C13。

---

## 文件地图与工作顺序

| 可交付范围 | 文件入口与边界 | 依赖 |
|---|---|---|
| C1–C5 请求、报告、租约、调度 | `src/services/yahoo-full.service.ts` 只编排，规则进同目录专用模块，持久化归 `src/storage/` | 先建立请求边界，再切换执行器 |
| C6–C9 目录、榜单、业务质量 | `src/services/yahoo-pages.ts` 处理分页，`src/providers/` 解析，`src/storage/yahoo-registry.ts` 保存证据 | 复用 C1–C5 |
| C10–C13 对象、读回、升级、恢复 | `src/storage/yahoo-full.ts` 负责提交，独立对象读写与导入器，`scripts/yahoo-verifier-*.ts` 独立对账 | 先切读路径再停止写叶子 |
| C14–C16 投影、终端与验收 | `src/services/sync.service.ts`、`src/cli.ts`、`src/mcp/server.ts`、交付与探测脚本 | C1–C13。基础版可单独验收 |
| [A1–A5 分析计划](2026-12-24-yahoo-v6-analytics.md) | `quant/src/stock_quant/` 及 `src/quant/` | C14 的只读清单契约和 C15 的终端接口稳定后接入，合并验收在 A5 |

**约定。** 下文 `Db` 是 `node:sqlite` 的 `DatabaseSync`，新增接口的数值时间戳为 UTC 毫秒，现有 ISO 字符串在边界处转换，`Capture`、`Manifest`、`YahooTask`、`Leaf` 来自 `src/providers/yahoo-contracts.ts`。新增测试用临时 SQLite 和可控时钟，测试夹具放在对应测试文件。网络单测清除 `YAHOO_STOCK_MCP_PROXY_URL`，显式阻止外联。每个新迁移同次更新 bootstrap 的版本、表数、校验和回滚测试，并运行 `npm run test:sqlite-bootstrap`，要求全部通过。任务提交前只暂存列明文件，检查 `git diff --cached --check`。

**执行顺序。** 在隔离工作树用锁文件执行 `npm ci`。记录原有 `npm run typecheck && npm run build && npm test && npm run verify:pack` 结果。在 v6 全部读写路径接通前只用临时库。不发布中间版本。每个里程碑用基础命令回归。新增脚本随行为进入 CI，禁止删除原有负例来取得绿灯。

在执行计划的 Bash 会话中定义以下函数，仅提交任务涉及的文件。先确认这些路径没有无关修改，有其他修改时先隔离到干净工作树。

```bash
commit_plan_task() {
  local message="$1"
  shift
  git add -- "$@" && git diff --cached --check -- "$@" && git commit -m "$message" -- "$@"
}
```

### Task C1: 冻结请求范围，切断报价自动派生市场

**Files:**
- Create: `src/services/yahoo-scopes.ts`
- Modify: `src/providers/yahoo-contracts.ts`、`src/providers/yahoo-catalog.ts`、`src/services/yahoo-full.service.ts`、`scripts/test-yahoo-full.ts`
- Test: `scripts/test-v6-scopes.ts`（新增）

**Interfaces:**
- Consumes: `validateManifest(value: unknown): Manifest`、`buildCatalogTasks(input: Manifest, nowMs?: number, seriesFor?: (symbol: string) => string[]): YahooTask[]`。
- Produces: `ScopePlan = {kind:"symbol"|"market"|"universe"|"screen"|"search"|"industry"|"sector"|"probe", key:string, manifest:Manifest, tasks:YahooTask[]}`，`planScopes(input:Manifest, nowMs:number): ScopePlan[]`，纯函数。

- [ ] **1. 写失败测试**　`symbol_and_screen_are_independent` 对 AAPL 的真实执行器回送 `region=US`，记录全部派生任务 `spawned`。另对仅指定 `day_gainers` 的请求取计划 `plans`。

```ts
assert.equal(spawned.some(t => t.scopeKey.startsWith("market:")), false)
assert.deepEqual(plans.flatMap(p => p.tasks.map(t => t.variant)), ["predefined:day_gainers:0"])
```

- [ ] **2. 验红**　`node --import tsx --test scripts/test-v6-scopes.ts` 应失败，现有报价会扩展地区任务。
- [ ] **3.** 在 `yahoo-scopes.ts` 按标的、地区、标的池、单榜、搜索、行业、板块、探测分别归一化和去重。地区仅为筛选参数时使用单项范围的地区属性，不能注入 `regions`。给 Manifest 增加 `probeMarkets?:string[]`、`depth?:0|1|2|3|4`、`priority?:number`、`datasets?:string[]`、`outputs?:("archive"|"standard"|"analytics")[]`、`from?:string`、`to?:string`，验证时间窗、资产适用性和互斥参数。
- [ ] **4.** 让 `planYahooFull` 和 `runYahooFull` 共用计划，删去 quote 分支构建地区任务的行为，保留显式市场目录。常规单股默认 full，策略只改深度。在 C15 前保留执行器的内部调用签名，最终删除旧入口。预演输出必需和诊断条目、静态下限、去重数、估算依据及动态上限未知标记，不创建文件或联网。按显式范围调整旧测试，覆盖首次调用无库和已有库两条路径。
- [ ] **5. 验绿**　`node --import tsx --test scripts/test-v6-scopes.ts && npm run typecheck` 全部通过。
- [ ] **6. 提交**　`commit_plan_task "feat(yahoo): isolate requested capture scopes" src/services/yahoo-scopes.ts src/providers/yahoo-contracts.ts src/providers/yahoo-catalog.ts src/services/yahoo-full.service.ts scripts/test-yahoo-full.ts scripts/test-v6-scopes.ts`

### Task C2: 独立子运行和可解释的验收状态

**Files:**
- Create: `db/sqlite/migrations/0008_yahoo_scopes.sql`、`src/storage/yahoo-scopes.ts`
- Modify: `src/storage/migrations.ts`、`src/storage/sqlite.ts`、`src/services/yahoo-scopes.ts`、`src/services/yahoo-full.service.ts`、`src/storage/yahoo-full.ts`、`scripts/test-sqlite-bootstrap.ts`
- Test: `scripts/test-v6-results.ts`（新增）

**Interfaces:**
- Consumes: `ScopePlan[]`、`createYahooRun`、`RunReport` 与原有 `yahoo_runs` 状态约束。
- Produces: `Outcome = "complete"|"limited"|"paused"|"failed"`，`Result = {id:string, status:Outcome, required:boolean, reasons:string[]}`，`settle(parts:Result[]):{status:Outcome,exitCode:0|1|2}`，`createGroup(plans:ScopePlan[], nowMs:number):Promise<{id:string,runIds:string[]}>`。

- [ ] **1. 写失败测试**　`independent_required_results` 构造个股完成、榜单失败、非必需探针受限、标准投影失败四项。`old` 为重启后读取的子报告。另在 0007 临时库尝试原地迁移，`assert.equal(versionAfterRejectedUpgrade.slice(0,4),"0007")`。

```ts
assert.equal(settle([stock, board]).exitCode, 1)
assert.equal(settle([stock, diagnostic]).exitCode, 0)
assert.equal(settle([stock, projection]).exitCode, 1)
assert.equal(old.status, "complete")
```

- [ ] **2. 验红**　`node --import tsx --test scripts/test-v6-results.ts` 应失败，全局任务统计无法保留子结果。
- [ ] **3.** 从 0008 起在迁移入口拒绝已有 v5 库原地升级，仅放行空库和 C12 验证的导入副本。启动检查不得先写再拒绝。在迁移和 `src/storage/yahoo-scopes.ts` 中保存父 ID、独立 runId、冻结版本、时窗、必需性、输出和逐项理由。复用原运行日志，另存新结果，禁止向旧 CHECK 写入新枚举。恢复只用冻结清单，父 ID 可恢复全部未完成子项，子 ID 只能恢复自身。
- [ ] **4.** 在 `settle` 中依次判定必需失败、暂停、受限、完成，拒绝空计划和必需业务无值的成功。未知适用性和已证明的上游边界受限，身份错误、未解释的关键丢失和损坏失败。采集、投影、分析分别结算。按设计 §3.1 区分必需、诊断、不适用。报告列未探测数、部分可读数据、最近完整版本、重试原因。
- [ ] **5. 验绿**　`node --import tsx --test scripts/test-v6-results.ts && npm run typecheck` 全部通过。
- [ ] **6. 提交**　`commit_plan_task "feat(yahoo): persist independent scope results" db/sqlite/migrations/0008_yahoo_scopes.sql src/storage/yahoo-scopes.ts src/storage/migrations.ts src/storage/sqlite.ts src/services/yahoo-scopes.ts src/services/yahoo-full.service.ts src/storage/yahoo-full.ts scripts/test-sqlite-bootstrap.ts scripts/test-v6-results.ts`

### Task C3: 共享取数与带代次的租约

**Files:**
- Create: `db/sqlite/migrations/0009_yahoo_work.sql`、`src/storage/yahoo-work.ts`
- Modify: `src/storage/yahoo-full.ts`、`src/services/yahoo-full.service.ts`、`scripts/test-sqlite-bootstrap.ts`
- Test: `scripts/test-v6-work.ts`（新增）

**Interfaces:**
- Consumes: `YahooTask`、`stableRequestKey`、C2 子运行、`withSqliteTransaction`。
- Produces: `Lease={key:string,owner:string,generation:number,expiresAt:number}`，`claim(db:Db,runId:string,task:YahooTask,nowMs:number):Lease|null`，`publish(db:Db,lease:Lease,capture:Capture,children:YahooTask[],nowMs:number):void`。

- [ ] **1. 写失败测试**　`fenced_publisher_and_cancelled_consumer` 两连接竞争同一请求，取消第一个订阅，接管过期租约，旧写者延迟返回。`stored` 从库中读出。

```ts
assert.ok(fresh.generation > old.generation)
assert.throws(() => publish(db,old,capture,[],now), /STALE_LEASE/)
assert.deepEqual([stored.published,stored.activeConsumers],[1,1])
```

- [ ] **2. 验红**　`node --import tsx --test scripts/test-v6-work.ts` 应失败，仅有 run 级所有权。
- [ ] **3.** 迁移保存唯一工作键、TTL、消费者引用、执行者 ID、代次和领取起止时间。工作键含权限范围、来源、地区、语言、数据集、规则版本、规范请求及固定时间窗。只复用新鲜且相同轮次的响应，订阅、不同权限和不同快照不共享。保留各消费者独立来源记录和取消语义。
- [ ] **4.** 将 `saveYahooCapture` 的事务内部分抽成同步函数，租约校验、元数据、子计划、消费者引用和任务进度原子提交。租约行关联抓取和运行，C4 追加尝试 ID，C10 先完成对象准备再调用 publish。网络操作在事务外，过期接管重查待办并递增代次。做崩溃后重复投递测试，验证每个消费者只发布一次，未完成任务可重领。
- [ ] **5. 验绿**　`node --import tsx --test scripts/test-v6-work.ts && npm run typecheck` 全部通过。
- [ ] **6. 提交**　`commit_plan_task "feat(yahoo): fence capture leases and share work" db/sqlite/migrations/0009_yahoo_work.sql src/storage/yahoo-work.ts src/storage/yahoo-full.ts src/services/yahoo-full.service.ts scripts/test-sqlite-bootstrap.ts scripts/test-v6-work.ts`

### Task C4: 按 UTC 日及运行累计预算

**Files:**
- Create: `db/sqlite/migrations/0010_yahoo_budgets.sql`、`src/storage/yahoo-budget.ts`
- Modify: `src/providers/yahoo-transport.ts`、`src/services/yahoo-full.service.ts`、`src/storage/yahoo-work.ts`、`src/storage/yahoo-full.ts`、`scripts/test-sqlite-bootstrap.ts`
- Test: `scripts/test-v6-budget.ts`（新增）

**Interfaces:**
- Consumes: C3 `Lease`、`publish`，现有鉴权、传输重试、`retryAt` 和暂停续跑。
- Produces: `reserve(db:Db,lease:Lease,host:string,nowMs:number):string` 返回尝试 ID，`extend(db:Db,attempt:string,bytes:number):boolean`，`settleAttempt(db:Db,attempt:string,stored:number,received:number):void`。

- [ ] **1. 写失败测试**　`midnight_crash_and_unknown_size` 在 23:59:59 UTC 两连接分配最后 100 字节，先预留 70，第二个再要 31，跨日恢复。沿用安全套件注入 429 和重定向。

```ts
assert.equal(extend(db,second,31),false)
assert.deepEqual([priorDay.stored,newDay.stored,run.stored],[70,0,70])
assert.equal(run.networkAttempts,2)
assert.equal(otherHost.blocked,false)
```

- [ ] **2. 验红**　`node --import tsx --test scripts/test-v6-budget.ts` 应失败，只有按 run 的累计数。
- [ ] **3.** 将已领但未发的预留和已发尝试分栏。只在能证明未发时释放请求次数。在 C3 的领取事务内为首个请求调用 `reserve`，后续每次发送前单独预扣。在预算账本按尝试 ID、发起日、市场、全局及运行记账。HTTP 发出前计次数，包括 cookie、crumb、重试、跳转、动态补抓和推送握手。只向执行者计费。按块申请额度，传输量单记，归档按脱敏未压缩字节结算。命中旧引用免扣，新的相同正文照扣。
- [ ] **4.** 用 `publish` 同事务结算成功尝试，失败、中断、过期尝试按 ID 幂等释放未使用预留，绝不退回已发次数。超额或磁盘保留线触发暂停，不写半个正文。429 在主机维度保留截止时间。验证跨日不重置运行和存储额度，重启可提额。
- [ ] **5. 验绿**　`node --import tsx --test scripts/test-v6-budget.ts && npm run typecheck` 全部通过。
- [ ] **6. 提交**　`commit_plan_task "feat(yahoo): enforce durable request and byte budgets" db/sqlite/migrations/0010_yahoo_budgets.sql src/storage/yahoo-budget.ts src/providers/yahoo-transport.ts src/services/yahoo-full.service.ts src/storage/yahoo-work.ts src/storage/yahoo-full.ts scripts/test-sqlite-bootstrap.ts scripts/test-v6-budget.ts`

### Task C5: 调度器、深度队列和订阅时限

**Files:**
- Create: `src/services/yahoo-scheduler.ts`
- Modify: `src/storage/yahoo-work.ts`、`src/services/yahoo-full.service.ts`、`src/providers/yahoo-stream.ts`
- Test: `scripts/test-v6-scheduler.ts`（新增）

**Interfaces:**
- Consumes: C1–C4 及 `captureYahooStreamWindow`。传入可注入毫秒时钟，测试不真实等待。
- Produces: `Job={id:string,market:string,layer:0|1|2|3|4,dueAt:number,priority:number,queuedAt:number,background:boolean,until?:number}`，`choose(jobs:Job[],slot:number,nowMs:number):Job|null`，`tick(nowMs:number,signal:AbortSignal):Promise<string|null>` 返回被调度 ID。

- [ ] **1. 写失败测试**　`oldest_background_survives_restart` 20 个可用槽中持续注入高优先级和两份后台工作，第 9 槽后重启。`bounded_stream` 注入断流和无价格。

```ts
assert.deepEqual([picked[9],picked[19]],["oldest","second"])
assert.equal(choose([expiredSubscription],21,now),null)
assert.equal(zeroFrames.verified,false)
```

- [ ] **2. 验红**　`node --import tsx --test scripts/test-v6-scheduler.ts` 应失败，没有持久调度槽计数。
- [ ] **3.** 使用 C3 队列持久化槽号、优先级、下次执行时间、L0–L4、日历版本和截止时间。按设计 §4 实现每日目录、收盘刷新、披露或模板变化、短窗口及显式续订。可用槽从 1 起算，逢十优先最老已到期后台，其余优先交互和近期将失效的数据。缺日历不推断收盘。
- [ ] **4.** 以 `tick` 统一 CLI、前台调度与 MCP 20 秒切片，切片超时或取消时保存续跑点。L4 无截止时间拒绝，记录实际连接、帧、零价格、缺口与剩余窗口。持续调度只接受显式市场和预算，server 启动不派工。
- [ ] **5. 验绿**　`node --import tsx --test scripts/test-v6-scheduler.ts && npm run typecheck` 全部通过。
- [ ] **6. 提交**　`commit_plan_task "feat(yahoo): schedule bounded market and symbol work" src/services/yahoo-scheduler.ts src/storage/yahoo-work.ts src/services/yahoo-full.service.ts src/providers/yahoo-stream.ts scripts/test-v6-scheduler.ts`

### Task C6: 解析预设规则并验证等价性

**Files:**
- Create: `src/providers/yahoo-criteria.ts`
- Modify: `src/providers/yahoo-catalog.ts`、`src/services/yahoo-pages.ts`、`scripts/test-yahoo-safety.ts`
- Test: `scripts/test-v6-criteria.ts`（新增）

**Interfaces:**
- Consumes: `YahooRequestSpec`、`YahooTask`，预设响应的 `rawCriteria` 和 `criteriaMeta`，设计 §5 的 OPR 样本。
- Produces: `Rule={quoteType:string,sortField:string,sortType:"ASC"|"DESC",filters:readonly [string,string,string|number][]}`，`parseRule(data:unknown):Rule|null`，`compareMembers(a:string[],b:string[],ordered:boolean):boolean`。

- [ ] **1. 写失败测试**　`opr_criteria_is_data` 测试 JSON 文本、结构体、未知运算、大小写、缺失值、恶意 URL 和并列排序。

```ts
assert.deepEqual(rule?.filters,[["dayvolume","gt",100],["open_interest","gt",500],["exchange","eq","OPR"]])
assert.equal(parseRule(unknownOperator),null)
assert.equal(compareMembers(["A","B"],["B","A"],true),false)
```

- [ ] **2. 验红**　`node --import tsx --test scripts/test-v6-criteria.ts` 应失败，预设路径还未提取规则。
- [ ] **3.** 在 `yahoo-criteria.ts` 只解析已验证的只读字段和 AND 比较，保存源版本、规则和排序，拒绝重复键歧义、矛盾元数据和未知语义。以内部常量重建已有 POST 路由，禁止执行脚本和透传 URL。保留允许的 GET 取证。
- [ ] **4.** 在 `yahoo-pages.ts` 对同地区和时间窗验证首段、边界、过滤行、并列值、总数及小样本完整集合。规则等价与排序等价分别记录。未通过时保留候选供交叉核对，不能进入正式成员集合或原榜。
- [ ] **5. 验绿**　`node --import tsx --test scripts/test-v6-criteria.ts && npm run typecheck` 全部通过。
- [ ] **6. 提交**　`commit_plan_task "feat(yahoo): validate predefined screener criteria" src/providers/yahoo-criteria.ts src/providers/yahoo-catalog.ts src/services/yahoo-pages.ts scripts/test-yahoo-safety.ts scripts/test-v6-criteria.ts`

### Task C7: 递归分区、去重和独立排名证据

**Files:**
- Create: `src/services/yahoo-partitions.ts`
- Modify: `src/services/yahoo-pages.ts`、`src/services/yahoo-full.service.ts`、`scripts/yahoo-verifier-business.ts`
- Test: `scripts/test-v6-partitions.ts`（新增）

**Interfaces:**
- Consumes: C6 `Rule`、`screenPage(runId,task,data)` 与 C4 额度，复用现有自定义地区分区。
- Produces: `split(rule:Rule,field:string,pivot:number):Rule[]`，`ScreenProof={round:number,rawUnique:number,total:number|null,matched:number,memberComplete:boolean,rankComplete:boolean,gaps:string[]}`，`proveScreen(db:Db,runId:string,scope:string,round:number):ScreenProof`。

- [ ] **1. 写失败测试**　`clamp_drift_and_ties` 构造 21,928 个 ID，GET start=10000 分别回 9750、9900，再模拟 21,927→21,926 漂移。另用固定可分区响应，包括相同值、缺失值、跨区移动与同数换人。

```ts
assert.deepEqual([proof.rawUnique,proof.matched,proof.memberComplete,proof.rankComplete],[10000,21928,true,false])
assert.equal(moved.memberComplete,false)
assert.equal(drift.round,2)
assert.equal(drift.rankComplete,false)
```

- [ ] **2. 验红**　`node --import tsx --test scripts/test-v6-partitions.ts` 应失败，GET 触顶只能重试。
- [ ] **3.** 首轮预计超 10,000 就安排 C6 等价性验证。对合法 POST 按到期日、行权价、成交量等已验证维度依次尝试，分为小于、大于等于和缺失三支（缺失谓词未获验证时保留缺口），保留原比较严格性。候选维度无区分度则换维度，预算不足暂停，深度上限默认 16 或无进展记录缺口。任务键包含规则、分区路径和轮次。
- [ ] **4.** 重读各分区边界和总数，核对稳定身份、并集、重复、变化和排序。只允许一次新轮重试。限制、漂移和未知分母分别列出。跨源只增补匹配成员，原名次仅来自该轮原页。更新独立业务验收器，必须识别误报完整、丢分区和将跨轮数据拼成榜单的损坏样本。
- [ ] **5. 验绿**　`node --import tsx --test scripts/test-v6-partitions.ts && npm run typecheck` 全部通过。
- [ ] **6. 提交**　`commit_plan_task "feat(yahoo): verify partition coverage separately from ranks" src/services/yahoo-partitions.ts src/services/yahoo-pages.ts src/services/yahoo-full.service.ts scripts/yahoo-verifier-business.ts scripts/test-v6-partitions.ts`

### Task C8: 冻结市场目录和成员身份

**Files:**
- Create: `db/sqlite/migrations/0011_yahoo_members.sql`、`src/storage/yahoo-members.ts`
- Modify: `src/services/yahoo-full.service.ts`、`src/services/yahoo-scheduler.ts`、`scripts/test-sqlite-bootstrap.ts`
- Test: `scripts/test-v6-members.ts`（新增）

**Interfaces:**
- Consumes: C7 `ScreenProof`、C5 `Job`、C1 的 `universe` 范围。
- Produces: `Member={id:string,symbol:string,market:string,exchange:string,asset:string,firstSeen:number,validUntil:number|null}`，`freezeMembers(db:Db,runId:string,proof:ScreenProof,rows:Member[]):string` 返回不可变版本 ID。

- [ ] **1. 写失败测试**　`universe_freezes_before_fanout` 在 US、HK、JP 覆盖同代码异市场、改名、缺席、ETF 混入、目录不全、封版后新增和单次执行。

```ts
assert.equal(new Set(idsForSameTicker).size,2)
assert.deepEqual(frozen.equities,["A","B"])
assert.equal(frozen.includesLateArrival,false)
assert.equal(beforeLastL1.status,"paused")
assert.equal(partialDirectory.status,"limited")
```

- [ ] **2. 验红**　`node --import tsx --test scripts/test-v6-members.ts` 应失败，现有 symbol-seed 立即展开成员。
- [ ] **3.** 迁移保存成员来源、观测轮、有效区间、证据版本和候选身份。L0 仅认地区 EQUITY，按市场、交易所、资产和有效日期匹配，不能从一次缺席推断退市。覆盖分母为 Yahoo 当轮可核验集合，未知保持 null。
- [ ] **4.** 用冻结目录替换即时扇出。每个已验证成员独立入队，缺口版不可转正。默认等 L1，L2/L3 进入持久后台，显式深度按指定层等待，L4 仅限订阅。标的池不扩展用户自选。跨来源保留发现时间，下轮才接收新增。
- [ ] **5. 验绿**　`node --import tsx --test scripts/test-v6-members.ts && npm run typecheck` 全部通过。
- [ ] **6. 提交**　`commit_plan_task "feat(yahoo): freeze market membership before scheduling" db/sqlite/migrations/0011_yahoo_members.sql src/storage/yahoo-members.ts src/services/yahoo-full.service.ts src/services/yahoo-scheduler.ts scripts/test-sqlite-bootstrap.ts scripts/test-v6-members.ts`

### Task C9: 区分业务观测、修订、时效和可用时间

**Files:**
- Create: `db/sqlite/migrations/0012_yahoo_versions.sql`、`src/services/yahoo-quality.ts`
- Modify: `src/providers/yahoo-observations.ts`、`src/services/yahoo-validation.ts`、`src/services/yahoo-backfill.ts`、`src/storage/yahoo-registry.ts`、`scripts/test-sqlite-bootstrap.ts`
- Test: `scripts/test-v6-quality.ts`（新增）

**Interfaces:**
- Consumes: `readSeriesPage`、`recordSeries`、`keysDue`、冻结字段映射和市场日历。
- Produces: `Version={id:string,key:string,observedAt:number,availableAt:number|null,revision:string|null,value:string|null,flags:string[]}`，`selectVersion(rows:Version[],asOf:number,strict:boolean):Version|null`，`freshness(latest:number|null,expected:number|null):"fresh"|"stale"|"unknown"`。

- [ ] **1. 写失败测试**　`revision_without_hindsight` 使用 JPM、BRK-B、旧 TTM 与乱序新版。`bad_close_rejects_page` 测合法 null、等长畸形数组、越窗尾点、币种冲突、EQT07 与 EQ2CG。

```ts
assert.equal(selectVersion(revised,beforeChange,true)?.id,"original")
assert.equal(selectVersion(unverifiedOnly,now,true),null)
assert.equal(freshness(Date.UTC(1993,8,30),Date.UTC(2025,0,1)),"stale")
assert.equal(freshness(Date.UTC(1993,8,30),null),"unknown")
assert.equal(malformed.status,"failed")
```

- [ ] **2. 验红**　`node --import tsx --test scripts/test-v6-quality.ts` 应失败，缺少时点选择与整页错误信号。
- [ ] **3.** 在 `yahoo-quality.ts` 区分业务期末、事件、披露、观测、可用、入库时间。键含身份、路径、字段、期间、单位、币种、口径和调整方式。冲突隔离，修订按来源版本排序。同值追加来源，跨轮未标明修订的新值按首次确认时间只更新观测视图。严格查询排除未知、未来和未确认修订。拒绝畸形非空行情及未完成周期的正式发布。
- [ ] **4.** 将版本和质量写入 C3 提交事务。保留 EQ2CG 补充披露、EQT07 总营收与模板歧义隔离。测试增量 7/30 天边界、早于最老记录一秒的逐键回填、TTM 与股本例外、模板中途增键及进程重启后不丢计划。覆盖率分开统计请求、元数据、有限值、时效、历史深度和未知分母。
- [ ] **5. 验绿**　`node --import tsx --test scripts/test-v6-quality.ts && npm run typecheck` 全部通过。
- [ ] **6. 提交**　`commit_plan_task "feat(yahoo): track availability and revision evidence" db/sqlite/migrations/0012_yahoo_versions.sql src/services/yahoo-quality.ts src/providers/yahoo-observations.ts src/services/yahoo-validation.ts src/services/yahoo-backfill.ts src/storage/yahoo-registry.ts scripts/test-sqlite-bootstrap.ts scripts/test-v6-quality.ts`

### Task C10: 内容寻址的压缩对象和无损读取

**Files:**
- Create: `db/sqlite/migrations/0013_yahoo_objects.sql`、`src/storage/yahoo-objects.ts`
- Modify: `src/storage/yahoo-full.ts`、`src/services/yahoo-pages.ts`、`src/services/yahoo-validation.ts`、`scripts/test-sqlite-bootstrap.ts`
- Test: `scripts/test-v6-objects.ts`（新增）

**Interfaces:**
- Consumes: 脱敏后的 `Capture`、`parseJsonExact`、`readJsonPointer`。用库 ID 绑定独立私有目录。
- Produces: `ObjectRef={digest:string,bytes:number,kind:"body"|"empty"|"evidence"|"error"}`，`stageObject(root:string,c:Capture):Promise<ObjectRef>`，`readBody(db:Db,runId:string,captureId:string):Promise<Buffer>`。

- [ ] **1. 写失败测试**　`one_object_two_refs` 输入相同脱敏正文、空正文、网络错误及仅保留摘要的发现页。在目标文件发布后、事务开始前注入崩溃。

```ts
assert.deepEqual([objectCount,captureCount],[1,2])
assert.deepEqual(await readBody(db,id,c.id),Buffer.from(c.bodyText))
assert.equal(script.kind,"evidence")
await assert.rejects(readBody(db,id,corruptId),/DIGEST|CORRUPT/)
```

- [ ] **2. 验红**　`node --import tsx --test scripts/test-v6-objects.ts` 应失败，缺少独立对象及摘要校验。
- [ ] **3.** 0013 增加正文对象和提交序号，保留旧叶子表至 C11。以未压缩脱敏字节摘要寻址。先在库内同文件系统临时写 gzip，校验长度与摘要、刷盘、原子发布并保护并发同摘要写入。禁止跨库引用、路径穿越和符号链接逃逸。事务内只登记已发布对象、每次独立请求元数据、叶子数及单调提交序号，发现脚本不落正文。
- [ ] **4.** 先把 payload、报价校验、搜索去重、筛选分页及业务重读移到 `readBody`。区分 `yahoo_tasks.body_text` 请求和 `yahoo_captures.body_text` 响应。导入时才读 v5 内联正文，v6 缺失对象必须报错。此步仍保留叶子写入供 C11 对照。
- [ ] **5. 验绿**　`node --import tsx --test scripts/test-v6-objects.ts && npm run typecheck` 全部通过。
- [ ] **6. 提交**　`commit_plan_task "feat(storage): publish immutable redacted response objects" db/sqlite/migrations/0013_yahoo_objects.sql src/storage/yahoo-objects.ts src/storage/yahoo-full.ts src/services/yahoo-pages.ts src/services/yahoo-validation.ts scripts/test-sqlite-bootstrap.ts scripts/test-v6-objects.ts`

### Task C11: 稳定游标与停止永久叶子展开

**Files:**
- Create: `src/storage/yahoo-history.ts`、`db/sqlite/migrations/0014_retire_yahoo_leaves.sql`
- Modify: `scripts/test-sqlite-bootstrap.ts`、`src/storage/yahoo-full.ts`、`src/storage/yahoo-registry.ts`、`src/mcp/server.ts`、`scripts/verify-yahoo-full.ts`、`scripts/yahoo-verifier-archive.ts`、`scripts/yahoo-verifier-series.ts`、`scripts/test-yahoo-verifier.ts`、`scripts/test-yahoo-storage-guards.ts`
- Test: `scripts/test-v6-history.ts`（新增）

**Interfaces:**
- Consumes: C10 `readBody`、`LeafQuery`、`LeafRow`、`queryYahooSeries` 与归档验收器。
- Produces: `scanLeaves(q:LeafQuery,bytes:number,deadlineMs:number):Promise<{rows:LeafRow[],nextCursor:string|null,scannedBytes:number}>`，`readYahooPayload` 按解压后字节偏移。

- [ ] **1. 写失败测试**　`cursor_survives_append_not_cross_library` 初页后插入排序更早的抓取，换库复用 ID。对照大整数、空容器、布尔、null、转义键、UTF-8 跨块和未命中扫描。

```ts
assert.deepEqual(all.map(x=>x.text),["9007199254740993",null,null,"false",null])
assert.ok(emptyPage.nextCursor && !emptyPage.rows.length)
await assert.rejects(scanLeaves(otherLibraryQuery,4096,deadline),/CURSOR/)
assert.equal(leafTablesAndIndexes.length,0)
assert.deepEqual(actualPointers,expectedPointers)
```

- [ ] **2. 验红**　`node --import tsx --test scripts/test-v6-history.ts` 应失败，仍写入永久叶子且旧查询依赖叶子表。
- [ ] **3.** 实现按 capture ID 与指针稳定排序、500 行分页，绑定库 ID、run、版本上界、筛选和位置。预算耗尽返回进度，即使未命中也可续查。大对象分片保证前进。对四种 series 视图使用固定快照，不让并发映射变化污染后页。旧 offset 不能绕过上界。
- [ ] **4.** 替换所有实时叶子统计为提交时计数，停止写 `yahoo_leaves`，0014 仅在新库或已完成对账的导入暂存副本中删除该表，随表移除两个显式索引和主键自动索引。禁用缓存也能读回。改写验收器，独立解压并重建每个叶子，按稳定序与 stdio MCP 逐项比对，业务与序列审计使用独立读取的正文。替换原直接篡改叶子表的负例为错误计数、缺对象、坏指针和分页遗漏。
- [ ] **5. 验绿**　`node --import tsx --test scripts/test-v6-history.ts && npm run typecheck` 全部通过。
- [ ] **6. 提交**　`commit_plan_task "feat(storage): reconstruct exact history with bounded scans" src/storage/yahoo-history.ts db/sqlite/migrations/0014_retire_yahoo_leaves.sql scripts/test-sqlite-bootstrap.ts src/storage/yahoo-full.ts src/storage/yahoo-registry.ts src/mcp/server.ts scripts/verify-yahoo-full.ts scripts/yahoo-verifier-archive.ts scripts/yahoo-verifier-series.ts scripts/test-yahoo-verifier.ts scripts/test-yahoo-storage-guards.ts scripts/test-v6-history.ts`

### Task C12: 从 v5 离线导入，失败可回退

**Files:**
- Create: `src/storage/yahoo-import.ts`
- Modify: `src/storage/migrations.ts`、`src/storage/sqlite.ts`、`src/cli.ts`、`scripts/test-sqlite-bootstrap.ts`
- Test: `scripts/test-v6-import.ts`（新增）

**Interfaces:**
- Consumes: 原目录只读的一致 SQLite 快照、C10 对象、C11 逐项验证、`applySqliteMigrations`。
- Produces: `importV5(source:string,target:string,dryRun:boolean):Promise<{files:number,captures:number,leaves:number,sealed:boolean}>`。CLI `db:import-yahoo --source <file> --target <dir> [--dry-run]`。

- [ ] **1. 写失败测试**　`v5_roundtrip_with_wal` 构造含待办、隔离营收、脚本、WAL 已提交帧的 0007 库，记录源摘要。覆盖移动源、非空目标、同路径、磁盘不足、坏校验和及断电。

```ts
assert.equal(afterSourceDigest,beforeSourceDigest)
assert.equal(imported.sealed,true)
assert.equal(resumableLegacyRuns,0)
assert.equal(failedTargetPublished,false)
```

- [ ] **2. 验红**　`node --import tsx --test scripts/test-v6-import.ts` 应失败，没有副本导入路径。
- [ ] **3.** 先检测旧库，禁止常规启动、`db:migrate` 或隐式 bootstrap 在原库执行 v6 迁移。复制一致性快照并验证 WAL 和 0001–0007。预演不写目标，估算临时、最终和回滚空间。先在新暂存目录仅迁移到 0013，转换正文并对照一致快照逐值核验。通过后才应用 0014 及之后的迁移，保存旧运行状态、标的、常规表、隔离值、观察、请求和映射，封存未完成任务。
- [ ] **4.** 移除目标副本内多余内联正文并收缩副本，校验原始字节、摘要、逐项叶子、业务行及外键。发现页只比对保留证据。成功才原子发布新目录和库 ID。不改任何外部配置。中止时保留未发布状态，旧程序仍可打开原库。
- [ ] **5. 验绿**　`node --import tsx --test scripts/test-v6-import.ts && npm run typecheck` 全部通过。
- [ ] **6. 提交**　`commit_plan_task "feat(storage): import v5 archives into isolated v6 roots" src/storage/yahoo-import.ts src/storage/migrations.ts src/storage/sqlite.ts src/cli.ts scripts/test-sqlite-bootstrap.ts scripts/test-v6-import.ts`

### Task C13: 固定版本备份与容量回收

**Files:**
- Create: `src/storage/yahoo-maintenance.ts`
- Modify: `src/storage/yahoo-objects.ts`、`src/storage/yahoo-budget.ts`、`src/cli.ts`
- Test: `scripts/test-v6-recovery.ts`（新增）

**Interfaces:**
- Consumes: C10 文件引用、C12 完整性校验、C3 租约，后续 A2 注册分析文件。
- Produces: `backup(root:string,target:string):Promise<string>` 返回清单摘要，`restore(backupDir:string,target:string):Promise<void>`，`sweep(root:string,nowMs:number):Promise<string[]>` 返回淘汰路径。

- [ ] **1. 写失败测试**　`reader_pins_manifest` 读者固定旧版后发布新版并回收。`interrupted_backup` 截断对象、磁盘不足、切换时中断，再离线恢复全部数据。

```ts
assert.equal(removed.includes(pinnedFile),false)
assert.equal(removed.includes(expiredOrphan),true)
assert.equal(restoredDigest,originalDigest)
assert.equal(recoveryBudgetPreserved,true)
```

- [ ] **2. 验红**　`node --import tsx --test scripts/test-v6-recovery.ts` 应失败，单独复制 DB 无法还原归档。
- [ ] **3.** 实现 CLI `db:backup-yahoo` 和 `db:restore-yahoo`，仅接收本地受信任路径。固定一致快照，备份 SQLite、对象、分析分区及清单，校验后恢复到空目录。读者、写租约、研究快照和在途备份均持有版本引用。
- [ ] **4.** 回收只处理可重建缓存和二次核验过期、无引用且超宽限期的临时或孤儿文件。禁止自动删除已引用历史。列出主库、WAL、对象、缓存、分析副本、暂存峰值和保留线，磁盘不足时优先保存恢复位置。
- [ ] **5. 验绿**　`node --import tsx --test scripts/test-v6-recovery.ts && npm run typecheck` 全部通过。
- [ ] **6. 提交**　`commit_plan_task "feat(storage): back up and recover pinned data generations" src/storage/yahoo-maintenance.ts src/storage/yahoo-objects.ts src/storage/yahoo-budget.ts src/cli.ts scripts/test-v6-recovery.ts`

### Task C14: 标准业务投影与分析输入清单

**Files:**
- Create: `src/services/yahoo-project.ts`、`src/storage/yahoo-input.ts`、`db/sqlite/migrations/0015_yahoo_inputs.sql`
- Modify: `scripts/test-sqlite-bootstrap.ts`、`src/services/yahoo-sync-mode.ts`、`src/services/sync.service.ts`、`src/services/query.service.ts`、`src/providers/yahoo.ts`、`src/quant/local-data.ts`、`scripts/test-sqlite-sync-e2e.ts`
- Test: `scripts/test-v6-projection.ts`（新增）

**Interfaces:**
- Consumes: C9 `Version`、C10 `readBody`、C2 `Result`，已有 `saveFinancials`、`saveYahooOptionsSnapshot` 等写入函数。
- Produces: `project(runId:string,scopeId:string):Promise<Result>`，`freezeInput(db:Db,runIds:string[]):InputManifest`。在 `yahoo-input.ts` 导出 `InputManifest={id:string,libraryId:string,through:number,schema:1,runIds:string[],calendarVersion:string,parserVersion:string,mappingVersion:string,objects:{captureId:string,runId:string,digest:string,seq:number,dataset:string}[]}`。

- [ ] **1. 写失败测试**　`project_without_second_fetch` 冻结采集后禁用 Yahoo 网络，重建两次并注入投影写失败。用不同 Investing 优先级及伪造历史修订重试。

```ts
assert.equal(yahooRequestsAfterCapture,0)
assert.deepEqual(firstRows,replayedRows)
assert.equal(archive.status,"complete")
assert.equal(requiredProjection.exitCode,1)
assert.equal(input.through,committedMaxSeq)
```

- [ ] **2. 验红**　`node --import tsx --test scripts/test-v6-projection.ts` 应失败，旧兼容路径会再次调用 syncOne 或跳过预算运行。
- [ ] **3.** 在 `yahoo-project.ts` 从已提交响应投影报价、日线和分钟线、资料、财报、比率、分红、预期、事件、新闻、持有人及完整期权链。抽出 `syncOne` 的解析与落库职责，去掉 `syncCompatibility` 的无预算二次抓取。缺失 Yahoo 输入只能新增受预算任务。保留 Investing 独立来源与优先级、普通表幂等、未验证值隔离、缺口及最后完整版本。
- [ ] **4.** 用 0015 建立清单头、按清单 ID 和提交序号索引的对象及行引用表。按库、固定范围和数据集分别维护提交上界，禁止用子集清单推进全库进度。在 `yahoo-input.ts` 冻结清单及对应版本的成员、标的、质量、修订与标准化记录引用。以库 ID、提交上界、版本、排序后引用生成确定性 ID，排除未提交和仅留摘要的正文，保存缺口。所有输入可按固定上界复核，不能在导出时读取可变最新投影。
- [ ] **5. 验绿**　`node --import tsx --test scripts/test-v6-projection.ts && npm run typecheck` 全部通过。
- [ ] **6. 提交**　`commit_plan_task "feat(yahoo): project standard tables from archived inputs" src/services/yahoo-project.ts src/storage/yahoo-input.ts db/sqlite/migrations/0015_yahoo_inputs.sql scripts/test-sqlite-bootstrap.ts src/services/yahoo-sync-mode.ts src/services/sync.service.ts src/services/query.service.ts src/providers/yahoo.ts src/quant/local-data.ts scripts/test-sqlite-sync-e2e.ts scripts/test-v6-projection.ts`

### Task C15: CLI 与 MCP 统一执行和诊断

**Files:**
- Create: `src/services/yahoo-command.ts`
- Modify: `src/cli.ts`、`src/mcp/server.ts`、`src/config.ts`、`scripts/test-cli.ts`、`scripts/test-mcp.ts`、`scripts/yahoo-template-canary.ts`、`scripts/provider-canary.ts`、`scripts/test-yahoo-full.ts`、`scripts/test-yahoo-repair.ts`、`scripts/test-yahoo-registry.ts`、`scripts/verify-pack.mjs`、`package.json`
- Test: `scripts/test-v6-entry.ts`（新增）

**Interfaces:**
- Consumes: C1–C14、`RunYahooOptions`、C2 `Result`，实际 stdio 客户端和 CLI 子进程。
- Produces: `execute(input:Manifest|{resume:string},opts:RunYahooOptions):Promise<{id:string,parts:Result[],status:Outcome,exitCode:0|1|2}>`，`sync_yahoo` 与 CLI 共用，探测独立输出诊断。

- [ ] **1. 写失败测试**　`same_manifest_same_contract` 对照 CLI、打包后的 MCP、`sync_stock` 与无库预演。注入暂停、预算和探测场景，检查未知输入和已有查询不会启动抓取。

```ts
assert.deepEqual(cli.parts.map(p=>p.status),mcp.parts.map(p=>p.status))
assert.equal(probe.businessWrites,0)
assert.equal(dryRun.createdFiles,0)
assert.equal(resumed.id,paused.id)
```

- [ ] **2. 验红**　`node --import tsx --test scripts/test-v6-entry.ts` 应失败，缺少统一范围及输出契约。
- [ ] **3.** 在 `yahoo-command.ts` 串联冻结、预算、投影和聚合。按设计 §3 接入 `sync --symbol`、`--market`、`--universe`、`--manifest`、`probe --market` 和前台 `schedule --manifest`。`sync_stock` 单股标准投影，`sync_yahoo` 默认纯归档，组合运行输出子 ID。只允许续跑修改预算，不允许改选择条件。探测目录、可用窗口、模板与已知有值键写独立诊断。
- [ ] **4.** 更新所有 Yahoo 读取工具、模式说明和报告，输出来源、版本、时间、缺口、最新与上次完整状态。预留分析能力不可用的明确错误和预检。打包检查加入迁移、模板、运行文件，逐一调整旧测试依赖的 0007、叶子、全局状态与命令契约。`npm test` 增加 `test:v6`，用显式文件清单运行 C1–C15，保留原回归。
- [ ] **5. 验绿**　`node --import tsx --test scripts/test-v6-entry.ts && npm run build && npm test && npm run verify:pack` 全部通过。
- [ ] **6. 提交**　`commit_plan_task "feat(mcp): expose scope-aware capture and diagnostics" src/services/yahoo-command.ts src/cli.ts src/mcp/server.ts src/config.ts scripts/test-cli.ts scripts/test-mcp.ts scripts/yahoo-template-canary.ts scripts/provider-canary.ts scripts/test-yahoo-full.ts scripts/test-yahoo-repair.ts scripts/test-yahoo-registry.ts scripts/verify-pack.mjs package.json scripts/test-v6-entry.ts`

### Task C16: 面对冻结归档和真实市场的独立验收

**Files:**
- Create: `scripts/verify-yahoo-v6.ts`
- Modify: `scripts/verify-yahoo-matrix.ts`、`scripts/verify-yahoo-full.ts`、`.github/workflows/ci.yml`、`.github/workflows/provider-canary.yml`、`package.json`、`README.md`、`README.zh-CN.md`、`docs/USAGE.md`、`docs/USAGE.zh-CN.md`、`docs/REFERENCE.md`、`docs/REFERENCE.zh-CN.md`、`skills/stock-data-setup/SKILL.md`、`plugins/yahoo-stock-mcp/skills/stock-data-setup/SKILL.md`
- Test: `scripts/test-v6-acceptance.ts`（新增）

**Interfaces:**
- Consumes: C12 导入器、C15 打包程序、独立验收器和临时数据库。
- Produces: `verifyV6(args:string[]):Promise<number>`，CLI 脚本提供 `--source`、`--target`、`--live`、`--max-requests`、`--max-bytes`、`--output`，输出分范围证据及各项状态。

- [ ] **1. 写失败测试**　`no_false_green` 在小型冻结库中伪造少一页、错误摘要、投影错值、排名混轮、超过空间阈值，以及无在线验证记录。

```ts
assert.equal(damaged.exitCode,1)
assert.equal(oversize.exitCode,1)
assert.equal(noNetwork.live,"unverified")
assert.equal(repeatedTopPage.rankComplete,false)
```

- [ ] **2. 验红**　`node --import tsx --test scripts/test-v6-acceptance.ts` 应失败，旧验收器仅理解 v5 单库布局。
- [ ] **3.** 在 `verify-yahoo-v6.ts` 实现下列验收矩阵，用独立原文解释器对比实际打包的 stdio MCP。输出摘要和缺口，历史原本失败的任务按“状态保真”对照，不改判成功。把新增测试注册到 `test:v6`。
- [ ] **4.** 更新中英文命令、工具、环境配置、旧库备份与回退示例、技能镜像。CI 同时测 Node 22 和 24，离线套件去掉代理，定时探测继续分开。全市场深度验收仅显式隔离运行。
- [ ] **5. 验绿**　`node --import tsx --test scripts/test-v6-acceptance.ts && npm run build && npm test && npm run verify:pack` 全部通过。另逐行执行下表，在线未验证须单独报告。
- [ ] **6. 提交**　`commit_plan_task "test(yahoo): verify v6 archive fidelity and market coverage" scripts/verify-yahoo-v6.ts scripts/verify-yahoo-matrix.ts scripts/verify-yahoo-full.ts .github/workflows/ci.yml .github/workflows/provider-canary.yml package.json README.md README.zh-CN.md docs/USAGE.md docs/USAGE.zh-CN.md docs/REFERENCE.md docs/REFERENCE.zh-CN.md skills/stock-data-setup/SKILL.md plugins/yahoo-stock-mcp/skills/stock-data-setup/SKILL.md scripts/test-v6-acceptance.ts`

## C16 验收矩阵与交接

以下命令用于实现完成后的隔离验收。先在两套 Node 环境分别运行基础回归。使用没有 Python 的基础安装做打包验证。每套环境使用新的 LAB，V5_ARCHIVE 指向含一致 WAL 状态的离线测试副本，不能指向日常库。验收器从目标目录构造数据库和对象路径，并显式传给子进程，拒绝重复使用源库目录、非空目标和缺少预算的在线调用。

```bash
export LAB="$(mktemp -d)"
mkdir -p "$LAB/home" "$LAB/tmp"
export HOME="$LAB/home" TMPDIR="$LAB/tmp" YAHOO_STOCK_MCP_SQLITE_PATH="$LAB/check.db"
unset YAHOO_STOCK_MCP_PROXY_URL
node --version
npm ci && npm run typecheck && npm run build && npm test && npm run verify:pack
test -f "${V5_ARCHIVE:?provide a frozen v5 test database}" &&
  node --import tsx scripts/verify-yahoo-v6.ts --source "$V5_ARCHIVE" \
    --target "$LAB/v6" --output "$LAB/frozen.json"
```

- [ ] **冻结输入。** 原参考运行见设计 §1。对账 1,319 个响应，其中 1,280 个非空正文、1,111 个不同摘要、39 个仅留证据。按请求比状态、字节、来源和摘要，逐项比 4,511,252 个叶子的路径、类型、精确文本及 4 种序列视图。通过本地 npm 包启动 stdio MCP，检查分页首尾、空命中续页、写入期间游标和错误游标。原榜失败保留，AAPL 21 个到期日与 2,746 份合约单列。其他等价冻结输入先生成独立基准，禁止套用上述数值。
- [ ] **成本。** 在相同 checkpoint 状态统计主文件（含索引）和 gzip 对象之和，要求不超过原主文件的 25%。另报 WAL、缓存、分析分区、暂存峰值及取消自动派生带来的独立差额。记录新进程初读和同进程重复读取各页耗时、全回放时间、峰值 RSS 和每页扫描字节。禁止清理宿主缓存。用超单页大对象验证可暂停、无重复、无跳行。
- [ ] **故障。** 对照 C2–C5、C10–C14 注入表，确认每个中断点仅发布一次，失效读缓存、损坏对象、重启后重领、跨市场 429 和空间不足均有独立证据。旧版程序仍可打开原副本，恢复的新副本重新执行逐项对账。
- [ ] **真实在线。** 单独运行以下有界探测。示例额度为整次验收的硬上限，字节指脱敏未压缩归档量。按市场和标的拆分并记录实际扣费，额度不足按 2 退出，记录可恢复 ID，不自动扩大预算。

```bash
node --import tsx scripts/verify-yahoo-v6.ts --live --target "$LAB/live" \
  --max-requests 5000 --max-bytes 1073741824 --output "$LAB/online.json"
```

| 在线项目 | 必须留存的证据 |
|---|---|
| 目录与榜单 | US、HK、JP 各自的 EQUITY 分区、分母、重复、未解析和 L1 进度。预设 GET 与自定义查询按 C6、C7 比较。列出超过原榜前 10,000 个去重成员的新增可验证 ID 数、证据和缺口。没有新增时明确写覆盖提升未达成。成员、原榜和排名分别判定 |
| 财报与股本 | JPM、BRK-B、0700.HK、7203.T、BABA、PLD、MSFT、AAPL 逐项比较两窗口模板和股本，历史参考为每股 3,559 候选键，合计 30,036 条、早期新增 4,456 条。另核对 AAPL、MSFT、JPM、BRK-B、0700.HK 的 997 核心键及历史有值清单。记录模板变更、有值退化、最早及最近期、JPM 和 BRK-B 的 EQT07 年季营收。旧计数不充当实时真值 |
| 标的与对照 | AAPL 穷举全到期日，无自动地区抓取。美港分钟窗口分别对照，不跨粒度填充。对 AAPL、0700.HK、BTC-USD 分别做限时推送，记录断流、有效价格与零帧。实测无有效帧则正例未验证。下载、6M、9M、额外 trailing 探针分列。Yahoo 和 Investing 的 canary 结果分开 |
| 协议与恢复 | 实测单标的、显式单榜、组合调用、预演、暂停与同 ID 续跑。核对 CLI 和 stdio MCP 对同一运行返回的状态、缺口、费用与版本。模拟必需投影失败，禁网重建，确认没有第二轮抓取 |

- [ ] **交付判定。** 归档等价、协议、空间或正确性失败不得发布通过结论。在线缺证据单列未验证，已证实的上游边界只判相应项目受限。记录 commit、环境、时间、预算、命令退出码及脱敏报告。以 C14 冻结输入交给 [A1–A5](2026-12-24-yahoo-v6-analytics.md)。
- [ ] **切换演练。** 只在 LAB 让 CLI、MCP 和已启用的 Quant 指向同一 v6 库 ID，再恢复旧程序和旧配置，核对原始副本校验值。保留新增 v6 数据，禁止降级写回。本计划不执行生产切换、持续采集或发版。
