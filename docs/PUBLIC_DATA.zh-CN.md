# 公开数据接入与本地快照

从仓库根目录运行。Python 3.12+、curl 和 quant 已锁定的依赖即可。此工具直接访问官方来源，独立于服务数据库、调度器和 Alpha 注册表。数据仅存本地，开始批量下载前请核对各来源的留存与使用许可。不要提交原始文件、凭据或导出的研究数据。

## 主 CLI 与 MCP

完成项目依赖安装后，在仓库根目录运行以下命令。示例只访问美国财政部，无需 SEC 身份信息。

```bash
npm run build
uv sync --project quant --locked --extra warehouse
node dist/cli.js public-data sync .cache/public/rates01 --only treasury real_yields --years 2025
node dist/cli.js public-data verify .cache/public/rates01
node dist/cli.js public-data catalog .cache/public
node dist/cli.js public-data query .cache/public --request '{"snapshot":"rates01","dataset":"treasury","limit":5}'
```

主 CLI 支持下文 Python 模块的全部子命令。默认优先使用项目内的 `quant/.venv`，也可以设置 `YAHOO_STOCK_MCP_PYTHON` 指向已安装依赖的解释器。同步和校验可独立于 SQLite 运行。

给已配置好 SQLite 的 MCP 服务设置环境变量 `YAHOO_STOCK_MCP_PUBLIC_DATA_DIR`，值为快照父目录的绝对路径（示例中为 `$PWD/.cache/public` 展开后的路径）。重启后提供以下只读工具，无需设置 `QUANT_ENABLED`。仅指定可向客户端公开的目录，所有符合条件的直接子目录都会可见。快照名称以字母、数字或下划线开头，可包含点和连字符，最长 128 字符。未发布的 `.partial` 目录及链接目录不可查。

- `list_public_data` 空参数列出快照、数据集、日期范围和行数。传入 `{"snapshot":"rates01","dataset":"treasury"}` 列出分区键。
- `get_public_data` 接受上例 `query` 的 JSON。可加 `key`、观测日闭区间 `start` 和 `end`、可用日截止日期 `asOf`（纽约日末）以及按列精确匹配的字符串对象 `filters`，如 FINRA 的 `{"symbol":"AAPL"}`。日期均为 YYYY-MM-DD。默认按观测日降序返回，省略 `asOf` 时保留所有版本。

两个工具都支持 `limit`（1–100）和 `offset`。下一页使用返回的 `nextOffset`，为空时已读完。查询会读取所选分区后再分页，大数据集建议指定 `key`。MCP 不提供下载或写入操作。使用 `npm run test:public-data` 可通过离线样本验证 CLI 和 MCP。

## 第一次同步

```bash
uv sync --project quant --locked --extra warehouse
source quant/.venv/bin/activate
# 可选。未设置时使用直连。
export YAHOO_STOCK_MCP_PROXY_URL=http://127.0.0.1:17890
# 仅 SEC 需要。按提示输入真实的项目名称和联系邮箱。
read -r -s -p 'SEC User-Agent (project and contact email) ' SEC_USER_AGENT
export SEC_USER_AGENT
python -m stock_quant.public_data sync .cache/public/run01 \
  --ciks 320193 789019 1045810 \
  --settlements 2026-12-15 --volumes 2026-12-28 2026-12-29 \
  --years 2024 2025 2026 --vintages 2025-12-31 --through 2026-12-30
unset SEC_USER_AGENT
python -m stock_quant.public_data verify .cache/public/run01
```

每次选择新目录。目录内保留原始响应、请求参数、UTC 采集时间、SHA-256、分区行数、日期范围及压缩 Parquet。校验通过后整个目录一次发布。中断后用原参数加 `--resume`，会核对计划和已下载响应并继续。跨日恢复时固定原来的 `--through`。一个目标目录只运行一个写进程。若来源返回损坏的成功响应，请用新目录重采。脚本不自动切换代理，不重试访问拒绝。对已发布目录执行 verify 可以核查文件和清单的一致性，不能证明上游覆盖完整。

一次只更新部分来源时，使用 `--only` 指定集合。每次运行独立保存，读取时显式指定目录。不同快照不会自动合并。

```bash
python -m stock_quant.public_data sync .cache/public/market01 --only cboe french nasdaq
python -m stock_quant.public_data sync .cache/public/jobs01 --only alfred \
  --series UNRATE PAYEMS --vintages 2020-06-15 2021-06-15
python -m stock_quant.public_data read .cache/public/jobs01 alfred --as-of 2020-06-15 --limit 4
python -m stock_quant.public_data read .cache/public/run01 companyfacts --key 0000320193 --as-of 2025-12-31
```

## 研究读取

```python
from stock_quant.public_data.snapshot import read

root = ".cache/public/run01"
facts = read(root, "companyfacts", as_of="2025-12-31", key="0000320193")
assets = facts.query("taxonomy == 'us-gaap' and concept == 'Assets' and unit == 'USD'")
print(assets.sort_values(["date", "filed"]).tail())
macro = read(root, "alfred", as_of="2025-12-31")
print(macro.sort_values("date").groupby("series").tail(1))
```

`read` 返回 pandas DataFrame。无截止日会返回所有版本，适合核对和事后归因。指定 `as_of` 时按纽约自然日结束过滤 `date` 和 `available_date`，不能用于同日开盘或盘中决策。返回空集表示缺少满足条件的记录，切勿用当前值补齐。

| 数据集 | 范围、单位与版本语义 |
|---|---|
| submissions | 按十位 CIK 获取近期及历史分卷。保留申报编号、表单、报告日期、接受时间与文档名。CIK 表示发行人，不能当作历史证券代码。 |
| companyfacts | 同时选 submissions。保留分类、科目、单位、起止期间、申报编号和修订版本。按发行人和申报编号关联，无法关联的记录仅供无截止日查看。金额和股数保留原单位，数值列为浮点，精确值见原始 JSON。 |
| alfred | 每个指定版本日逐项下载，可用 --series 选子集。截止查询仅取各序列不晚于截止日的最近一次已下载版本。离散版本不代表两次采样间的每次修订。 |
| fred | 16 个当前版本序列，保持原始指标单位。缺失值不填充，不保证与 ALFRED 历史深度一致。 |
| cboe | 11 个指数，有的只提供收盘值。保留报价单位。 |
| short_interest | 按结算日全市场分页，保留拆股及修订标志、前期和本期仓位、成交量、回补天数。日期必须为已发布的有效结算日。 |
| short_volume | 按交易日下载 CNMS 文件，校验尾行。可包含小数股，报告范围有限，无法据此推算新增空头仓位。 |
| nasdaq | 同步两份当前目录，保留文件时间、交易所、ETF、测试证券等标志。每日另存可比较变化，无法从当前文件恢复历史成分或推断退市收益。 |
| treasury | 按年抓取名义曲线，按日期和期限存储，单位为百分数。跳过空值和展示用重复列。 |
| french | FF5 和 RF 日收益，已从百分数除以 100，单位为小数。 |
| sofr | 自 2018-04-02 到 --through 的官方 SOFR，按生效日记录，利率单位为百分数。--through 仅影响 SOFR 和 EFFR。 |

SEC 采用申报日、接受时间对应的纽约日期和事实 filed 日中最晚者的下一自然日作为研究可见日期估计。保留全部可见版本，分析时需按科目、单位、期间和申报版本选择，不能把累计季度值直接相加。该日期无法证明 EDGAR 实际传播时间或当时 XBRL 提取状态。ALFRED 使用版本日。其余数据以本次最后一个响应的纽约采集日为可见日期，尤其不能把 FINRA 结算日、SOFR 生效日、FRED 观察日期当作发布日期。这些限制也适用于修订后的历史序列。该快照不会自动获得 Alpha 模型训练或样本外验证资格。

## 与已有 Yahoo 行情对齐

```bash
python scripts/public-data-example.py .cache/public/run01 /path/to/stocks.db .cache/public/qqq.csv
```

脚本只读打开 SQLite，以 Yahoo 日线为左表，按日期连接 VIX、VIX3M、VXN、FF5 与 RF，输出复权日收益、VIX/VIX3M 和扣除 RF 的日收益。可用 --symbol 选择已有股票。不会覆盖已有 CSV。这里只演示事后分析，未根据盘中可见时间生成交易信号，也不会填补因子发布滞后造成的空白。

## 第二批数据

默认同步范围仍为第一批。第二批可通过 `--only` 单独选择，或与第一批数据集一起列出。沿用前面的环境配置和真实 SEC 联系信息，以下示例选择 Apple、伯克希尔和 iShares Trust。参数中的 CIK 可省略前导零。

```bash
read -r -s -p 'SEC User-Agent (project and contact email) ' SEC_USER_AGENT
export SEC_USER_AGENT
python -m stock_quant.public_data sync .cache/public/run02 \
  --only form4 events8k holdings13f nport real_yields momentum effr \
  --ciks 320193 --managers 1067983 --funds 1100663 \
  --filed-from 2025-01-01 --filed-to 2026-12-30 --filing-limit 3 \
  --years 2016 2017 2018 2019 2020 2021 2022 2023 2024 2025 2026 \
  --through 2026-12-30
unset SEC_USER_AGENT
python -m stock_quant.public_data verify .cache/public/run02
python -m stock_quant.public_data read .cache/public/run02 holdings13f --as-of 2026-06-30 --limit 3
python scripts/public-data-example.py .cache/public/run01 /path/to/stocks.db \
  .cache/public/qqq-second.csv --second .cache/public/run02
```

SEC 选择范围按申报日期闭区间，每个 CIK、每类表单取最近 N 份（默认 1，最多 1,000），含修订申报。需要跨日恢复时固定申报起止日和 --through。优先读取近期目录，必要时继续读取历史分卷。表单按 CIK 和申报编号分区，行键含 line。修订版和原始申报独立保存，不自动汇总或覆盖。无符合条件的申报、缺少必需表格、只有持有记录而无交易的 Form 4、不支持的旧式纯文本、超过单响应 32 MB 上限等情况均会中止发布。建议先用小范围确认目标机构和表单。

| 数据集 | 输入及行含义 |
|---|---|
| form4 | --ciks 为发行人。保留普通及衍生证券交易、代码、方向、股数、价格、交易后持股、持有方式和申报层 10b5-1 标志。联合申报人列在 owners_json 中，每笔交易只记一行。原文脚注另见归档。 |
| events8k | --ciks 为发行人。将 Submissions 的 items 拆成事件条目，空条目保留申报及空值。date 为报告日，缺失时回退到申报日。仅含结构化元数据，不分析公告正文和附件。 |
| holdings13f | --managers 为管理人。解析 13F-HR 及修订，按封面核对行数和申报金额。按 2023-01-03 申报日期分界转换历史千美元和美元，保留 reported_value、usd_multiplier 和 value_usd。不要合并 CUSIP 相同但类别、期权方向或其他管理人不同的行。 |
| nport | --funds 为注册人。申报上限按注册人计算，可能覆盖不同基金。按 series_id、报告期、申报编号区分组合。保留币种、数量单位、美元市值、原始百分比权重和方向。净资产在各行重复，不能求和，权重不强制归一。 |
| real_yields | --years 指定年份，保留财政部 TC 实际收益率曲线的可用期限，单位为百分数。 |
| momentum | Kenneth French 日频 Mom，输出小数收益，缺失标记转为空。 |
| effr | 纽约联储 EFFR，自 2000 年查询至 --through。利率和目标区间以百分数表示。早期缺少成交额或分位数时留空。 |

Form 4、8-K 和 13F 采用与第一批申报相同的下一自然日可见性估计。N-PORT 可能在申报后延迟公开，保守使用本地采集日。其余三类宏观和因子数据同样按采集日处理。示例 CSV 增加 mom、effr_percent、real_10y_percent 三列，仅供事后分析。

```python
from stock_quant.public_data.snapshot import read

root = ".cache/public/run02"
holdings = read(root, "holdings13f", as_of="2026-06-30")
print(holdings.groupby(["cik", "date", "accessionNumber"]).value_usd.sum())
funds = read(root, "nport")
print(funds.groupby(["series_id", "date", "accessionNumber"]).size())
```

## 历史申报特征与固定对照实验

可对单一发行人的完整 `submissions` 分区按纽约日末计算活动计数。输入必须包括历史分卷，不能用限制最近 N 份的申报样本替代。统计区间为左开右闭的日历日，修订有独立申报号。未见任何申报时返回缺失，已观察到历史但窗口内无相应记录时返回零。可用日缺失的申报不计入。

```python
from stock_quant.public_data.snapshot import read
from stock_quant.public_data.activity import filing_counts

history = read(".cache/public/run01", "submissions", key="0000320193")
print(filing_counts(history, ["2024-12-31", "2025-12-31"], delay=7))
```

特征包括 30/90 日 8-K 数、30 日 2.02、90 日 5.02 和 8.01 条目对应的申报数、30 日 Form 4 数、365 日 NT 10-K/Q 和 10-K/Q 修订数。Form 4 只计申报频率，不能推断买卖方向。delay 为在快照估算可见日期上追加的自然日数。

`scripts/public-activity-study.py` 是专用开发实验，绑定本机 foundation-v1 的 panel.parquet 和 inputs.npz 指纹，仓库不分发这些行情文件。在仓库根目录激活 quant 环境后执行以下命令，第二个路径为已生成的 SEC 分批快照目录，第三个路径须为新目录。

```bash
python scripts/public-activity-study.py \
  ~/service/yahoo-stock-mcp/research/foundation-v1 \
  .cache/public/edgar-study .cache/public/edgar-study/replay01
```

默认离线。首次采集需设置 SEC_USER_AGENT 并加 --download，缺少的批次按固定计划下载或续传。按 2016 年末具备 CIK 的合格股票做固定哈希抽样，保留 100 家，此后按月复核原代码、发行人和股票池资格。使用已有价格与质量特征，比较同一岭回归加入 8 项申报特征前后的三个月排序，并额外评估延后 7 日和单一波动率对照。每月只使用标签结束日早于决策日的训练行。

输出 features、predictions、拟合系数、月度及年度统计、五年滚动窗口和指纹清单。IC 按月在相同有效标签上计算，配对差采用 12 个月循环区块重采样。每个起点每三个月重新等权选择前十，使用月初首个交易日复权收盘到三个月后对应收盘的收益。每轮按双边全额换仓收费，缺失持仓在 loss 和 flat 下分别按全损与不变处理。五年窗口互相重叠。没有成交、资金交收与容量仿真，历史归档已重复研究，这些结果只用于开发诊断。

事后股票池敏感性检查单独运行，避免混淆原定比较。依次传入 foundation-v1、主实验结果和新输出目录。

```bash
python scripts/public-activity-sensitivity.py \
  ~/service/yahoo-stock-mcp/research/foundation-v1 \
  .cache/public/edgar-study/replay01 .cache/public/edgar-study/pools01
```

该命令先核对高波动率对照的全部窗口，再分别输出初始样本、未抽中样本、固定及动态股票池的月度前十和五年窗口。`different-picks.csv` 记录固定 CIK 与代码组和动态全集在同一月份互不重合的入选记录。不同股票池取前十意味着选择比例也改变，不能由此推断某一种差异单独造成收益变化。
