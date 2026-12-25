# Yahoo v6 可选分析与 Quant 接入 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 在基础库可独立使用的前提下，增加可重建的全市场列式副本、四项时点查询和严格的日线研究输入。

**Architecture:** Node 持有发布权，Python 按冻结输入生成临时 Parquet，DuckDB 只读已发布版本。研究准备和正式准入保持分离。

**Tech Stack:** Node.js、SQLite、Python ≥3.12、uv、PyArrow ≥21 且 <27、DuckDB ≥1.3 且 <2、pytest。

**Spec:** [已确认的 Yahoo v6 设计](../specs/2026-12-24-yahoo-v6-design.md) · 设计初稿 `3169e9f` · v5 基线 `bc8fb15`

## Global Constraints

- Node 22（最低 22.13.0）和 24 均验收。基础 npm 安装无 Python 依赖。TypeScript 使用 NodeNext 和严格类型。已发布迁移 0001–0007 保持原校验和。
- 只用隔离目录、临时 HOME 和显式 SQLite 路径。禁用生产默认路径，旧库只读，禁用自动迁移和切换。禁止提交原始响应、数据库、凭据和机器路径。
- 仅匿名公开读请求，凭据先脱敏。MCP 禁止透传路径、任意 URL 和 SQL。仅来源、身份、时点均有依据的数据可进入相应研究路径。禁止自动进入 Alpha。
- 明确区分通过、受限、失败、未验证。父请求按必需项聚合，失败退出 1，暂停或受限退出 2，全部完成退出 0。诊断项不得掩盖完整性错误。
- 每步优先复用现有代码。测试代码块列出测试名及关键断言，变量由该步指定的真实模块或测试夹具产生。红灯须对应目标行为，环境和依赖错误不算红灯。

- 依赖[核心计划](2026-12-24-yahoo-v6-core.md) C14 的 `InputManifest`、C15 的 `execute` 和 C13 的备份协议。C16 完成后执行全链路验收。只读连接必须看见已提交 WAL。库 ID、清单 ID、范围或版本不符即拒绝。
- Python 不持有发布权限。大作业持久化进度，跨进程只传 ID、状态与有上限的查询页。已完成采集与标准投影不因分析重建失败撤销。
- 研究首批仅支持已完成日线和对应成员证据。禁止把收盘后 300 秒假设写为已验证时间，禁止从当前成员反推历史。分析目录、正式制品及其清单分离。

## Review Focus

1. 一份合法清单被跨库重用，或任务 ID 实为外部路径。A1 验证拒绝且无外部读写。
2. 迟到修订和限定范围的作业竞争发布。A2 验证旧读者固定版本，失败发布不能推进上界。
3. 成员缺失、未收盘、冲突修订、重复合约导致错误补齐或重复求和。A3 对四种查询逐项核对。
4. 同一份日线在 SQLite 和 Parquet 被赋予不同的已知时点。A4 对比严格读取及拒绝理由。
5. 依赖缺失仍启动大规模请求，或构建失败后误报最新。A5 核对请求数、状态码及旧版可读性。

---

## 文件地图与顺序

| 任务 | 主要职责 |
|---|---|
| A1 | `quant/src/stock_quant/warehouse/inputs.py` 固定只读输入，`src/quant/warehouse.ts` 控制本地子进程 |
| A2 | `warehouse/partitions.py` 生成分区，`src/storage/yahoo-generations.ts` 独占发布事务 |
| A3 | `warehouse/queries.py` 的四种固定查询只读 A2 清单 |
| A4 | `alpha/data/yahoo_stock_adapter.py` 和新只读适配器复用时点判断 |
| A5 | CLI、MCP、打包检查和独立 Quant CI 联调，复用核心计划的隔离验收目录 |

按 A1 → A5 实施。下文 `Db` 是 Node 的 `DatabaseSync`，Python 行用字典，所有接口用 UTC 毫秒。新测试夹具使用临时目录和真实 SQLite、Parquet。Python 验红用已安装的基础依赖或原有 all-extras，先写测试再改依赖，禁止将解释器、锁文件错误当作功能失败。

在执行计划的 Bash 会话中定义以下函数，仅提交任务涉及的文件。先确认这些路径没有无关修改，有其他修改时先隔离到干净工作树。

```bash
commit_plan_task() {
  local message="$1"
  shift
  git add -- "$@" && git diff --cached --check -- "$@" && git commit -m "$message" -- "$@"
}
```

### Task A1: 独立分析依赖和只读作业入口

**Files:**
- Create: `quant/src/stock_quant/warehouse/__init__.py`、`quant/src/stock_quant/warehouse/__main__.py`、`quant/src/stock_quant/warehouse/inputs.py`、`src/quant/warehouse.ts`
- Modify: `quant/pyproject.toml`、`quant/uv.lock`
- Test: `quant/tests/test_warehouse_inputs.py`（新增）

**Interfaces:**
- Consumes: C14 `freezeInput` 持久化的清单头与按序号冻结的行引用。`src/quant/bridge.ts` 仅参考运行环境解析。
- Produces: `inputs.py` 定义 `open_input(db: sqlite3.Connection, library_id: str, input_id: str) -> dict` 和 `iter_rows(db: sqlite3.Connection, input_id: str, after: int) -> Iterator[dict]`。Node 导出 `runWorker(op:"check"|"build"|"query",jobId:string,inputId:string):Promise<{id:string,state:string}>`。

- [ ] **1. 写失败测试**　`test_input_is_frozen_and_local` 从 C14 合同构造序号 7 的清单，再提交 8。以只读连接尝试串库、越界 ID、数据损坏和写入。

```python
assert [r["seq"] for r in iter_rows(db, input_id, 6)] == [7]
with pytest.raises(ValueError):
    open_input(db, "other-library", input_id)
with pytest.raises(ValueError):
    open_input(db, library_id, "../foreign")
with pytest.raises(sqlite3.OperationalError):
    db.execute("CREATE TABLE unexpected(i)")
```

- [ ] **2. 验红**　`uv run --project quant pytest -q quant/tests/test_warehouse_inputs.py` 应失败，缺少冻结清单读取器。
- [ ] **3.** 在 `pyproject.toml` 新增 `warehouse = ["duckdb>=1.3,<2"]`，沿用 PyArrow。执行 `uv lock --project quant`，核对锁文件变更范围。`check` 验证版本、只读库与同文件系统暂存能力，无需 Alpha、训练库或网络。
- [ ] **4.** 在 `inputs.py` 校验库身份、模式、映射、解析器、日历及规范清单摘要。用参数绑定只读已提交引用，分批校验依赖的正文摘要和存在性。同序号多行按业务键遍历完成才能更新进度。
- [ ] **5.** `warehouse.ts` 仅启动固定模块 `python -m stock_quant.warehouse`，禁用 shell，配置路径来自受控运行环境。`__main__.py` 只接受合法操作与 ID，不接受用户路径。大任务不走现有限时 Quant RPC，状态走受限摘要，异常和终止保留可恢复作业。
- [ ] **6. 验绿**　`uv run --project quant pytest -q quant/tests/test_warehouse_inputs.py && uv run --project quant --locked --extra warehouse python -c "import duckdb, pyarrow" && npm run typecheck` 全部通过。
- [ ] **7. 提交**　`commit_plan_task "feat(warehouse): validate frozen Yahoo inputs in optional runtime" quant/pyproject.toml quant/uv.lock quant/src/stock_quant/warehouse/__init__.py quant/src/stock_quant/warehouse/__main__.py quant/src/stock_quant/warehouse/inputs.py src/quant/warehouse.ts quant/tests/test_warehouse_inputs.py`

### Task A2: 增量构建与原子切换

**Files:**
- Create: `quant/src/stock_quant/warehouse/partitions.py`、`db/sqlite/migrations/0016_yahoo_generations.sql`、`src/storage/yahoo-generations.ts`
- Modify: `quant/src/stock_quant/warehouse/__main__.py`、`src/storage/yahoo-maintenance.ts`、`scripts/test-sqlite-bootstrap.ts`
- Test: `scripts/test-v6-generations.ts`（新增）

**Interfaces:**
- Consumes: A1 `runWorker`、`iter_rows`，C13 `backup`、`restore`、`sweep`，C14 `InputManifest`。
- Produces: `build(job_id: str, input_id: str) -> dict` 仅返回暂存摘要。`publishGeneration(db:Db,jobId:string,inputId:string,expectedParent:string|null):string` 返回代 ID，`pinGeneration(db:Db,id:string):{id:string,through:number,release:()=>void}`。

- [ ] **1. 写失败测试**　`late_revision_does_not_skip_partition` 通过 Node 运行真实 Python，先发布序号 7，再到达序号 8 的上月修订。用另一市场的 9 号子集和并发旧父指针写者竞争。在写文件、改名、事务提交前后中断。

```ts
assert.equal(reader.through,7)
assert.equal(afterCrash.through,7)
assert.equal(recovered.through,8)
assert.equal(otherMarket.through,9)
assert.deepEqual(changedPartitions,["financials/US/2025-01"])
assert.throws(() => publishGeneration(db,staleJob,inputId,oldId),/STALE_PARENT/)
```

- [ ] **2. 验红**　`node --import tsx --test scripts/test-v6-generations.ts` 应失败，没有按范围发布的不可变代和中断恢复。
- [ ] **3.** 用 0016 建作业、清单、分区、读者引用及按库/范围/数据集的进度表。新建作业固定输入、父代、构建器版本和规则摘要。未覆盖的提交不能被更高序号跳过。版本变化需重建受影响范围，跨范围读取绑定一份完整版本向量。
- [ ] **4.** 在 `partitions.py` 分批写日线、分钟线、财报及修订、股本、期权报价、成员截面。按数据集/市场/业务年月分区，必要时固定标的分桶。持久化来源引用、业务键、原值文本、带精度的数值、币种单位、复权口径、时间证据及质量。拒绝静默截断和非有限值。每个受影响分区按冻结输入完整重建，其余复用。作业断点只认已验证文件。
- [ ] **5.** Node 核验文件属于本次暂存区、模式、行数、业务键范围、长度、摘要及原文抽样。刷盘后同文件系统发布不可变分区，再在单一 SQLite 事务检查父代、登记清单和推进进度。提交后断线按作业 ID 取回原结果。失败不得丢失上一代。
- [ ] **6.** 将 pin 与 C13 备份、恢复、磁盘保留和回收衔接。测试读者跨代、再构建逐值一致、篡改分区、缺文件、备份中回收和恢复后重新读取。分析存量和暂存峰值单独报告。
- [ ] **7. 验绿**　`node --import tsx --test scripts/test-v6-generations.ts && npm run typecheck && node --import tsx --test scripts/test-sqlite-bootstrap.ts` 全部通过。
- [ ] **8. 提交**　`commit_plan_task "feat(warehouse): publish immutable partitions with scoped watermarks" quant/src/stock_quant/warehouse/partitions.py quant/src/stock_quant/warehouse/__main__.py db/sqlite/migrations/0016_yahoo_generations.sql src/storage/yahoo-generations.ts src/storage/yahoo-maintenance.ts scripts/test-sqlite-bootstrap.ts scripts/test-v6-generations.ts`

### Task A3: 固定清单的四项 DuckDB 查询

**Files:**
- Create: `quant/src/stock_quant/warehouse/queries.py`
- Modify: `quant/src/stock_quant/warehouse/__main__.py`、`src/quant/warehouse.ts`
- Test: `quant/tests/test_warehouse_queries.py`（新增）

**Interfaces:**
- Consumes: A2 代 ID、分区清单、读者引用及 C9 的质量与修订规则。
- Produces: `query(db: sqlite3.Connection, generation_id: str, request: dict) -> dict`，仅接受 `members`、`daily`、`financials`、`options`。请求固定 `market,fromMs,toMs,asOfMs` 及可选 `symbols,cursor,limit`。结果含 `generationId,through,rows,gaps,missingCount,sourceVersions,nextCursor`。

- [ ] **1. 写失败测试**　`test_four_queries_respect_evidence` 用历史成员 A、次日新增 B、未收盘日线、未来修订、不同到期日和重复合约。用独立原文解码得到期望值。

```python
assert members["rows"] == [{"id": "A"}]
assert members["missingCount"] == 1
assert daily["rows"] == [] and "open_session" in daily["gaps"]
assert [r["value"] for r in financials["rows"]] == ["101.25"]
assert [(r["expiry"], r["volume"]) for r in options["rows"]] == [("2025-01-17", 12), ("2025-02-21", 7)]
with pytest.raises(ValueError):
    query(db, generation_id, {**request, "sql": "select 1"})
```

- [ ] **2. 验红**　`uv run --project quant --locked --extra warehouse pytest -q quant/tests/test_warehouse_queries.py` 应失败，没有受限查询入口。
- [ ] **3.** 在 `queries.py` 用固定模式校验参数和枚举，分页上限 500，按版本、筛选与稳定业务键绑定游标。Node 在读取期间 pin 同一代，Python 只读该代引用的已校验本地文件，拒绝符号链接逃逸、路径、扩展及 SQL 参数。禁用扩展自动加载与安装。只注册清单指定的 Arrow 数据集，查询值参数化。
- [ ] **4.** 成员按观测时点返回及标注缺口。日线按相应日历收盘与当时可用证据过滤，输出 OHLCV。财报按来源、期间、币种单位、字段与口径选当时已知的已验证版本，排除未来、冲突与无证据修订。期权按同一观测轮去重合约，分标的、到期日聚合报价覆盖与成交量。未知分母返回 null。
- [ ] **5.** Node 将经校验的查询写入作业记录，结果只读有界页。并发发布后测试下一页仍读原代，列出缺失分区和身份，禁止无提示回退到最新版本。
- [ ] **6. 验绿**　`uv run --project quant --locked --extra warehouse pytest -q quant/tests/test_warehouse_queries.py && npm run typecheck` 全部通过。
- [ ] **7. 提交**　`commit_plan_task "feat(warehouse): query versioned market and financial evidence" quant/src/stock_quant/warehouse/queries.py quant/src/stock_quant/warehouse/__main__.py src/quant/warehouse.ts quant/tests/test_warehouse_queries.py`

### Task A4: 对齐 SQLite 和列式研究输入

**Files:**
- Create: `quant/src/stock_quant/alpha/data/yahoo_warehouse_adapter.py`
- Modify: `quant/src/stock_quant/alpha/data/yahoo_stock_adapter.py`、`quant/src/stock_quant/alpha/data/stock_dataset.py`、`quant/src/stock_quant/alpha/contracts.py`、`quant/src/stock_quant/alpha/jobs/executor.py`、`src/quant/alpha-contracts.ts`、`src/quant/alpha-tools.ts`
- Test: `quant/tests/alpha/test_yahoo_warehouse_adapter.py`（新增）

**Interfaces:**
- Consumes: C9 的可用证据、C14 的成员与时间版本，A3 的成员及日线结果，`StockDatasetRequest`、`StockBarRow` 与 `StockHistoryBatch`。
- Produces: `yahoo_stock_adapter.py` 导出 `eligible_at(row: dict, as_of_ms: int) -> int | None`。`YahooWarehouseAdapter.read(self, request: StockDatasetRequest) -> StockHistoryBatch` 复用相同判定。

- [ ] **1. 写失败测试**　`test_same_evidence_both_readers` 固定缺披露记录、首次在次日采到的旧日线、历史未入选成员、缺失日历和未完成交易日。对两条路径请求严格读取，再显式选择探索模式。

```python
assert eligible_at(no_evidence, close_ms + 300_000) is None
assert eligible_at(backfill, close_ms) is None
assert sqlite_batch.rows == parquet_batch.rows
assert sqlite_batch.quality["excluded"] == parquet_batch.quality["excluded"]
assert exploratory.quality["modeled_delay_seconds"] == 300
assert formal_registrations == []
```

- [ ] **2. 验红**　`uv run --project quant --locked --all-extras pytest -q quant/tests/alpha/test_yahoo_warehouse_adapter.py` 应失败，当前 SQLite 默认填入模型推算时刻，缺少同证据的列式适配器。
- [ ] **3.** 在 `StockDatasetRequest` 增加可选 `yahoo_v6` 对象，内含 `reader: Literal["sqlite","warehouse"]`、`version_id: str`、`as_of_ms: int`、`exploratory: bool = False`。新库禁止绕过此校验，旧制品读取不变。SQLite 仅从冻结引用读已支持的数据。列式路径显式选定代，分块取得对应日线与成员证据。禁止读取当前成分补历史，清单、身份或版本不符直接报错。
- [ ] **4.** v6 未指定策略时使用 `observed` 并要求核实依据，不能继承旧的推算默认值。在 `eligible_at` 核对日历、已收盘、可用依据及修订可见性。只在现有数据集规则允许时使用实际观测时刻作为保守边界。严格模式无证据排除并计数。显式探索才可用 `modeled_bar_end_plus_delay`，标注假设，绝不升级为已验证。保留既有制品的原始版本及清单。
- [ ] **5.** 对齐 Python 与 TypeScript 输入校验及 `executor.py` 派发。输出保留价格口径、成员版本、时区、来源和质量，继续走原有独立研究检查。测试全部缺失时拒绝，拒绝将财报或当前期权报价作为正式回测输入，查询和构建均不注册 Alpha 制品。
- [ ] **6. 验绿**　`uv run --project quant --locked --all-extras pytest -q quant/tests/alpha/test_yahoo_warehouse_adapter.py && npm run typecheck && npm run test:quant-data-validity` 全部通过。
- [ ] **7. 提交**　`commit_plan_task "feat(quant): require matching as-of evidence for Yahoo v6 inputs" quant/src/stock_quant/alpha/data/yahoo_stock_adapter.py quant/src/stock_quant/alpha/data/yahoo_warehouse_adapter.py quant/src/stock_quant/alpha/data/stock_dataset.py quant/src/stock_quant/alpha/contracts.py quant/src/stock_quant/alpha/jobs/executor.py src/quant/alpha-contracts.ts src/quant/alpha-tools.ts quant/tests/alpha/test_yahoo_warehouse_adapter.py`

### Task A5: 按需启用、失败恢复及双环境交付

**Files:**
- Modify: `src/cli.ts`、`src/mcp/server.ts`、`src/services/yahoo-command.ts`、`src/quant/warehouse.ts`、`scripts/verify-pack.mjs`、`package.json`、`.github/workflows/quant-regression.yml`、`quant/README.md`、`docs/QUANT_ALPHA_RESEARCH.md`、`docs/USAGE.md`、`docs/USAGE.zh-CN.md`、`docs/REFERENCE.md`、`docs/REFERENCE.zh-CN.md`
- Test: `scripts/test-v6-warehouse.ts`（新增）

**Interfaces:**
- Consumes: C15 `execute` 和 `Result`，A1–A4 的作业、发布、查询及研究输入。
- Produces: `src/quant/warehouse.ts` 导出 `checkWarehouse():Promise<boolean>`、`buildWarehouse(inputId:string):Promise<Result>` 和 `queryWarehouse(generationId:string,request:unknown):Promise<Record<string,unknown>>`。MCP 增加 `get_yahoo_analytics`，CLI 提供 `analytics build --input-id` 与 `analytics query --generation-id`。

- [ ] **1. 写失败测试**　`required_analytics_is_preflighted` 对打包 CLI 和 stdio MCP 分别模拟缺依赖、Python 中断、积压、旧版本读取及禁网续建。

```ts
assert.deepEqual([unavailable.exitCode,unavailable.httpCount],[1,0])
assert.equal(archiveOnly.exitCode,0)
assert.deepEqual([failedBuild.exitCode,failedBuild.archive.status],[1,"complete"])
assert.equal(latest.state,"not_ready")
assert.equal(pinned.generationId,previousId)
assert.equal(rebuilt.httpCount,0)
```

- [ ] **2. 验红**　`node --import tsx --test scripts/test-v6-warehouse.ts` 应失败，C15 只支持分析不可用的基线行为。
- [ ] **3.** 在 `execute` 联网前检查显式分析请求的依赖，预演不得创建作业。基础请求不启动 Python。构建交给独立本地作业，MCP 返回 ID 和进度，20 秒切片结束时持久化，超时可续。必需分析失败退出 1，未要求的副本失败只影响自身。单独重建使用固定清单，不再次采集。
- [ ] **4.** CLI 与 MCP 使用同一操作白名单。查询返回库、代、输入上界、待处理数、时差、缺口和来源。要求最新且落后时明确 `not_ready`。支持显式读取旧代和按原作业 ID 重启。验证恶意筛选、跨库游标和损坏分区均不返回数据。
- [ ] **5.** 在 `package.json` 添加 `test:v6-warehouse`，顺序运行 A2、A5 的 Node 测试和 A1、A3 的 pytest。Quant workflow 覆盖新迁移、分析入口与测试路径，另跑 A4。基础 `npm test` 不依赖 Python。更新双语用法、清单备份、能力诊断、打包文件和 Quant 研究边界。
- [ ] **6. 验绿**　`node --import tsx --test scripts/test-v6-warehouse.ts && npm run build && npm run test:v6-warehouse && npm run verify:pack` 全部通过。
- [ ] **7. 提交**　`commit_plan_task "feat(mcp): expose optional versioned Yahoo analytics" src/cli.ts src/mcp/server.ts src/services/yahoo-command.ts src/quant/warehouse.ts scripts/verify-pack.mjs package.json .github/workflows/quant-regression.yml quant/README.md docs/QUANT_ALPHA_RESEARCH.md docs/USAGE.md docs/USAGE.zh-CN.md docs/REFERENCE.md docs/REFERENCE.zh-CN.md scripts/test-v6-warehouse.ts`

## 合并验收

- [ ] **基础安装。** 在无 Python 的 Node 22、24 隔离环境重复核心计划 C16 打包回放，确保采集、重建投影、正文和全部基础读取可用。显式分析请求在第一个 HTTP 调用前拒绝。基础模式不因可选组件缺失降级。
- [ ] **分析安装。** 同一 LAB 内使用独立虚拟环境，先仅同步 warehouse，运行 A1–A3、A5。确认没有安装训练依赖，打包 CLI 可用。再启用全部扩展，分别回归研究与协议。以下每行均须退出 0。

```bash
export UV_PROJECT_ENVIRONMENT="${LAB:?set isolated lab}/warehouse-env"
uv sync --project quant --locked --extra warehouse
npm run build && npm run test:v6-warehouse && npm run verify:pack
uv run --project quant --locked --all-extras pytest -q quant/tests/alpha/test_yahoo_warehouse_adapter.py
npm run test:quant-regression && npm run test:quant-mcp
npm run test:quant-data-validity && npm run test:quant-alpha
```

- [ ] **全链路。** 用 C16 的冻结库和受控修订夹具分别建两代，按业务键核对四项查询与独立原文解析。旧库缺少可用证据时验证排除原因。记录代 ID、输入上界、积压、时差、构建耗时、磁盘增量、峰值、冷读和热读耗时。对照备份恢复及删除可重建缓存后的逐值结果。
- [ ] **最终报告。** 将核心与可选安装、四项查询、研究隔离及真实上游分别列为通过、受限、失败或未验证，附命令、脱敏报告和未覆盖项。故障回退时固定上一已验证代，要求最新仍返回未就绪。保留原归档和所有正式制品。禁止自动发布、改生产指针或启动长期采集。
