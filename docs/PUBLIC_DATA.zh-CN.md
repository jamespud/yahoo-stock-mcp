# 本地研究数据快照

从仓库根目录运行。Python 3.12+、curl 和 quant 已锁定的依赖即可。此工具直接访问官方来源，独立于服务数据库、调度器和 Alpha 注册表。数据仅存本地，开始批量下载前请核对各来源的留存与使用许可。不要提交原始文件、凭据或导出的研究数据。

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
| sofr | 自 2018-04-02 到 --through 的官方 SOFR，按生效日记录，利率单位为百分数。--through 仅影响 SOFR。 |

SEC 采用申报日、接受时间对应的纽约日期和事实 filed 日中最晚者的下一自然日作为研究可见日期估计。保留全部可见版本，分析时需按科目、单位、期间和申报版本选择，不能把累计季度值直接相加。该日期无法证明 EDGAR 实际传播时间或当时 XBRL 提取状态。ALFRED 使用版本日。其余数据以本次最后一个响应的纽约采集日为可见日期，尤其不能把 FINRA 结算日、SOFR 生效日、FRED 观察日期当作发布日期。这些限制也适用于修订后的历史序列。该快照不会自动获得 Alpha 模型训练或样本外验证资格。

## 与已有 Yahoo 行情对齐

```bash
python scripts/public-data-example.py .cache/public/run01 /path/to/stocks.db .cache/public/qqq.csv
```

脚本只读打开 SQLite，以 Yahoo 日线为左表，按日期连接 VIX、VIX3M、VXN、FF5 与 RF，输出复权日收益、VIX/VIX3M 和扣除 RF 的日收益。可用 --symbol 选择已有股票。不会覆盖已有 CSV。这里只演示事后分析，未根据盘中可见时间生成交易信号，也不会填补因子发布滞后造成的空白。
