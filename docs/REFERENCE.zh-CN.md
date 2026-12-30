# 参考说明

[返回 README](../README.zh-CN.md) | [使用说明](./USAGE.zh-CN.md) | [English reference](./REFERENCE.md)

本文档收纳 README 中不需要长期占据首页的详细参考信息。

## 测试

```bash
# 无需数据库服务：使用本地 SQLite 文件，先执行 `yahoo-stock-mcp db:init` 初始化
# test:db 会自建并删除一次性临时库，需要 CREATE DATABASE 权限；配置的用户没有该权限时
# 设置 YAHOO_STOCK_MCP_TEST_ADMIN_DATABASE_URL
npm run test:cli        # CLI 行为：version / help / 未知命令处理（无需数据库）
npm run test:skills     # 校验 skills/ 结构与工具名引用，对照真实 tools/list（无需数据库）
npm run test:providers  # 数据源优先级与 provider 提取逻辑（无需数据库）
npm run test:indicators # 技术指标 fixtures 与边界情况（无需数据库）
npm run test:db         # 查询与迁移层：在一次性临时库中覆盖全部查询函数、LIMIT 绑定回归、legacy schema 重放
npm run test:db-bootstrap # 可选缺失数据库 bootstrap 集成测试（需 YAHOO_STOCK_MCP_TEST_ADMIN_DATABASE_URL）
npm run test:mcp        # 协议层：initialize/tools/list/tools/call 全工具端到端 + stdin 关闭退出
npm run test:yahoo-full # 无损捕获、目录、动态发现、分页、预算续跑和存储
npm run verify:yahoo-full -- --replay  # 离线验收器
npm run verify:yahoo-full -- --db /path/to/archive.db --runId "$RUN_ID"
npm run verify:yahoo-matrix -- --output matrix.json
npm test                # 全部测试组
```

`verify:yahoo-full -- --db` 在临时副本中从脱敏原文重新构建叶子，逐页比对 SQLite 和 stdio MCP 的原文、叶子和覆盖记录，并校验业务字段和任务计数。针对 v5 目录，还会核对独立保存的字段计划，从原文重建序列及回填请求，逐页比对 `get_yahoo_series` 的四种视图。退出码 0 表示通过，1 表示存在阻断项，2 表示仍有明确限制。源库正在变化时会拒绝验收。运行前把 `RUN_ID` 设为目标 run 的 ID，省略 `--runId` 可检查最新一次运行。

`verify:yahoo-matrix` 会访问真实上游。默认比较最近七个完整 UTC 日，也可以使用 `--from YYYY-MM-DD --to YYYY-MM-DD`。空数据、时间戳集合或 OHLCV 不一致、核心字段元数据缺失、已知有值的财报字段丢失都会导致失败。

测试使用独立的 `ZZTEST` 标的，跑完自动清理。`test:db` 进一步由 `scripts/test-db-isolated.ts`
创建并删除一次性临时库，在其中运行 `scripts/test-db.ts`，因此迁移重放不会改写配置的数据库。

## Skills

面向 Agent 的工作流位于 [`skills/`](../skills/README.md)：
`stock-research`、`technical-analysis`、`earnings-event-research`、`stock-data-setup`、
`sector-rotation`、`options-analysis`、`dividend-research`，共用同一份
[`data-policy`](../skills/references/data-policy.md)。每个 skill 的 `SKILL.md` 会列出所用工具，
`npm run test:skills` 会把这些工具名与运行中的 server 做核对。

## MCP 工具

| 工具 | 说明 |
|---|---|
| `sync_provider` | 归档 Investing 报价、快照、实验性日线或一页 Yahoo 补充数据 |
| `get_provider_data` | 离线读取归档数据。用 `view: "history"` 查找快照 ID，分页时用 `snapshotId` 固定版本 |
| `get_yahoo_details` | 按 `runId`、Yahoo 代码 `symbol` 和 `view` 读取已归档的摘要数组或财报日历 |
| `compare_providers` | 按股票代码、指标和报告期对比 Investing 与 Yahoo 财报数据，可用 `snapshotId` 和 `yahooRunId` 固定版本 |
| `sync_stock` | 全量/增量同步一只股票到 SQLite |
| `sync_yahoo` | 持久化 Yahoo 全量采集，支持显式范围、输出类型、预算和续跑 ID |
| `probe_yahoo` | 只读市场诊断，不写业务快照、不改变预算 |
| `get_yahoo_coverage` | 按 run/数据集查看任务、捕获、重建叶子、字节和缺口 |
| `get_yahoo_history` | 无损 JSON Pointer 叶子游标分页查询 |
| `get_yahoo_payload` | 分块读取脱敏原文，或读取单个精确 JSON Pointer 值 |
| `get_yahoo_series` | 按 runId 查询字段、模板、标的可用性和带口径的观测值，支持 offset 分页 |
| `get_yahoo_analytics` | 检查、构建（可选 `jobId` 续跑）或查询可选的版本化 DuckDB/Parquet 分析仓库；`latest`/`requireLatest` 落后时返回 `not_ready` 且不返回行 |
| `get_yahoo_catalog` | 内置全量目录和固定覆盖下限 |
| `search_symbol` | 搜索已入库标的 |
| `get_quote` | 最新行情 + 关键指标 |
| `get_bars` | 历史 K 线（1d/1wk/1mo） |
| `get_profile` | 公司资料 |
| `get_financials` | 三张财务报表 |
| `get_ratios` | 估值/财务比率 |
| `get_dividends` | 分红历史与摘要 |
| `get_analyst_forecast` | 分析师共识与目标价 |
| `get_earnings` | 盈利历史与预测 |
| `get_holders` | 机构持有人 |
| `get_news` | 新闻 |
| `get_options` | 期权链快照（同步入库后查询） |
| `get_option_quote` | 实时拉取期权行情（Yahoo 直连、按需、不依赖本地库）：标的报价 + 可选到期日/行权价/方向过滤 |
| `get_company_events` | 前瞻事件日历：下次财报日 / 电话会 / 除息日 / 派息日（Yahoo calendarEvents + Investing next_release_date） |
| `get_insider_transactions` | 内部人交易：高管/董事买卖、股数、金额（Yahoo insiderTransactions） |
| `get_analyst_actions` | 分析师升级/降级与目标价调整（Yahoo upgradeDowngradeHistory） |
| `get_earnings_trend` | 季度盈利预测趋势：EPS/营收预估、增速、近 7/30/60/90 天修正（Yahoo earningsTrend） |
| `get_recommendation_trend` | 分析师评级趋势（月度 strong buy/buy/hold/sell/strong sell） |
| `get_fund_holders` | 基金持有人（mutual fund ownership，Yahoo fundOwnership） |
| `get_short_interest` | 空头持仓快照：做空股数、short ratio、占流通盘比例（Yahoo defaultKeyStatistics） |
| `get_holder_breakdown` | 持股结构：内部人/机构占比、机构占流通盘、机构数（Yahoo majorHoldersBreakdown） |
| `get_intraday_bars` | 分钟级 K 线（1m/5m/15m/30m/60m，同步入库后查询） |
| `get_indicators` | 从库中 bar 计算 42 个技术指标（SMA/EMA/RSI/MACD/KDJ/BBANDS/ATR/ADX/OBV/…）：返回按日期对齐的序列 + 各通道最新值 |
| `list_indicators` | 指标自描述清单：分组、参数（默认值与范围）、输出通道、暖机长度 |
| `list_sectors` | 板块目录：11 个 GICS 板块 + SPY 基准，映射到 SPDR 板块 ETF |
| `get_sector_performance` | 板块轮动视图：各板块最新价 + 1d/5d/20d 涨跌幅排名 + SPY 基准对比 |
| `get_sector_members` | 板块成分股（板块 ETF topHoldings，含权重） |
| `sync_sectors` | 同步全部板块 ETF 行情（约 30 天 K 线）与成分股 |

这四个数据源工具均拒绝未知参数。离线重放最新的 Investing 快照时，调用 `sync_provider`，
仅传入 `dataset: "snapshot"`、`symbol` 和 `replaySnapshotId`（区分大小写）。省略 `replaySnapshotId` 会触发在线同步。

`get_financials` 会在各期的字段旁返回 `fieldSources` 和 `fieldValueBases`。数值依据为
`reported`、`restated` 或 `unknown`，用于标明胜出来源中的数值类型，不代表该数值在当时已经可知。

## 统一比率指标

Yahoo 与 Investing.com 的字段命名不同，部分百分比字段的单位也不同。同步与查询层会先把常用别名归一为稳定的公开 metric ID，再应用数据源优先级。例如：`pe_ttm`、`pe_forward`、`ps_ttm`、`pb_mrq`、`net_margin_pct_ttm`、`gross_margin_pct_ttm`、`operating_margin_pct_ttm`、`roe_pct_ttm`、`roa_pct_ttm`、`dividend_yield_pct_ann`、`payout_ratio_pct_ttm`。

ID 中带 `_pct_` 的指标统一按“百分点”存储，例如 `25.3` 表示 25.3%。已有数据库中的旧 provider 字段名会在读取时兼容归一；在配置的主数据源内部选择最新观测，副数据源仅用于填补缺失的 canonical metric。

## 技术指标

`get_indicators` 完全用 `daily_bars` / `intraday_bars` 本地计算，不依赖额外数据源，也不需要改表结构。

共 42 个指标，分七组：

- **趋势 / 均线（9）**：SMA、EMA、WMA、DEMA、TEMA、HMA、KAMA、BBANDS、SAR
- **动量（8）**：RSI、MACD、STOCH、KDJ、STOCHRSI、WILLR、CCI、MFI
- **振荡 / 趋势强度（9）**：ADX、ROC、MOM、CMO、TRIX、ULTOSC、AROON、AO、KST
- **量能（6）**：VWAP、OBV、ADL、ADOSC、CMF、FI
- **波动率（5）**：TRANGE、ATR、NATR、STDDEV、ANNVOL
- **价格变换（4）**：TYPPRICE、MEDPRICE、WCLPRICE、AVGPRICE
- **回归（1）**：LINEARREG（回归值、斜率、截距、外推、±k 标准误通道）

约定：

- 默认 `basis=adjusted`，用 `adjClose/close` 等比缩放 OHLC；日内 bar 恒为原始价。
- 公式对齐 TA-Lib 惯例；有意偏离的部分（RSI/STOCH/KDJ/WILLR 在退化窗口的取值、滚动 VWAP、首根 bar 的 TR）在对应实现的注释与指标说明里标注。
- 想知道每个指标的参数与取值范围，直接调 `list_indicators`。

## 数据清单（Data Checklist）

面向"关注行情、提前布局"场景，在原有个股基本面基础上新增以下数据维度，全部由 **Yahoo quoteSummary / Investing GraphQL** 现有接口获取：

| 维度 | 表 | 数据源 |
|---|---|---|
| 前瞻事件日历 | `company_events` | Yahoo `calendarEvents` + Investing `next_release_date`（下次财报/除息/派息） |
| 内部人交易 | `insider_transactions` | Yahoo `insiderTransactions` |
| 分析师动作 | `analyst_actions` | Yahoo `upgradeDowngradeHistory`（升级/降级/目标价调整） |
| 盈利预测趋势 | `earnings_trend` | Yahoo `earningsTrend`（季度 EPS/营收预估 + 近 7/30/60/90 天修正） |
| 评级趋势 | `recommendation_trend` | Yahoo `recommendationTrend`（月度评级分布） |
| 基金持有人 | `fund_holders` | Yahoo `fundOwnership` |
| 空头持仓 | `short_interest` | Yahoo `defaultKeyStatistics`（sharesShort/shortRatio/占流通盘） |
| 持股结构 | `holder_breakdown` | Yahoo `majorHoldersBreakdown`（内部人/机构占比） |
| 分钟线 | `intraday_bars` | Yahoo chart v8（1m/5m/15m/30m/60m） |
| 板块目录与轮动 | `sectors` / `sector_members` | GICS 11 板块 + SPY 基准，板块 ETF（XLC..XLU/SPY）行情 + `topHoldings` 成分股权重 |

> 指数 / ETF / 跨资产（如 `^GSPC`、`^VIX`、`SPY`、`TLT`）可直接当作标的同步：Yahoo 原生支持指数行情，Investing 侧失败会被自动跳过，不影响 Yahoo 数据落库。

