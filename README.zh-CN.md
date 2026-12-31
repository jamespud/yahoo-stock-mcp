# yahoo-stock-mcp

[![npm version](https://img.shields.io/npm/v/yahoo-stock-mcp.svg)](https://www.npmjs.com/package/yahoo-stock-mcp)

[English](./README.md) | [中文](./README.zh-CN.md)

> **非官方 Provider / 数据使用提示**
>
> 本项目中的 Yahoo Finance 与 Investing.com 集成均为非官方集成。本项目与 Yahoo、Investing.com / Fusion Media 不存在隶属、赞助、背书或授权关系。
>
> 上游数据的访问、存储、复用或再分发可能受服务条款和数据许可限制。用户需要自行判断其使用方式——包括全量历史同步、`sync --all`、本地留存及下游使用——是否符合适用的服务条款、数据许可和法律要求。本项目不会授予任何上游数据权利。
>
> **Provider 访问规范：** transport compatibility 仅可使用协议层的普通兼容选项，例如标准 TLS 版本选择、正常的 HTTP header 大小写以及用户主动配置的正向代理；允许在有限的受支持 TLS profile 之间做 bounded fallback。项目不得实现 CAPTCHA / JavaScript challenge 求解、IP / 账号 / 身份轮换、凭据伪装，或以突破明确拒绝为目的的无限重试。已识别的 challenge / access-denial 响应必须作为 provider 失败显式暴露。
>
> 服务条款可能变化；请根据实际司法辖区和使用场景查看最新的 [Yahoo Terms of Service](https://legal.yahoo.com/us/en/yahoo/terms/otos/) 与 [Investing.com Terms and Conditions](https://www.investing.com/about-us/terms-and-conditions)。

这是一个股票市场数据 MCP server，通过 Yahoo Finance 与 Investing.com 的非官方集成获取数据，写入本地 SQLite，并通过 MCP tools 查询。

## v0.6.0 发布说明

**从 0.5.x 升级时**，先停止写入，按[离线导入步骤](docs/USAGE.zh-CN.md#从-05x-升级)将 SQLite 快照导入新目录，再切换 MCP 配置并重启。已有数据的旧库无法通过 `db:migrate` 原地升级。请保留原库以便回退。

**请检查定时同步脚本。** `sync --full` 现在默认使用 Yahoo `all`，批量同步也一样，请求量和存储开销可能大幅增加。仅需核心数据时使用 `--full --yahoo compact`，扩大采集范围前可用 `--dry-run` 预估请求量。

本版新增 Yahoo 断点续采、分钟线修订复核和可选的时点分析仓库。Alpha 研究支持实验登记和滚动验证，解读结果前请查看[研究限制](docs/QUANT_ALPHA_STATUS.md)。

## 核心能力

- 同步行情、基本面、比率、分红、盈利、持有人、新闻、期权、事件和板块数据；
- 支持 Yahoo 激进全覆盖：3,559 个模板候选键、旧版财报字段和股本历史、返回的全部期权到期日、所有图表周期、市场/行业/筛选器遍历、公开同源接口发现、有限窗口 WebSocket 推送、内容寻址 gzip 归档与按需重建 JSON Pointer 叶子、冻结范围运行和预算续跑（[模式与资源开销](docs/USAGE.zh-CN.md#yahoo-激进全覆盖)）；
- 提供可选 DuckDB/PyArrow 分析仓库，支持成员、日线、财报、期权、新闻的时点查询和严格的 Quant 日线研究输入（[Quant 研究](docs/QUANT_ALPHA_RESEARCH.md)）；
- 将归一化后的数据存入本地 SQLite，并通过 MCP tools 暴露；
- 基于本地 bar 计算 42 个技术指标；
- 标准日线和分钟线使用 Yahoo，支持显式查询独立的 Investing 日线归档；
- 支持 scheduled live-provider contract 健康检查；
- 提供面向 Agent 的 [skills](./skills/README.md)，把这些 tools 组织成可复用的研究工作流。

## 文档

- **[使用说明](./docs/USAGE.zh-CN.md)** — 安装、数据库、同步命令、MCP 客户端配置、环境变量和代理配置。
- **[参考说明](./docs/REFERENCE.zh-CN.md)** — MCP tools、测试、指标、统一 metric 和完整数据覆盖。
- **[Skills](./skills/README.md)（英文）** — 可安装的 Agent Skills：公司、板块、期权、分红、财报与技术研究工作流，含验证方式。
- **[English usage](./docs/USAGE.md)** / **[English reference](./docs/REFERENCE.md)**

## Codex Plugin

仓库同时提供 portable Agent Plugin，把 10 个 Skills 与 MCP server 配置打包在一起。先把仓库添加为
Codex marketplace source：

```bash
codex plugin marketplace add jamespud/yahoo-stock-mcp
```

然后在支持的 Plugins Directory 中安装 **Yahoo Stock MCP**。插件内的 stdio server 会启动与
plugin manifest 版本一致的 npm 包。需要 Node.js >= 22.13 以及本地 `YAHOO_STOCK_MCP_*` 配置；
新库先执行 `db:init`，再将客户端的 `YAHOO_STOCK_MCP_SQLITE_PATH` 指向同一文件。数据库和代理凭据不会写入
插件文件。若只安装 Skills，请查看
[skills/README.md](./skills/README.md)。

## 数据源

- **Yahoo Finance（非官方）：** K 线、quoteSummary、期权、新闻、fundamentals-timeseries。
- **Investing.com（非官方）：** GraphQL 行情、三表、比率、分红、预测、盈利、公司资料、高管和持有人。
- **K 线默认使用 Yahoo。** `get_bars` 和日线 `get_indicators` 可传 `source: "investing"` 使用独立归档。数据不进入 Quant。历史直连仍为实验功能，实测 HTTP 403。详见[使用说明](docs/USAGE.zh-CN.md)。

默认以 Yahoo 为优先 provider，Investing 只补缺失数据。设置 `YAHOO_STOCK_MCP_PRIMARY_PROVIDER=investing` 可反转优先级。

## Investing 可用性

Investing 集成使用原生 Node transport，带有限的 TLS compatibility profile，并支持可选的 HTTP/HTTPS 正向代理。它不会求解 challenge 页面。若受支持 profile 仍被拒绝或 Investing 不可达，provider 失败会被显式暴露，sync 可能返回 `partial`。

scheduled live-provider canary 会 hard-gate Yahoo 以及 Investing 的数据契约/单位回归；但 Investing 的网络或访问可用性可能报告为 `DEGRADED`，因为 hosted runner 的出口可能独立被拦截。canary 仍是低频健康检查，不会把响应写入项目数据库，也不会发布数据 feed。

## 从 v0.4.0 升级

> **v0.5.0 是破坏性版本：已移除 MySQL 支持。** SQLite 成为唯一后端，本版本**不提供**自动数据迁移。

如果 v0.4.x 创建过 MySQL 数据库：

1. **先备份。** 升级不会动这个数据库，但 v0.5.0 也不会再读取它。
2. **想继续用本项目，就重新同步到 SQLite。** 请注意重新同步**不能保证**恢复全部历史数据——
   部分历史 K 线、新闻和财务观察值可能已无法从上游重新取得。
3. **想继续读取旧数据，就留在 v0.4.x。** 新旧安装可以并存。

一次性 MySQL → SQLite 迁移工具**已推迟**，不属于 v0.5.0。v0.4.0 的历史 schema 保留在仓库
`scripts/mysql-to-sqlite/fixtures/` 下供将来使用，不会进入 npm 发布包。

如果仍设置着 `YAHOO_STOCK_MCP_DATABASE_URL` 或 `YAHOO_STOCK_MCP_DB_*`，服务会**拒绝启动**并给出
提示，而不是静默创建一个空数据库。

## 运行要求

- Node.js >= 22.13
- 使用本地 SQLite 文件，无需外部数据库服务
- provider 访问受上方提示及上游条款约束

安装和命令请继续阅读 **[docs/USAGE.zh-CN.md](./docs/USAGE.zh-CN.md)**。

### 量化研究平台

通过 `public-data` 同步和校验 [18 个公开数据集](./docs/PUBLIC_DATA.zh-CN.md)，包括 SEC、FRED/ALFRED、Cboe 和 FINRA。设置 `YAHOO_STOCK_MCP_PUBLIC_DATA_DIR` 可启用 MCP 只读查询，无需开启量化工具。

可选 Python 量化运行时提供类型化 DSL/DAG 编译、多周期 Point-in-Time 数据、异步共享资金组合回测、显式企业行动、绩效分析和不可变 Parquet 结果；支持有界网格优化、Walk-forward、横截面筛选及受限 NumPy 计算路径。Python 生命周期策略通过由操作者固定镜像的可选 Docker 沙箱执行。通过 `QUANT_ENABLED=1` 开启量化工具；安装、示例及研究版本边界见 [量化运行时说明](quant/README.md)。本地 Yahoo OHLC 默认标记为价格口径未核实，订单回测前需要调用者明确声明已确认原始历史价格。
