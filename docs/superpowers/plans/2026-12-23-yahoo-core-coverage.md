# Yahoo Finance 激进全覆盖 Implementation Plan v3

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement task-by-task. Steps use checkbox (`- [x]`) syntax. User explicitly selected native execution.
>
> **2026-12-24 复验**　12 月 23 日的首轮结果漏报了筛选截断和归档损坏，已撤回其通过结论。以[修复后的对账记录](../../evidence/2026-12-24-yahoo-repair.json)为准。实测范围为临时库，未访问生产库或部署。

**Goal:** 在匿名公开权限内，本次运行直接发现、取尽、保存并读回 Yahoo Finance 可见业务数据；不再以预登记接口或旧解析器字段为上限。

**Architecture:** 内置完整下限目录驱动批量采集，同源公开页面/脚本/响应形成动态候选闭环。传输层保留脱敏精确原文，SQLite 同时保存任务、capture、JSON Pointer 叶子和覆盖，旧同步只消费兼容投影。CLI 与 MCP 共用持久 run 状态机。

**Tech Stack:** Node 22.22.0、TypeScript、tsx、node:sqlite、undici、Zod、node:assert/strict。

**Spec:** [v3 规格](../specs/2026-12-23-yahoo-core-coverage.md) · [财报矩阵](../../evidence/2026-12-23-yahoo-core-coverage.csv) · [接口实测摘要](../../evidence/2026-12-23-yahoo-surface.json)

## 全局约束

- 实际开工：`afc9b3b`、Node `v22.22.0`。集成时基于 `1963b48`，保留 #147 的财报取值口径和 0003 迁移。
- 不改已发布迁移 0001、0002、0003；不改 Investing 优先级和已有工具契约；不把新历史自动注入 Alpha。
- 每次提交只含当前任务；测试使用 MockAgent/临时 SQLite，真网验证写临时库并输出脱敏摘要。
- 动态发现绝不执行写操作、任意 URL、跨域重定向、登录或付费绕过。公开静态资源只用于提取路径线索。

## Review Focus

1. 未知嵌套字段、空容器、精度超过 2^53 的 JSON 数字是否会丢失。
2. 新发现的 2xx 业务响应是否在本次运行中归档并可读，而非只写探测日志。
3. 分钟分页越界点、跨周末、全期权到期日、财报 1143 键是否漏请求/漏值。
4. 401/429/预算/重启后的任务计数、续跑和当前版本是否正确。
5. 动态页面提取是否误触副作用、跨站 URL 或泄露 cookie/crumb/proxy。

## 文件地图

- `src/providers/yahoo-contracts.ts`：Manifest、目录项、Capture、Leaf、状态和分页/隔离契约。
- `src/providers/yahoo-catalog.ts` + `yahoo-financial-catalog.ts`：内置端点、摘要模块、全部财报键、周期、地区与动态规则。
- `src/providers/yahoo-transport.ts`：匿名会话、同源白名单、限速重试、脱敏捕获、无损 JSON 解析与叶子展平。
- `db/sqlite/migrations/0004_yahoo_full.sql` + `src/storage/yahoo-full.ts`：任务、run、capture、leaf、coverage 持久化。
- `src/services/yahoo-full.service.ts`：目录执行器、分页/到期日/筛选/动态发现闭环、预算与续跑、查询。
- `src/providers/yahoo.ts`：修复营收、分钟分页和 newsCount，供旧路径与新采集器共享。
- `src/cli.ts`、`src/mcp/server.ts`：新命令与只读查询工具。
- `scripts/test-yahoo-full.ts`、`scripts/verify-yahoo-full.ts`、`scripts/verify-yahoo-matrix.ts`、`scripts/provider-canary.ts`：离线、真实与 CI 验收。

---

### T1 · 冻结下限目录和无损数据契约

**Files:** 新增 `src/providers/yahoo-contracts.ts`、`src/providers/yahoo-catalog.ts`、`src/providers/yahoo-financial-catalog.ts`、`scripts/fixtures/yahoo/catalog.json`；新增 `scripts/test-yahoo-full.ts`。

**Interfaces:** `Manifest`、`CatalogEntry`、`YahooTask`、`Capture`、`Leaf`、`Coverage`；`buildCatalogTasks(input, nowMs)`；`CATALOG_VERSION`。

- [x] 写失败测试：`catalogFloor` 断言核心系列 994、额外探测 149、合计 1143；摘要模块 45；周期含 1m/2m/5m/15m/30m/60m/90m/1h/1d/5d/1wk/1mo/3mo；目录覆盖 quote、summary、statements、chart、options、stream、search、lookup、market、sector、screener、calendar、discovery。
- [x] 跑红：`npm run test:yahoo-full`，预期因缺失导出失败。
- [x] 生成 `yahoo-financial-catalog.ts`：从证据 CSV 固化 994 个 `{key,statement,field,period}`，另固化 149 个 probe-only key；运行时不得读 docs。
- [x] 写 `buildCatalogTasks`：对每个 symbol 生成 quote、摘要分模块批次、财报长度受限批次、全部周期/会话、期权根页、搜索/研究/日历/扩展；对 region 生成市场/板块/筛选；dynamic discovery 只在 `includeDiscovery !== false` 开启。
- [x] 跑绿：`npm run typecheck && npm run test:yahoo-full`。断言任务 URL 模板不超 6000 字节、每批 ≤55 键、无重复任务键。

### T2 · 安全捕获传输、脱敏和无损叶子

**Files:** 新增 `src/providers/yahoo-transport.ts`；新增 `scripts/fixtures/yahoo/transport-full.json`；修改 `scripts/test-yahoo-full.ts`。

**Interfaces:** `YahooCaptureTransport.capture(spec)`、`flattenJson(text)`、`parseJsonExact(text)`、`redactJson(text)`。

- [x] 写失败测试：GET/POST、同源白名单、跨域重定向拒绝、401 刷新一次、429 Retry-After、空对象/空数组/null、大于 2^53 整数、嵌套未知字段、crumb/cookie/token 路径脱敏、HTML 边界。
- [x] 跑红：`npm run test:yahoo-full`，预期缺少 transport。
- [x] 实现匿名 cookie/crumb 会话与固定主机白名单；只允许登记 GET 和两个只读 POST。手工用 `fetch`+undici proxy，不跟随非白名单 redirect。
- [x] 在 `JSON.parse` 前做敏感键脱敏；实现保留数字字面量的递归下降解析器和递归叶子生成器，叶子 JSON Pointer 指向标量/空容器，所有值存原始文本。
- [x] 跑绿：`npm run test:yahoo-full`；断言原始大整数文本未变、叶子覆盖未知分支、日志无 `SECRET_`。

### T3 · 持久 run、任务、原文和叶子查询

**Files:** 新增 `db/sqlite/migrations/0004_yahoo_full.sql`、`db/sqlite/migrations/0005_yahoo_mode.sql`、`src/storage/yahoo-full.ts`；修改 `scripts/test-sqlite-bootstrap.ts`、`scripts/test-sqlite-values.ts`、`scripts/test-yahoo-full.ts`。

**Interfaces:** `createRun`、`resumeRun`、`claimTask`、`saveCaptureAndLeaves`、`finishTask`、`readCoverage`、`queryLeaves`、`readPayload`。

- [x] 写失败测试：旧库升级、同一 digest 复用、重复任务幂等、失败不删旧成功、预算暂停、叶子分页游标、JSON Pointer 越界/原型键拒绝。
- [x] 跑红：`npm run test:sqlite-bootstrap && npm run test:yahoo-full`。
- [x] 实现 0004 五表与索引：`yahoo_runs`、`yahoo_tasks`、`yahoo_captures`、`yahoo_leaves`、`yahoo_coverage`。DECIMAL/BIGINT 原文使用 TEXT，不用 JS number 入库。
- [x] 实现短事务写入和幂等；按 run/scope/dataset/path 建查询索引，按 captureId+offset 读取原文，限制 maxBytes 和路径深度。
- [x] 跑绿：bootstrap 期望迁移增为 `0001,0002,0003,0004,0005` 且旧表仍在；查询测试约束分页稳定、原文字节一致。

### T4 · 目录执行器、全分页和本次动态发现闭环

**Files:** 新增 `src/services/yahoo-full.service.ts`、`src/services/yahoo-pages.ts`、`src/services/yahoo-validation.ts`；修改 `src/providers/yahoo-catalog.ts`、`scripts/test-yahoo-full.ts`。

**Interfaces:** `runYahooFull(input, signal?)`、`planYahooFull`、`discoverCandidates(pageUrl, body)`、`continueChildren(capture)`。

- [x] 写失败测试：全财报键批无漏、根页列出的期权逐期请求、screener 总数 623 三页、搜索增长并集、预算 3 条后 paused/resume、公共脚本发现新只读路由并自动归档、写路由/跨域/登录路由拒绝。
- [x] 跑红：`npm run test:yahoo-full`。
- [x] 实现任务调度：sequential + 限速，持久计数，每项失败隔离，401/429/5xx 分类，预算/取消保存检查点，恢复跳过成功任务并重建动态子任务。
- [x] 实现所有已知家庭：batch quote；45 模块；1143 财报键；13 周期/常规扩展；每个到期日；新闻增长和 search/lookup；peers/insights；market/markettime/trending；板块行业树；预设与自定义筛选；`visualization` 日历；extensions；chart actions；有限窗口 Yahoo WebSocket 推送（仅握手不算验证）。
- [x] 实现动态闭环：抓取官方公开页面和同源/允许静态脚本，正则提取 `/v[0-9]+/finance...`、`/ws/...`、`/xhr/...` 路径模板并规范化；只探测安全只读同源路由；扫描 2xx 响应中的同源读取链接；按规范化请求键去重直到无新候选，新候选经 transport/storage 自动归档；缺少必需参数或命中写/敏感路径的候选不发送。
- [x] 跑绿：node 单测全部通过；断言动态候选从发现到 `yahoo_captures/yahoo_leaves` 不需改代码，计划外写请求发送数 0。

### T5 · 修复旧路径并接入 CI

**Files:** 修改 `src/providers/yahoo.ts`、`src/services/sync.service.ts`、`scripts/provider-canary.ts`、`scripts/test-providers.ts`、`scripts/test-sync-writes.ts`。

**Interfaces:** `fetchYahooNews`、`fetchYahooIntradayBars`、`fetchYahooFundamentals`、`parseYahooFundamentalsResponse`；`requireRevenue`。

- [x] 写失败测试：newsCount=0/1/3/20；相邻分钟窗口无附送尾点跳跃；原报营收优先及 EQT07_12M/3M 重述值回退；AAPL 缺年/季营收失败；ETF 不误判公司。
- [x] 跑红：`npm run test:providers && npm run test:sync-writes`。
- [x] 改用 `newsCount`；分钟按请求右端推进并过滤越界；财报解析新键和 `restatedValue.raw`，映射 Total Revenue/净利润等核心行；canary 逐项断言 AAPL 年收、季收、总资产、经营现金流。
- [x] 跑绿：provider/sync 测试通过；`node --import tsx scripts/provider-canary.ts` 用配置出口实测并保存输出摘要。

### T6 · CLI、MCP 和全量入口

**Files:** 修改 `src/cli.ts`、`src/mcp/server.ts`、`src/services/sync.service.ts`、`scripts/test-cli.ts`、`scripts/test-mcp.ts`、`scripts/test-yahoo-full.ts`。

**Interfaces:** CLI `sync --yahoo all|compact --symbol|--all|--manifest|--resume`；MCP `sync_yahoo`、`get_yahoo_coverage`、`get_yahoo_history`、`get_yahoo_payload`、`get_yahoo_catalog`。

- [x] 写失败测试：dry-run 零网络/零写入、--yahoo all 触发新执行器、compact 仍走旧路径、MCP 行游标/字节分块/版本失败、旧 63 工具仍可用。
- [x] 跑红：`npm run test:cli && npm run test:yahoo-full && npm run build && npm run test:mcp`。
- [x] 实现 CLI：`--yahoo`、`--manifest`、`--discover/--no-discover`、`--max-requests`、`--max-bytes`、`--resume`、`--dry-run`。`--full` 默认 all 可通过 `--yahoo compact` 降级。
- [x] 注册 MCP 工具；`sync_yahoo` 每次最多 20 秒返回 runId/状态/计数，继续用 resume；查询工具严格绑定 run、条件与游标，默认 100/最大 500，原始响应按字节分块。
- [x] 跑绿：CLI/MCP 测试通过，工具列表含新工具，输出无敏感参数。

### T7 · 独立验收与真实数据运行

**Files:** 新增 `scripts/verify-yahoo-full.ts`、`scripts/verify-yahoo-matrix.ts`；修改 `scripts/test-sqlite-sync-e2e.ts`、`scripts/test-yahoo-full.ts`、`package.json`、`.github/workflows/provider-canary.yml`。

**Interfaces:** `npm run verify:yahoo-full -- --replay|--live`；live 输出 JSON 摘要和临时 SQLite 路径。

- [x] 写失败测试：从原始 JSON 独立枚举叶子后删一项/一页/一到期日/一营收键，验证器退出 1；meta-only 和受限不误判成功。
- [x] 跑红：`npm run test:yahoo-full`。
- [x] 实现 verifier：复算 capture 叶子和 MCP 读取结果，检查目录覆盖、预算状态、数据集分母、未知失败；`--live` 使用当前配置代理和临时库，绝不写生产库。
- [x] 真实执行 `AAPL` 全量 + 四股财报矩阵 + AAPL 全到期期权 + 7 日 1m/5m 对照 + 跨市场样本；保存脱敏报告到临时输出路径，打印通过/受限/缺口计数。
- [x] 跑绿：`npm run typecheck && npm run build && npm test && npm run verify:yahoo-full -- --replay`，再执行 live；报告列明真实成功的覆盖和执行中的未知项。

### T8 · 文档、打包与回退

**Files:** 修改 `README.md`、`README.zh-CN.md`、`docs/USAGE.md`、`docs/USAGE.zh-CN.md`、`docs/REFERENCE.md`、`docs/REFERENCE.zh-CN.md`、`scripts/verify-pack.mjs`。

- [x] 写失败测试：`verify:pack` 检查 0004 迁移和新增模块包含在包内；帮助文本说明 all/compact、预算、续跑、只读工具和动态边界。
- [x] 跑红：`npm run verify:pack && npm run test:cli`。
- [x] 更新中英文帮助与示例，写明 cost、默认 all、历史边界、匿名受限和 `pointInTimeSafe=false`；在工作副本验证旧 schema 升级与恢复。
- [x] 跑绿：`npm run typecheck && npm run build && npm test && npm run verify:pack && npm run canary:providers`，并记录 GitHub 工作流实际结果与本地真实运行分别的状态。

## 最终检查清单

- [x] 目录下限完整：1143 财报/指标键、45 摘要模块、13 周期、全部到期日和所有已知 API 家族都有执行证据。
- [x] 动态闭环生效：2xx 业务响应不依赖人工适配器即可保存成 capture 与叶子，并在 MCP 可读。
- [x] 本地 canary 已通过，GitHub runner 尚未复跑。AAPL 年/季营收、资产、现金流硬断言通过；分钟和新闻回归覆盖。
- [x] 持久性已验证：预算暂停、重启续跑、同请求幂等、旧库升级与回退测试通过。
- [x] 真实运行和离线测试分开报告，不把受限、未知或未执行项标为全覆盖。


## 2026-12-24 修复复验

最终 AAPL 运行状态为 `limited`，独立验收器退出 2，阻断项为 0。641 次请求与任务尝试数一致。632 份响应共 2,543,042 个叶子，原文复算、SQLite 和 stdio MCP 读回一致。美国股票筛选去重后为 19,992 / 19,992，包含 336 个市值缺失的标的。AAPL 返回全部 994 个核心键的元数据，385 个键有数值，21 个期权到期日共 2,746 个合约。额外 149 个键单独请求均返回 404，下载接口返回 401，四个 2m 时间窗没有区间内有效收盘价，部分动态请求受限，8 秒推送窗口内未收到有效价格。详见[复验数据](../../evidence/2026-12-24-yahoo-repair.json)。

- [x] 筛选按市值半开区间和市值缺失分区，核对实际分页位置、总数和唯一标的。上游漂移允许整组重跑一次。测试覆盖中断后展开标的和重复页拒绝，真网只做市场筛选。
- [x] CLI 和 canary 共用财报请求定义，检查新旧营收键回退。已登记标的验证兼容同步，预算内和 MCP 归档不额外触发旧同步。
- [x] 财报缺键拆为单键探测，按公司和期间检验营收。期权检查到期日、方向和合约 ID。嵌套元数据、心跳连接和无区间内有效价格的返回保留缺口。
- [x] 从原文独立复算每个叶子并与 SQLite、MCP 对账。在开发归档副本中删除 34,001 个叶子，分属营收、分钟线、期权子页和筛选器四类，均被检出。另用隔离样本验证每类损坏会单独触发失败。
- [x] 1m 探测至 30 天并按保留期缩短首段。搜索每次增加 20 条，按新闻和股票各自的 ID 集合翻页。
- [x] 请求前在事务内扣减预算。429 的等待截止时间、抢占保护、崩溃恢复、字节上限和 MCP 时间限制分别有回归测试。历史游标绑定其原始 run、版本与条件。
- [x] 预演拒绝冲突参数，显式查询、行业和预设筛选可独立运行。发现继承父任务范围，关闭后不再派生动态请求。逐跳验证只读请求，拦截 POST 跳转并对凭据脱敏。
- [x] 检查 0004 校验和、0005 升级及注入故障后的回滚、升级前快照读回和新增模块打包。GitHub runner、全市场逐股、Quant 和生产部署不在本地结果内。

### 与主线 #147 集成

原始采集记录基于 `afc9b3b`。合入主线 `1963b48` 后，沿用 0003 的 `value_basis` 和同一期间原报营收优先的规则，Yahoo 归档和运行状态迁移顺延至 0004 和 0005。已有本地实验库若用过旧编号，请保留备份，用新库运行新版采集。复验已有归档可使用只读的 `verify:yahoo-full -- --db`。

集成后通过本地代理重新运行 10 项上游探测，包括 AAPL 和 0700.HK 的 1m 与 5m 对照。使用新版验收器复核前述 AAPL 临时库，原文、SQLite、stdio MCP 读回和业务统计与记录一致，退出 2，阻断项为 0。此次集成未重新执行整轮全量采集。
