# 使用说明

[返回 README](../README.zh-CN.md) | [English usage](./USAGE.md)

本文档集中说明安装、数据库初始化、同步命令、MCP 客户端配置、环境变量和代理配置。

## 安装

```bash
npm install -g yahoo-stock-mcp
```

需要 Node.js >= 22.13。用 `db:init` 创建本地 SQLite 文件，无需外部数据库服务。

### Codex 仓库插件

先把仓库加入 marketplace：

```bash
codex plugin marketplace add jamespud/yahoo-stock-mcp
```

然后在支持的 Plugins Directory 中安装 **Yahoo Stock MCP**。Plugin 会包含全部 Skills，并通过 portable stdio MCP 配置启动与 `package.json` 相同版本的 npm 包。数据库与代理凭据仍由本地环境配置，插件文件不会保存 secrets。

如果只需要 Skills、不需要随插件加载 MCP server，请按 [`skills/README.md`](../skills/README.md) 使用 Codex 内置 `$skill-installer`。

## 从 0.5.x 升级

停止服务和同步任务，备份原库，准备包含未写回 WAL 数据的一致性 SQLite 快照。离线导入支持迁移版本 0001 至 0007，仅升级副本。下例使用名为 `stocks.db` 的快照和全新目标目录。先检查预演估算的空间，再执行第二条命令。

```bash
yahoo-stock-mcp db:import-yahoo --source ./stocks.db --target ./v6-import --dry-run
yahoo-stock-mcp db:import-yahoo --source ./stocks.db --target ./v6-import
```

导入返回 `"sealed": true` 后，将**终端和 MCP 客户端**中的 `YAHOO_STOCK_MCP_SQLITE_PATH` 都设为 `./v6-import/stocks.db` 的绝对路径。导入后保留源文件名。重启 MCP，用 `get_bars` 和 `get_financials` 抽查已有标的。如需回退，先停止新版，再用旧版软件连接原库。切换后产生的新数据仅保存在副本中。

恢复批量任务前请检查脚本。`--full` 现在默认选择 Yahoo `all`。只需核心数据时加上 `--yahoo compact`，预览采集计划时加上 `--dry-run`。

## 快速开始（npm 全局安装）

包内已自带编译好的 `dist/`，无需本地构建，直接用 `yahoo-stock-mcp` 命令：

```bash

# 0. CLI 基础（无需数据库）
yahoo-stock-mcp --version        # 打印版本号
yahoo-stock-mcp --help           # 打印使用说明（也可用：yahoo-stock-mcp help sync）

# 1. 指定 sync 和 server 使用的 SQLite 文件。
#    不设置时 db:init 使用用户数据目录：
#      Linux   ${XDG_DATA_HOME:-~/.local/share}/yahoo-stock-mcp/stocks.db
#      macOS   ~/Library/Application Support/yahoo-stock-mcp/stocks.db
#      Windows %APPDATA%\yahoo-stock-mcp\stocks.db
export YAHOO_STOCK_MCP_SQLITE_PATH="$HOME/stocks.db"

# 2. 初始化数据库（创建文件并应用全部迁移）。
yahoo-stock-mcp db:init

# 3. 同步一只股票的历史行情和核心基本面
yahoo-stock-mcp sync --symbol NVDA --full --yahoo compact

# 之后增量同步（只拉新增数据）
yahoo-stock-mcp sync --symbol NVDA

# 增量同步并同时拉取 15 分钟线（1m/5m/15m/30m/60m）
yahoo-stock-mcp sync --symbol NVDA --intraday 15m

# 同步所有已入库标的
yahoo-stock-mcp sync --all --full --yahoo compact

# 同步全部 GICS 板块 ETF 行情 + 成分股（板块轮动数据）
yahoo-stock-mcp sync --sectors

# 4. 启动 MCP server（stdio）
yahoo-stock-mcp server
```

## Yahoo 激进全覆盖

`all` 模式是持久化、可续跑的全量采集引擎。它把脱敏原文保存为内容寻址 gzip 对象，读取时重建无损 JSON Pointer 叶子，并在 SQLite 中保存清单、预算和标准投影。新出现的深层字段不需要先写解析器就能查询。

```bash
# 只生成计划，不联网也不写数据库
yahoo-stock-mcp sync --yahoo all --symbol AAPL --dry-run

# 全量采集：3,559 个模板候选键、旧版财报字段和股本历史、45 个摘要模块、13 个图表周期、
# 全部期权到期日、搜索/研究、市场/行业/筛选器以及同源动态发现
yahoo-stock-mcp sync --yahoo all --symbol AAPL --stream-seconds 60

# 到预算后暂停，再续跑同一个任务
yahoo-stock-mcp sync --yahoo all --symbol AAPL --max-requests 500
yahoo-stock-mcp sync --yahoo all --resume <runId> --max-requests 5000

# 显式遍历市场范围（所有发现的标的进入可续跑 Yahoo 队列）
yahoo-stock-mcp sync --yahoo all --universe US,HK

# 选择 V6 轻量采集范围
yahoo-stock-mcp sync --symbol AAPL --full --yahoo compact
```

CLI 的 `--full` 默认选择 `all`。增量同步沿用各标的上次选择的范围。单标的和批量同步都可以用 `--yahoo compact` 选择 V6 轻量范围，包括报价、公司概况、日线、按需指定的分钟线、核心财报、期权首个响应和首批新闻。轻量任务不追踪其他到期日和新闻分页。Yahoo 响应统一先归档、校验，再投影到常规查询表，可直接登记新标的。

两种范围都支持预演、预算和恢复。批量任务共享预算。指定预算或任务暂停时跳过 Investing 刷新。MCP 的 `sync_yahoo` 默认写归档，清单可显式请求标准投影或分析仓库。常规同步使用 `sync_stock`。

`--manifest file.json` 支持独立的查询、行业和预设筛选器。例如 `{"queries":["Apple"],"industries":["semiconductors"],"screens":["day_gainers"],"includeDiscovery":false}`。预演只适用于新建的任务，不能和 `--resume` 同用。显式参数优先于清单值。

请求和字节上限按整次运行累计，预算账本同时记录 UTC 日与市场维度；可选的 `global`、`global:day:<UTC日期>`、`market:<地区>` 和 `market:<地区>:day:<UTC日期>` 限额会与运行剩余额度取最小值。鉴权、重试、跳转和推送握手均计入请求数；响应超出归档上限时暂停且不提交半个正文。HTTP 429 按主机隔离，其他 Yahoo 主机可以继续，同一主机在 `retryAt` 后续跑。MCP 每次分配 20 秒，超时保留待办。单个标的范围不会注入市场级筛选。永久叶子表已退役，相同正文共享一个压缩对象，只有 `--universe` 会把发现成员进一步展开为逐股任务。建议先设置预算。筛选总数漂移时整组重试一次，仍不一致则报告失败。

退出码 `0` 表示全部必需任务完成，`2` 表示存在上游限制、无有效数据或可恢复的暂停，`1` 表示存在真实失败或待办阻塞。MCP 通过 `sync_yahoo`、`probe_yahoo`、`get_yahoo_coverage`、`get_yahoo_history`、`get_yahoo_payload`、`get_yahoo_series`、`get_yahoo_analytics`、`get_yahoo_catalog` 提供相同状态和无损读取。新采集的历史数据 `pointInTimeSafe=false`，不会自动进入 Alpha。

### v6 归档、作用域与可选分析

显式列出的每个标的、市场、标的池、榜单、查询、行业、板块或探测都成为独立必需范围运行。`--market US,HK` 只采集市场范围，不展开成员。清单可以请求 `outputs: ["archive"]`、`["standard"]` 或 `["analytics"]`；标准投影从已归档对象重建，不发起第二次 Yahoo 请求；分析请求在第一次 HTTP 前预检依赖。MCP 每片 20 秒后持久化暂停。共享取数工作绑定冻结快照、范围、语言、地区、数据集、规则版本、规范请求和固定时间窗，只在 5 分钟新鲜度内复用，实时推送不复用。冻结输入同时绑定成员版本和按范围水位，增量仓库代次会继承未受影响的父代分区。

新库先运行 `db:init`，已有 v6 库运行 `db:migrate`。组合运行的各个范围共享请求和归档字节上限。使用组合 ID 恢复整组任务，增加上限时传入新的累计值。前台调度会保存运行 ID 和下次执行时间。达到预算后停止，遇到限流按主机等待。请求在取得响应前失败且仍可重试时，调度器保留原运行 ID 和已消耗的预算。到达 `retryAt` 后用同一份清单再次运行，只补采未完成的任务。使用 `--cycles 1` 可只运行一次。订阅窗口结束后，即使还剩调度轮次，也需要显式发起下一次订阅。

使用同一份清单和预算运行 `schedule --dry-run` 可预览初始范围，不联网、不写库。预估数按逻辑任务统计，认证和重定向会额外消耗请求额度。包括财报日历在内的分页、历史回填、期权到期日和成员扩展都可能使请求上限未知。调度报价时会在预算内查询交易时段。目录每日复核，只有取得市场匹配、带明确时区偏移的交易时段才触发收盘刷新。财报披露或模板变化会触发财报检查，另有每周巡检。短窗口数据在已观测交易时段内每 5 分钟刷新，其他时间每 6 小时刷新。

下载、推测的 6M 和 9M、额外 trailing 键及未验证动态路径默认作为诊断项，已知限制会保留在覆盖报告中。显式指定对应数据集后转为必需项。传输失败和完整性错误仍会阻止成功。

`sync_stock` 按已解析的标的身份投影 Yahoo 归档，然后独立刷新 Investing。只有 Yahoo 采集、标准投影和 Investing 都成功，才会更新全量同步成功时间。暂停时把返回的 `resumeId` 传给 `sync_yahoo.resume`。从 `get_yahoo_analytics` 直接启动的构建可以在两次调用之间继续运行，恢复时沿用原 `inputId`，并将返回的作业 `id` 作为 `jobId`。已经提交的作业即使移除可选运行环境也能查询原结果。

已有 v6 库先执行 `db:migrate` 应用到 0037。归档未变化时，CLI 可离线重试失败的本地投影。报价、K 线与期权写入按观测时间排序，避免重放旧响应覆盖较新的数据。迁移前的 K 线和期权不推算观测时间。0032 会把 Yahoo 分钟线时间统一为 UTC 秒级格式，使区间查询可读。相同时刻已有标准格式的行时保留该行。

0033 让新建的纯报价任务共享相同版本的冻结字段目录，并省去财报探测计划。历史任务仍可通过各自的 `runId` 查询字段。同步状态和完成记录一起提交。如果本地提交失败，恢复时复用已保存的 Investing 结果。

在 `get_quote` 中，已有市场时间的成交价不会被更早或缺少市场时间的报价覆盖。有成交价时，`quote` 中的 `runId`、`captureId`、`observedAt` 和 `marketTime` 对应该笔成交。买价和卖价分别通过 `bidEvidence` 和 `askEvidence` 标明来源。若币种更正后旧报价失效，原响应仍保留在归档中，当前价格留空，直到收到币种匹配的成交价。

清单中显式指定的每个数据集都要在选定范围、深度和时间窗口内可执行。若指定深度，期权至少需要第 3 层。推送需要指定 `streamSeconds`。预演执行相同的校验。Yahoo 合约代码使用 `BRKB` 时，标的身份仍保留为 `BRK-B`。

财报回放会重新检查冲突。同一标准字段存在多个币种或口径时，采用最新可信观测，同一时刻优先采用 reported。已发布的 Yahoo 值失去可信证据时，恢复上一条可信投影。没有可恢复的版本时撤下该值。

`get_financials` 按完整报表期间返回。字段或质量记录各自超过 5,000 条时，会通过 `truncated` 和 `truncationReasons` 提示截断。可指定报表类型和周期缩小范围。营收检查在采集结束后使用已验证的报价类型，ETF 缺少公司营收时可报告数据受限。

标准分钟线、指标和新建分析版本使用常规交易时段，扩展时段响应保留在归档中。若旧版 v6 已混入盘前盘后行情，请在 Yahoo 仍提供对应时间窗口时按受影响的周期重新同步。刷新只替换窗口内能通过写入记录确认来自扩展时段的行情，保留来源不明的记录。

0034 开始记录 Yahoo 原始 1m 和 5m 的最新校验证据。已有行情需重新同步相应周期才有证据。两种周期均可用时，同一标的、交易所和币种的 5m 与五根连续、完整、已收盘的常规 1m 对照。价格按单精度比较，成交量精确求和。收盘瞬间的附加报价只保留在归档中。校验不额外发起请求。

`get_intraday_bars` 将一致的 5m 标为 `consistent`，证据不足标为 `unconfirmed`。同源一致性无法证明交易所真值。若有分歧，同步返回 `limited`，标准行情和指标排除争议值。查询返回日期范围内的 `qualityGapCount` 和最多 20 个 `qualityGaps`，指标返回警告。再次同步受影响的周期后会复核，恢复时保留 Yahoo 原始行情和观测时间。

`1m` 保留原值。受影响的行带 `disputedWindowStartMs`（UTC 毫秒）。分歧只能定位到五分钟窗口，无法确定其中哪根有误。`minuteRisk` 对请求范围内符合条件的分钟和窗口分别去重计数。例如 `{"affectedCount":95,"windowCount":19,"excludedCount":0}` 表示保留了 95 根受影响的分钟线，缺口数不变。`windows` 最多列 20 个示例，更多时 `truncated` 为真。`get_indicators` 按实际计算输入统计风险，含预热行，使用了争议分钟时另附警告。

用双周期复核刷新单个标的的争议窗口。预演不联网、不写库。执行须指定正整数请求上限，可用 `--max-bytes` 限制抓取字节数。恢复时的限额按同一任务累计计算。

```bash
yahoo-stock-mcp sync --symbol AAPL --recheck-disputes --dry-run
yahoo-stock-mcp sync --symbol AAPL --recheck-disputes --max-requests 4
yahoo-stock-mcp sync --resume <runId> --max-requests 8
```

两个周期的证据都完整且更新时才一起发布。成功退出码为 0，暂停或受限为 2，失败为 1。目标计数只描述原有争议窗口。`recheck.revisions` 按周期统计已提交为证据的修订，`recheck.deferredRevisions` 统计可比但暂缓发布的变化。两者都包含目标窗口外的变化。复核成功时也可能存在暂缓发布的变化。

修订分页包含两类变化。`published: false` 的行附带原因 `reason` 和前后抓取引用。没有原生 5m 对照的分钟不带 `windowStartMs`。升级前已完成的任务保留原始记录，仅包含当时已提交的修订。用 `get_yahoo_coverage` 传入 `{"view":"revisions","runId":"<runId>","limit":20,"offset":0}`，按 `nextOffset` 翻页。新建分析版本后可查询已提交的修订。

日线响应里若部分高低开收价格矛盾，其他有效且已收盘的行情仍会入库，状态为 `limited`，并列出跳过的数量和最多五个日期。异常行情不进入标准表和分析库。全部行情异常时仍会失败。期权标的匹配且确实没有到期日时也会返回 `limited`。

离线导入接受从 0001 开始、连续且校验和正确、最后版本在 0001 至 0007 之间的迁移记录。升级只在独立副本上执行。导入会跟随符号链接读取实际数据库和 WAL。主文件有多个硬链接时，预演和导入均会拒绝，避免漏读其他文件名对应的 WAL。请使用独立的一致性 SQLite 快照。

Yahoo v6 的 Alpha 数据默认使用 `availability_policy=observed`。只有开启探索模式并显式选择 `modeled_bar_end_plus_delay` 才使用 5 分钟推算延迟。缺少可信修订证据的历史观测仍会被严格查询排除。

`get_yahoo_history` 按解压后字节数限制每次扫描，`scanBytes` 是软上限。最多 4 KiB 的小对象可一次读取，大对象可能需要多次扫描才返回第一行。即使返回空页，只要有 `nextCursor` 就应保持查询条件并传入 `cursor` 继续。

```bash
# 显式市场与范围组合
yahoo-stock-mcp sync --yahoo all --market US,HK --max-requests 300
yahoo-stock-mcp sync --yahoo all --universe US --max-requests 500

# 显式预算的前台调度；server 启动不会自动派工
yahoo-stock-mcp schedule --manifest ./market.json --max-requests 300 --dry-run
yahoo-stock-mcp schedule --manifest ./market.json --max-requests 300 --cycles 3

# 只读市场诊断，不写业务快照、不改变预算
yahoo-stock-mcp probe --market US --max-requests 8 --max-bytes 1048576

# 0001 至 0007 离线导入与校验后备份恢复
yahoo-stock-mcp db:import-yahoo --source old.db --target ./v6-import --dry-run
yahoo-stock-mcp db:import-yahoo --source old.db --target ./v6-import
yahoo-stock-mcp db:backup-yahoo --root ./data --target ./backup
yahoo-stock-mcp db:restore-yahoo --backup ./backup --target ./restored

# 可选分析仓库（Python >=3.12、pyarrow、duckdb）
yahoo-stock-mcp analytics check
yahoo-stock-mcp analytics build --input-id <inputId> --job-id <可选续跑ID>
yahoo-stock-mcp analytics query --generation-id <generationId> --request '{"query":"daily","market":"US","asOfMs":1700000000000}'
yahoo-stock-mcp analytics query --generation-id latest --request '{"query":"members","requireLatest":true,"asOfMs":1700000000000}'
yahoo-stock-mcp analytics query --generation-id latest --request '{"query":"intraday","symbols":["AAPL"],"view":"bars","requireCorroboration":true,"excludeDisputedMinutes":true}'
```

开启 `requireLatest` 后，若请求代次落后或仍有待发布数据，查询会返回 `state: "not_ready"` 和空结果。即使尚未冻结输入，已提交且未被发布代覆盖的相关采集也会计入 `pendingCommits`。其他市场的同一财报出现冲突时，已发布且仍被视为可信的受影响记录也会计入待处理数。关闭该选项可继续读取固定旧代。按 `asOfMs` 查询成员时，先选取当时可见的最新成员版本，再检查有效期。

`intraday` 默认视图 `observations` 保留历次观测，直接相加会重复计算成交量。统计行情时用 `view: "bars"`，再按周期分别汇总。每个市场、标的、周期和起始时刻只选截止 `asOfMs` 可见的最新合格观测，同刻冲突报错。先选取版本并排除已知分歧，再计数和分页。`requireCorroboration: true` 还会排除缺少完整对照的 5m。分析只使用该代中当时可见的证据。旧分区缺少时段信息时需新建分析版本。升级或更换视图后从第一页重新查询。

`intraday` 的 `bars` 视图支持 `excludeDisputedMinutes: true`，在分页前排除争议窗口内的 1m 行，和 `requireCorroboration` 独立生效。默认保留这些行并标记。每页的 `minuteRisk` 都统计整个查询范围，只有被排除的行才增加 `qualityGapCount`。起止时间切在窗口内部时仍使用相邻证据。切换任一开关后需重新分页。

重复使用已提交的 `--job-id` 会直接返回原结果，无需启动 Python。新作业可在中断后续跑。

基础 npm 安装仍不依赖 Python。显式请求 `outputs:["analytics"]` 而分析运行环境不可用时，会在联网前失败。已发布的 Parquet 代不可变，查询会拒绝缺失、被篡改或跨库的清单。SQLite 与 Parquet 研究读取使用同一套证据规则，缺少或冲突的可用时间证据会被排除。

### 在源码目录验收本地归档

使用独立的 v5 快照、新导入目录和归档外的新报告文件。验收器拒绝覆盖已有文件。

```bash
node --import tsx scripts/verify-yahoo-v6.ts --source ./old.db --target ./audit-import --packed --output ./audit.json
```

导入验收以源库主文件大小核对 25% 存储目标。使用 `--db` 验收时通过 `--baseline-bytes` 传入原始大小，未提供基准则空间结果为未验证。验收器核对捕获和对象的关联，并按写入回执和观测时间比对日线与分钟线收盘价。`--packed` 额外通过本地 npm 包启动 stdio 回放。单独执行 `--live` 只核对三个市场的对照请求，不能证明目录全覆盖。

若要分项离线验收，使用 `--space-policy split`，不能同时传入 `--baseline-bytes` 或 `--live`。以下限额仅作示例。

```bash
node --import tsx scripts/verify-yahoo-v6.ts --source ./old.db --target ./split-import --space-policy split --max-bytes 150000000 --max-total-bytes 500000000
```

查看 `results.storage` 的三项结果。`fidelity` 要求归档完整，有源快照时还要核对业务列、行值和重复次数。无源快照时业务保真标为未验证。`compression` 用导入后的 Yahoo 表和索引页加去重压缩对象字节，除以原 Yahoo 表及索引页字节。这个诊断比例和原 `space` 结果均不决定分项模式的退出码。`capacity` 执行已配置的容量限制。`--max-bytes` 覆盖主库、WAL 和对象，`--max-total-bytes` 另含分析仓库，暂存区只计一次。无法测量或超过指定限额均失败，未设置的限额显示为未配置。

### 模板目录与历史回填

离线导入期间，迁移 0006 新增模板与观测表。旧版 compact 将 Yahoo 的补充披露误作总营收。迁移仅把来源为 Yahoo、口径为 restated 的旧 Total Revenue 原值转存到同一行的 unverified_yahoo_revenue，清空该行的 value 并从标准查询隐藏。重新同步可取期间后，标准查询恢复显示已验证值。旧版 reported、unknown 和其他来源不受影响，历史原始归档不变。

迁移 0007 为每个标的单独保存初始扩展字段清单，用于独立核对请求批次。升级到目录 `2026-12-24.v5` 后需要新建采集任务。旧归档仍可读取，旧任务无法续跑，也无法通过 v5 验收器回放。

```bash
yahoo-stock-mcp sync --yahoo all --symbol JPM --strategy full --max-requests 300
yahoo-stock-mcp sync --yahoo all --symbol JPM --strategy incremental --dry-run
yahoo-stock-mcp sync --yahoo all --symbol JPM --strategy exhaustive --dry-run
```

| 策略 | 采集行为 |
|---|---|
| `full`（默认） | 内置目录、此前发现的候选、最新模板、历史回填 |
| `incremental` | 保留核心检查，跳过 149 个资产负债表 trailing 组合。已探测的扩展字段中，仅有元数据或受限的间隔 7 天再试，不支持的间隔 30 天再试，默认关闭回填 |
| `exhaustive` | 在 full 基础上增加适用的 6M 和 9M 候选。空结果不会当成有效数据 |

清单的 `fullHistory` 可覆盖上述回填默认值。各非 TTM 财报序列以当页最早新增记录日期的前一秒为下次截止时间，截止时间相同的键合批请求。没有更早记录的键停止回填。无效观测会标记为受限，不能据此确认历史边界。股本直接按时间戳配对，TTM 单独保留。请求预算包含历史任务。离线 dry-run 展示内置计划，实际请求数还取决于以往探测、发现、重试及回填。禁用发现可用 `"includeDiscovery":false`，仍可使用目录快照。

MCP 调用 `sync_yahoo` 时传入 `{"manifest":{"symbols":["JPM"],"strategy":"full","maxRequests":300}}`。用返回的 runId 调用 `get_yahoo_series`，例如 `{"runId":"<runId>","symbol":"JPM","key":"EQT07_12M","view":"observations"}`。支持 `fields`（目录及口径）、`templates`（来源、摘要与变动）、`capabilities`（标的逐键状态）、`observations`（数值与采集出处）。每页最多 500 行。将 `nextCursor` 作为下一页的 `cursor`，保持视图和过滤条件不变，即使运行仍在写入也能读取同一快照。

`EQT07` 对应总营收，`EQ2CG` 是补充披露。保留 reported 与 restated 及币种，存在冲突时返回多条并标记 conflict。模板名称或单位冲突时 canonical 留空。期间末日期与抓取时间均不能证明当时已披露。标准化扩展数据保存在独立归档，供 MCP 查询，不自动写入 Alpha。

源码环境的 `npm run canary:yahoo-templates` 可独立验证模板。沿用现有 CI 日程，每日检查模板和 AAPL 核心字段，周日扩至 8 个标的，每月 1 日按月轮换其中一个标的，检查完整候选目录和历史窗口。探测逐个核对模板内的字段映射。月度检查还要求取到早于当前窗口的历史记录，并在有基线时核对每个已知有值的字段。探测只报告结果，不自动改写本地数据库。后续实际同步会建立新的字段快照，同一任务的断点续跑继续使用原有任务队列。

### 独立采集、历史快照和双源对照

迁移 0035 增加 `provider_snapshots` 和盈利周期键。原库已有的盈利行标为 `UNKNOWN`，历史上已被覆盖的值无法靠迁移恢复。重新同步后 `get_earnings` 通过 `period_type` 区分年报和季度预测。0036 清除年度月份占位，将旧 Investing 财报中推断的 USD 改为 UNKNOWN。标准财报查询排除这些未核实记录。0037 将现存的 Investing 财报独立保存到 `investing_statement_history`。后续标准表被覆盖时，仍可按 local_symbol、period_end 和 field_name 审计。升级前已被覆盖的值无法恢复。

升级前的快照缺少采集时的绑定证据，仅供查阅。升级后需重新同步一次，最新快照只允许重放到原标的。删除标的会使绑定失效，即使复用相同 ID 也无法重放。首次注册失败且代码仍空闲时可以离线重试。raw 和 history 保留审计能力。非法数值或无效盈利周期会阻止标准表写入，缺失的盈利字段保留已有值。标准盈利查询隐藏已被同月季度预测替代的 UNKNOWN 记录。离线重放不会刷新 Yahoo 报价时间。

| CLI 子命令 | MCP 工具 | 作用 |
|---|---|---|
| provider sync | sync_provider | 单独刷新 Investing，或补采 Yahoo 的一页数据 |
| provider read | get_provider_data | 离线读取独立存档，默认最新一页 |
| provider compare | compare_providers | 逐报告期比较 Investing 与可信的 Yahoo 标准投影 |
| provider details | get_yahoo_details | 从已有 Yahoo V6 运行读取摘要及两套盈利日历 |

命令接受 `--request` JSON，MCP 使用相同对象。四个命令都可追加 `--sqlite <path>`。

```bash
yahoo-stock-mcp provider read --request '{"dataset":"daily","symbol":"AAPL","view":"series"}'
yahoo-stock-mcp provider sync --request '{"dataset":"quote","symbol":"AAPL"}'
yahoo-stock-mcp provider read --request '{"dataset":"quote","symbol":"AAPL","view":"prices"}'
yahoo-stock-mcp provider sync --request '{"dataset":"snapshot","symbol":"AAPL"}'
yahoo-stock-mcp provider read --request '{"dataset":"snapshot","symbol":"AAPL","view":"epsForecastHistory","limit":20}'
yahoo-stock-mcp provider sync --request '{"dataset":"economic_event","from":"2026-11-01","to":"2026-12-01"}'
yahoo-stock-mcp provider sync --request '{"dataset":"ratings","symbol":"AAPL"}'
yahoo-stock-mcp provider sync --request '{"dataset":"pressrelease","symbol":"AAPL"}'
yahoo-stock-mcp provider compare --request '{"symbol":"AAPL","period":"ANNUAL","metric":"revenue","alignment":"monthEnd","prefer":"investing"}'
yahoo-stock-mcp provider details --request '{"runId":"<runId>","symbol":"AAPL","view":"sp_earnings"}'
```

- Investing 日线使用 `sync_provider`，传 `dataset=daily`、`symbol` 和 `page={url,text}`。客户端读取英文股票或 ETF 历史页，例如 [AAPL](https://www.investing.com/equities/apple-computer-inc-historical-data)。url 为原页面地址，text 依次保留以 (代码) 结尾的标题、Daily、MM/DD/YYYY - MM/DD/YYYY 范围和完整表格，按行换行，列用竖线或制表符分隔。去掉阅读器附加的行号。服务端不抓取该 URL，需联网获取 GraphQL 报价。已识别的美国交易所按纽约时间核对，只有 15:59:59 至 16:00:00 的报价参与收盘价核对，允许半美分差异，其他场所使用 UTC 日期。different 或 unconfirmed 批次返回 partial，保留 data/raw，series、K 线和指标默认选择最近的合格批次。缺少交易所或交易所冲突会阻止同步。只要有交易日晚于报价所在交易日，整批隔离。no_common_date 只允许更早的历史数据，且仅通过表格结构和数值检查。指标在 asOf 当日缺值时，latest 对应项为 null。页面来源标记为 client_page，无法验证文本的真实性或完整性。
- `get_provider_data` 传 `dataset=daily` 和代码，默认 data 读一批，series 合并同一 URL、标的和 Investing ID 截至 snapshotId 的批次，每个交易日取最后导入的记录。分页请固定 snapshotId。volumeRounded 表示成交量由 K/M/B 近似换算，缺失成交量和复权收盘价保留 null。数据独立归档，不写入回测库。
- `get_bars` 可传 `{"symbol":"AAPL","source":"investing","interval":"1wk","limit":4}`。可选 snapshotId 固定归档截止版本。日线额外返回 rowSnapshotId 指明该行来源。周、月线仅聚合日期范围内已有的交易日，count 为实际行数，任一日缺失成交量则该期成交量为 null。显式 yahoo 或 investing 均不回退，省略 source 保持原有行为。
- `get_indicators` 可传 `{"symbol":"AAPL","source":"investing","basis":"raw","indicators":["SMA(5)"]}`。Investing 仅支持日线，支持固定 snapshotId。默认 adjusted 在输入缺复权价时会报错。指标只反映归档中的观测，可能存在交易日缺口。
- 实验性直连可用 `sync_provider` 传 `{"dataset":"daily","symbol":"AAPL","from":"2026-01-01","to":"2026-02-01"}`，日期左闭右开，不传 page。GraphQL 核对代码及 Investing ID 后只请求一次 Investing 历史接口。当前实测 HTTP 403，成功解析仅经模拟验证。拒绝时不写库，不自动回退。直连归档标为 investing_rest，未提供复权价，指标使用 raw。与 client_page 分批保存，查询默认取最新批次对应的来源，指定 snapshotId 可固定来源和截止版本。
- Investing GraphQL 的 `quote` 每次只发一次请求，采集最新价和 52 周高低价。每次执行同步才会新增观测。`prices` 只读本地 quote 记录，按所选 Investing ID 和报价时间倒序返回，同一时刻保留截至 snapshotId 的最后一次修订。用 history 查看全部版本。此功能无法回补历史 OHLCV，也不会写入日 K 表。
- Investing 的 `snapshot` 可单独登记新标的，也在原有股票同步中自动归档。三表年、季各请求 20 期，分红请求 40 条，年度盈利请求往前 10 年、往后 5 年。上游可能返回更少。归档后在同一事务内写入各标准表，失败时整批回滚。可用 `{"dataset":"snapshot","symbol":"AAPL","replaySnapshotId":12}` 离线重放最新快照，ID 换成实际值。financialQuality 分别返回原始观测数和可投影字段数。独立刷新不代表 Yahoo 全量同步完成。
- Yahoo 补采按页显式执行，独立于 V6 预算与恢复，普通股票刷新不自动发起。市场日历 `economic_event`、`ipo_info`、`splits` 使用 UTC 日期 from 和排他上界 to，不传 symbol。越界行只保留在 raw，droppedOutOfRange 返回过滤行数。即使当前页为空也应按 nextOffset 续传。日历与 `ratings` 用 nextOffset 续传 offset。新闻 `news`、`pressrelease`、`all` 用 nextCursor 续传 cursor。保留原条件直到续页值为空。每次只保存一个响应，跨页按事件身份或 UUID 核对重复项。
- `view=history` 列出快照 ID，传 snapshotId 固定读取。Yahoo 补采使用 data。Investing 支持 quote、financials、ratios、dividends、profile、earnings、forecast、holders、epsForecastHistory、institutionalHoldings。通用 raw 返回原始 JSON 文本片段，offset 按 UTF-16 代码单元计算，limit 每单位 512 个代码单元。普通数组按行分页，默认 50，最多 200。用 nextOffset 读取下一段。快照追加保存，应预留磁盘空间。
- 比较前用 `sync_stock` 或带 standard 输出的 Yahoo 财报任务建立投影。可选 snapshotId、yahooRunId 固定两侧来源。period 支持 ANNUAL、QUARTERLY。metric 支持 revenue、assets、netIncome、grossProfit、operatingIncome、operatingCashFlow、capex。默认 exact 按日期严格对齐。monthEnd 仅在同月双方各有唯一日期、Yahoo 为月末且相差不超过七天时额外配对，保留两边日期并标记 aligned。difference 为 Investing 减 Yahoo 的精确十进制字符串。prefer 默认 yahoo，仅选择本次结果，缺值时回退；币种不兼容时不选择。当前 Investing 查询未提供财报币种，标记 UNKNOWN。未知币种及冲突值保留在归档中，不参与选值。financials 视图提供 flags，原始观测可通过 raw 查阅。monthEnd 仅使用可信 Yahoo 日期配对。口径、修订和日期仍需核对，所有对比均不保证历史时点可知性。
- 使用 `sync_yahoo` 清单 `{"symbols":["AAPL"],"datasets":["summary","calendar"],"includeDiscovery":false}` 后，details 指定原始 Yahoo 代码和 runId，读取 sp_earnings、earnings、filings、officers、insiders、gaap、nonGaap、gaapTrend、nonGaapTrend、holdings、weights、actions、indexTrend 或 brokerages。两套日历分别返回 latestActual，present=false 表示没有找到对应数组。filings 是文件索引。


## 命令参考

```text
Usage: yahoo-stock-mcp <command> [options]

Commands:
  server                启动 MCP server（stdio，无参数时默认执行）
  db:init               创建本地 SQLite 数据库并应用全部迁移
  db:migrate            对已有 v6 数据库执行尚未应用的迁移
  db:import-yahoo       将 0.5.x SQLite 快照升级到独立目录
  sync                  从 Yahoo Finance / Investing.com 拉取股票数据到 SQLite
  schedule              运行显式预算的前台 Yahoo 调度切片
  probe                 运行只读 Yahoo 市场诊断
  analytics             检查、构建或查询可选版本化分析仓库
  version               打印版本号
  help [command]        查看总帮助或某个命令的帮助

Options:
  -h, --help            查看帮助
  -v, --version         打印版本号
```

运行 `yahoo-stock-mcp help sync`（或 `yahoo-stock-mcp sync --help`）查看 sync 的选项。
`--version` / `-v` / `version` 都会输出 `yahoo-stock-mcp <版本号>`。

## 从源码运行（开发 / 贡献）

```bash
npm install
npm run build       # TypeScript
npm run db:init     # 已有 v6 库改用 npm run db:migrate
npm run server      # stdio
```

## 数据库迁移

`db/sqlite/migrations/0001_initial.sql` 是唯一 canonical baseline。之后发布的结构变更放在
`db/sqlite/migrations/` 下，按编号顺序执行且发布后不可修改；已应用版本和 SHA-256 checksum 记录在
`schema_migrations`。新数据库使用 `db:init`，已有 v6 库使用 `db:migrate`。旧版 SQLite 数据库请按[从 0.5.x 升级](#从-05x-升级)操作。

SQLite 的 DDL 是事务性的：迁移要么整体生效，要么完全不生效。修改已发布的迁移文件会在下次运行时
因 checksum 不匹配而被拒绝。

## 客户端接入示例（Claude Desktop / Cursor / Codex）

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

> `command` 依赖 `yahoo-stock-mcp` 在 PATH 上（npm 全局安装后即满足）；若未全局安装，也可改用源码路径 `node /path/to/yahoo-stock-mcp/dist/cli.js server`。所有配置变量都带 `YAHOO_STOCK_MCP_` 前缀，避免与其它应用的 `DATABASE_URL` / `PROXY_URL` / `USER_AGENT` 冲突。

## 说明

- 全量同步：从 `YAHOO_STOCK_MCP_BARS_START_DATE`（默认 2000-01-01）拉全部日 K + 全部基本面 + 期权快照 + 新闻 + 数据清单（事件/内部人/分析师/盈利趋势/空头/基金等）。
- 增量同步：会围绕 `sync_state.last_bar_date` 重拉一小段近期日 K 并幂等 upsert，用于刷新盘中未收盘 K 线和数据源后续修正；同时刷新行情、比率、预测、新闻、期权快照与数据清单。
- 分钟线：`--intraday <1m|5m|15m|30m|60m>` 拉取最近 7 天分钟 K 到 `intraday_bars`（幂等 upsert）。
- 首次运行 `sync --sectors` 或 `sync_sectors` 时，空板块列表会初始化为 11 个 GICS 板块 ETF 和基准 SPY。已有配置会保留。可用 `get_sector_performance` 查询排名。
- `get_options` 默认读取 UTC 当天及以后到期的已入库合约。传入 `expiration`（`YYYY-MM-DD`）可查询指定到期日，包括已保存的历史合约。若库中合约均已到期，默认返回空列表。`get_option_quote` 每次直接从 Yahoo 按需拉取最新报价（含标的现价、可选到期日、行权价、方向过滤），无需先执行同步。
- 新闻采用规范化存储：共享文章元数据写入 `news_articles`，标的关联写入 `instrument_news`；同一篇 Yahoo 文章可以同时关联多个已同步标的，而不会重复保存文章内容。
- Yahoo 历史分红只有在数据源同时提供分红金额和除息日时才写入；缺失日期不会用本机当前日期补造。
- 所有写入均为幂等 upsert（`INSERT ... ON DUPLICATE KEY UPDATE`），可重复执行。
- Node HTTP 请求使用进程级共享限流（默认请求启动间隔 300ms，Yahoo 与 Investing Node transport 共用；并发调用会预留不同发送时隙），Yahoo crumb 缓存 25 分钟。

## 代理配置

`YAHOO_STOCK_MCP_PROXY_URL` 用于配置网络请求的正向代理。

支持：

```text
http://proxy.example:8080
https://proxy.example:443
http://user:password@proxy.example:3128
https://user:password@proxy.example:443
```

Investing GraphQL transport 对 HTTP / HTTPS 正向代理都使用 CONNECT 隧道。URL 中的用户名和密码会作为 HTTP Basic `Proxy-Authorization` 发送到 CONNECT 请求；用户名或密码中含保留字符时应进行 percent-encoding。

代理只是网络连通性配置，不是 challenge solver。若上游在有限的 transport compatibility profile 尝试后仍返回已识别的 challenge / access-denial 响应，provider 调用会失败并显式暴露该失败。

## 环境变量

| 变量 | 默认 | 说明 |
|---|---|---|
| `YAHOO_STOCK_MCP_SQLITE_PATH` | `db:init` 默认使用用户数据目录 | 为 sync 和 server 指定相同的 SQLite 文件绝对路径 |
| `YAHOO_STOCK_MCP_USER_AGENT` | Chrome 148 UA | 请求指纹 |
| `YAHOO_STOCK_MCP_REQUEST_DELAY_MS` | 300 | 请求间隔限流 |
| `YAHOO_STOCK_MCP_PROXY_URL` | 无 | 所有 Node fetch 请求使用的 HTTP(S) 代理，例如 `http://127.0.0.1:17890`；Yahoo 在大陆需配置 |
| `YAHOO_STOCK_MCP_BARS_START_DATE` | 2000-01-01 | 全量同步起点 |
| `YAHOO_STOCK_MCP_PRIMARY_PROVIDER` | yahoo | 两家都有值时以谁为准（yahoo/investing），另一家只补主源缺失的数据 |
| `YAHOO_STOCK_MCP_NEWS_COUNT` | 20 | 每次抓取的新闻条数 |
| `YAHOO_STOCK_MCP_OBJECT_ROOT` | `<sqlite>-objects` | 内容寻址的脱敏 gzip 对象目录 |
| `YAHOO_STOCK_MCP_WAREHOUSE_ROOT` | `<sqlite>-warehouse` | 可选不可变 Parquet 分析仓库目录 |
| `YAHOO_STOCK_MCP_PYTHON` | 本地 `.venv` 或 `python3` | 可选分析 worker 使用的 Python 解释器 |
| `QUANT_ENABLED` | 未设置 | 设为 `1` 时注册 Quant MCP 工具 |


## 从 v0.4.0 升级

v0.5.0 已移除 MySQL 支持，且**不提供**自动数据迁移。升级前请先备份 MySQL 数据库；想继续使用本项目，
就重新同步到 SQLite（重新同步不保证恢复全部历史数据），或留在 v0.4.x 继续读取旧数据。设置任何
`YAHOO_STOCK_MCP_DATABASE_URL` / `YAHOO_STOCK_MCP_DB_*` 变量都会让服务**拒绝启动**，而不是静默创建
一个空数据库。
