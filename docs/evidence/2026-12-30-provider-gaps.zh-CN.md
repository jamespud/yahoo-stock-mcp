# Yahoo 与 Investing 数据缺口审计

2026-12-30 UTC · yahoo-stock-mcp v0.6.0 · 基线 b3f7f58

**最值得先修的是 Yahoo 盈利日历时效和 Investing 盈利主键冲突。** 随后可直接扩充 Investing 季度三表和历史期数，再增加 Yahoo 分析师评分、市场事件及新闻稿。现有 Investing 财报接口已能显著增加财报观察数，行情备用源仍未验证。

本文以仓库能否稳定、主动请求某类数据为准。某个历史库是否碰巧归档过相关网页，需另查该库的 capture。研究范围是公开金融数据和仓库现有服务能力，不含账户、组合、交易或付费专属内容。样本和目录不能证明两个站点的全部数据边界。

## Yahoo

### 1. 已请求但过期的盈利日历

[生产请求](../../src/providers/yahoo-catalog.ts#L258)向 `/v1/finance/visualization` 发送 `earnings`。固定 ticker、六个列名、起始偏移和降序排序，只改变实体。下表取首 50 行中代码匹配且实际 EPS 非空的最新日期。

| 代码 | earnings | sp_earnings | 2026 年实际 EPS 行数变化 |
|---|---|---|---|
| AAPL | 2025-05-01 | 2026-11-02 | 0 → 4 |
| MSFT | 2025-04-30 | 2026-10-28 | 0 → 4 |
| JPM | 2025-04-11 | 2026-10-13 | 0 → 4 |
| 0700.HK | 2025-05-14 | 2026-11-18 | 0 → 4 |

八次请求全部 HTTP 200。[日历响应校验](../../src/services/yahoo-validation.ts#L241)只验证行数组结构。AAPL 旧实体报告 127 条，新实体 113 条，直接切换会有历史回退风险。建议保留两者的来源、时间口径及历史覆盖，先核对重叠报告期的 EPS 定义和事件日期。新增新鲜度检查应限定在该数据集，不能推断其他财报接口也过期。日期为响应字符串前十位，不代表首次公开时间。

### 2. 目录没有独立请求的可用数据

| 数据与入口 | 真实响应证据 | 使用边界 |
|---|---|---|
| 宏观日历 economic_event | 复测 total 533（初测 534），前两页有国家、指标名、前值和 57 个实际值 | 共识预期两页均空，不能据此构造预期差 |
| IPO 日历 ipo_info | total 212，前两页有证券代码、公司、交易类型、日期、币种，78 个交易所值 | 发行价格、股数和申报日期在样本中为空，不能称为完整发行数据库 |
| 拆并股日历 splits | total 1,041，前两页均有新旧股数及期权标志 | 区别于 chart 已有的单标的历史拆股。市场日历记录可能跨交易所重复 |
| 逐机构分析师评分 /v2/ratings/ | AAPL 25 行、JPM 13 行，均匹配代码，有方向、目标价评分、综合分和评级。AAPL 23 行有当前目标价 | QQQ、0700.HK、VFIAX 均返回 0 行。与已有评级变动历史和推荐趋势分开保存 |
| 公司新闻稿、新闻及综合流 financeTickerList | 初测 AAPL 的 search 首屏有 49 个不同 UUID，独立新闻稿流 2 个 UUID 均未见于其中。复测 search HTTP 200 但提取到 0 个 UUID，不能用这轮差集估算增量。新闻和综合流分别可用游标读两页 | search 本身[还有扩容和翻页](../../src/services/yahoo-pages.ts#L635)，不据首屏差集推断最终归档缺失。应按 UUID 和来源核对并去重 |
| 盈利事件附加列 | AAPL 旧实体首屏 startdatetimetype、intradaymarketcap 各 50 个非空值，eventname 仅 1 个 | 未证明市值为事件当日历史值 |

三个市场日历使用相同日期过滤参数（gte 2026-11-01，lt 2026-12-30），每类只抽 offset 0、50 两页。total 是服务返回的匹配量，未验证全量唯一性。宏观首屏时间字符串包含 12 月 30 日，落库前应核对时区和边界。列统计按非 null 计数。[Yahoo 日历页面](https://finance.yahoo.com/calendar/)及 [yfinance 日历定义](https://github.com/ranaroussi/yfinance/blob/main/yfinance/calendars.py)用于识别候选请求。另参考 [评级](https://github.com/ranaroussi/yfinance/blob/main/yfinance/scrapers/quote.py)和[新闻](https://github.com/ranaroussi/yfinance/blob/main/yfinance/base.py)的公开客户端实现。评分和新闻是独立只读实验，尚未纳入生产[请求白名单](../../src/providers/yahoo-transport.ts#L382)、预算及归档。

### 3. 已能取到，但标准查询没有完整使用

当前[目录](../../src/providers/yahoo-catalog.ts#L55)包含 45 个摘要模块、13 个行情周期和 1,146 个静态财务候选键（997 核心、149 探测）。[模板目录](../../src/providers/yahoo-series.ts#L56)还会补充估值、股本和动态字段，不能用静态键数当作实际有值字段数。全目录 summary 实测如下。

| 样本 | 返回模块数 | 值得从归档进一步利用的数据 |
|---|---:|---|
| AAPL | 36 | SEC 文件索引 83、高管 10、内部人持股 10、GAAP 和非 GAAP 历史各 4，另有对应趋势 |
| JPM | 36 | SEC 文件索引 67、内部人持股 10、公司行动 1 |
| 0700.HK | 33 | 高管 10、内部人持股 5、GAAP 和非 GAAP 历史各 4 |
| QQQ | 11 | 前十大持仓、11 项行业权重 |
| VFIAX | 11 | 前十大持仓、11 项行业权重、133 个 brokerages 数组元素 |

模块存在不保证每个叶字段有效。SEC 记录是索引，未证实包含全文。内部人持股区别于已投影的内部人交易。行业 ETF 有专门的成分投影，不能据前十项恢复全部成分及历史权重。

[常规股票刷新](../../src/services/yahoo-stock-refresh.ts#L38)限定为报价、摘要、行情、财务、期权和搜索，轻量模式还会[缩小摘要和行情范围](../../src/services/yahoo-full.service.ts#L88)。市场时间、榜单、行业、筛选、相关标的、研究洞察、日历、发现及实时流应按范围显式采集。[标准投影](../../src/services/yahoo-project.ts#L851)只处理部分数据集，原始归档可通过 get_yahoo_history 和 get_yahoo_payload 读取。期权已经能展开当次返回的到期日，过去未采集时点的完整历史链和逐笔盘口仍无证据能回补。

## Investing

### 4. 三表直接扩充实验

[现有 GraphQL](../../src/providers/investing.ts#L213)选择利润表 22、资产负债表 17、现金流 16 个字段及 27 个比率。对同一 Investing ID 先运行生产快照，再保留原字段集合，把三表各扩至年度 20 期和季度 20 期。原请求只有利润表年、季各 8 期，另两表仅年度各 6 期。

按标的、表、周期、报告日期、字段键去重，只计有日期且值为有限数字的单元格。比较的是原始响应键集合，未验证所有数值和单位一致性。

| 标的 | 当前 | 扩展 | 新增 | 其中新增季度资产负债表和现金流 | 原有键丢失 |
|---|---:|---:|---:|---:|---:|
| AAPL | 527 | 2,032 | 1,505 | 572 | 0 |
| MSFT | 539 | 2,124 | 1,585 | 619 | 0 |
| JPM | 432 | 1,810 | 1,378 | 586 | 0 |
| BRK-B | 495 | 2,006 | 1,511 | 633 | 0 |
| 合计 | 1,993 | 7,972 | 5,979 | 2,410 | 0 |

四股每种表和周期均有 20 个不同报告日。新增中另有 3,569 个来自既有表的更深历史。这是样本中的可得下界，未测最大上限，也未证明新增均为 Yahoo 所缺。QQQ 两次都没有公司三表，需按资产类别判定空值。现有解析器只处理四组报表，新增季度别名需同步调整[解析和单位校验](../../src/providers/investing.ts#L272)。

### 5. 其他已验证的漏取或丢弃

- **年度盈利和预测**。AAPL、MSFT、JPM 将 yearsBack/yearsForward 从 1/2 调到 10/5，均从 3 个报告年扩至 13 个，有实际 EPS 的年份从 1 增至 10。未来五年未全部得到。四只股票现有解析各生成 7 条盈利记录，却只有 6 个年月键。[年度固定为 12 月](../../src/providers/investing.ts#L340)，与[季度共用写入键](../../src/services/sync.service.ts#L416)。须先区分财年、季度和实际结束日期。
- **分红**。AAPL、MSFT、JPM、QQQ 均从当前请求上限 20 扩到 40 个不同除息日，40 条都有拆股调整金额。现有解析仅保留 div_amount。BRK-B 无分红记录。持有人 limit 增至 50 仍仅返回 20，不能承诺扩容。
- **已有快照未消费字段**。四股 EPS 预测历史分别为 107、113、82、16 条，高管分别 9、12、13、13 人（顺序同上表）。四股和 QQQ 均返回最新价、52 周高低点及机构持有股数和市值。[同步服务](../../src/services/sync.service.ts#L345)仅保存部分信息，[报价读取](../../src/services/query.service.ts#L51)依赖 Yahoo。预测历史的 date 含义尚待核实，不能直接作为当时可知的预测序列。
- **跨市场**。BRK-B 解析为 NYSE 的 BRK.B。0700.HK 和 7203.T 以 Yahoo 代码查询 ALIAS 均未命中。不能推定 Investing 没有这些公司。应核验交易所、币种、类别和长期 ID，现有报表币种固定为 USD。
- **独立证据**。财报和比率按[来源优先级合并](../../src/services/sync.service.ts#L129)，同键两份原值无法靠标准表完整复原。新采集应同时记录请求、原始报告、采集时间、修订时间、来源和单位，研究时单独判断历史可知性。

### 6. 公开可见，采集通道尚未证实

[历史行情](https://www.investing.com/equities/apple-computer-inc-historical-data)、[拆股](https://www.investing.com/equities/apple-computer-inc-historical-data-splits)、[期权](https://www.investing.com/equities/apple-computer-inc-options)、[技术分析](https://www.investing.com/equities/apple-computer-inc-technical)均有产品页面。AAPL 2026 年 11 月 Daily 的 historical REST 实验返回 403。项目原生传输只服务 GraphQL 主机。未证实日线、分钟线、历史期权、历史隐波或实时备用行情可以稳定取得。

另有[宏观日历](https://www.investing.com/economic-calendar/)、[利率概率](https://www.investing.com/central-banks/fed-rate-monitor)、[全球国债](https://www.investing.com/rates-bonds/world-government-bonds)、[全球指数](https://www.investing.com/indices/major-indices)等产品。现有股票快照没有专门采集这些数据，也没有独立新闻流。网页展示不证明接口授权、历史深度或稳定性，不纳入实测增量。

### 7. Investing 日线直连补测

以下为扩展测试，独立于原始统计。目标是在没有客户端页面文本的情况下从 Investing 直接取回多日 OHLCV。只检查 Investing 上游，公开代码仅用于辨认请求格式。

| 路径 | 实际观察 | 可用范围 |
| --- | --- | --- |
| GraphQL investingAsset | 临时库 4 条 quote 和 6 条 snapshot 的原始 marketData 仅含 latestPrice、high52Week、low52Week | 能核验标的和最新报价，未取得历史序列 |
| 按日期查询的 historical | AAPL 与 QQQ 均返回 HTTP 403，QQQ 在 GraphQL 解析为 651 后失败 | 直连解析及入库只有模拟响应测试 |
| 图表 historical/chart | 按[公开示例](https://github.com/truflation/truflation/blob/01b199fffc2e0a3c91ad0a02e8d282b0a21fceac/examples/investing_com.py)用 AAPL 6408 发起一次 GET，HTTP 403，text/plain，正文仅为三个字符 `403` | 无法验证图表响应结构和历史深度 |
| 英文历史网页导入 | 临时库 AAPL、QQQ、BRK-B 各一批 client_page，各 21 日 | 已验证本地读取，未验证服务端自动回补 |

图表请求使用 `https://api.investing.com/api/financialdata/6408/historical/chart?period=MAX&interval=P1D&pointscount=120`，经项目 httpFetch 发送，未跟随重定向。两种 HTTP 路径均没有返回能说明拒绝原因的错误详情。没有将图表路径加进运行时回退链。

[官方 API 说明](https://www.investing-support.com/hc/en-us/articles/115005473825-Do-You-Offer-API-Access-at-Investing-com)明确没有公开 API。[图表组件](https://www.investing.com/webmaster-tools/technical-charts)提供嵌入展示，[官方导出说明](https://www.investing-support.com/hc/en-us/articles/52127806086289-Saving-a-Chart-Image-and-Exporting-Chart-Data)列出的 CSV 下载需要 InvestingPro。这些资料均未给出可用的历史 GraphQL 操作。公开检索无匹配不能证明该操作不存在。

直连验收需要保存成功的 Investing 响应，核对 ID、日期范围、价格和成交量，并从同一 snapshotId 回读。网页导入、最新价匹配和模拟数据均不能证明直连成功。

## 复现和验收

[只读脚本](provider-gaps.mjs)依赖锁文件中的 tsx。使用可用的网络出口，此次通过本机正向代理执行。脚本只打印统计及公开标识，不写业务库。归档的[逐次统计](2026-12-30-provider-gaps.jsonl)前 54 条来自完整复测，末尾 initial/ 前缀为初测中用于对照的精选记录，重跑结果可能变化。

```bash
YAHOO_STOCK_MCP_PROXY_URL=http://127.0.0.1:17890 node --import tsx docs/evidence/provider-gaps.mjs > /tmp/provider-gaps.jsonl
```

复核时先排除 failed、非预期 HTTP 错误和 GraphQL errors，再核对 expanded 中每表 cells = baseline + extra − lost。12 期单字段对照的三个数字分别为返回报告数、有值报告数和不同有效日期数。新闻 notInSearch 只比较首屏。日历列统计和样本数量均为观测值，不能作为未来固定通过阈值。
