# 系统架构（System Architecture）

**RAQS** 将 **智能体推理与协作编排层（`studio/`，Node.js + React）** 与 **确定性量化计算与不可变证据层（`raqs/`，Python）** 彻底分离：智能体负责提出研究假设、制定计划与解读结果；Python 引擎负责冻结度量协议并独占所有数值计算、试验账本与原始回执。

[English](../ARCHITECTURE.md) · [简体中文](ARCHITECTURE.md) · [文档索引](../README.md) · [返回中文 README](../../README.zh-CN.md)

---

## 1. 双平面架构

![RAQS 系统边界](../figures/system-boundaries.svg)

```mermaid
flowchart TB
    User["研究员（浏览器界面 · EN / 简体中文）"] --> Gateway["RAQS Studio 网关（Node.js 24 · pi-durable）"]

    subgraph Studio["智能体与协作编排平面 (studio/)"]
        Gateway --> Plan["Plan Mode、InputBinding 与宿主驱动 DAG"]
        Gateway --> Team["独立审查与 Team 裁决"]
        Gateway --> Memory["微压缩 / 全量压缩、片段时间线与分级记忆"]
        Gateway --> RSI["双层 RSI 审校器、机制探针与回放门禁"]
        Plan --> Org["组织树、技能、插件与连接器"]
    end

    Gateway <-->|"本机私有 Unix Socket (HTTP/JSON)"| Engine

    subgraph Engine["量化计算与不可变证据平面 (raqs/)"]
        PIT["双时态 PIT 存储与公司行为复权"]
        Sandbox["9 层 OS 沙箱 (Seatbelt / bwrap) + 温热 Zygote"]
        Backtest["双引擎执行 (Qlib ↔ Cerebro) 与 10 种组合优化器"]
        Ledger["Trial Ledger · DSR / PBO / Holm · 一次性封存 OOS"]
        Library["文档资料库（PDF / Office / OCR / 网页 · L0–L4）"]
    end
```

### 为何拆分双平面？

1. **数值权威单一来源**：LLM 绝不直接在对话文本里手算收益、夏普或 IC。报告与图表中展示的每一个指标都回溯到 `raqs/` 签发的不可变证据回执。
2. **长任务持久化**：`studio/` 基于 `pi-durable` 持久化对话、多步研究计划与后台工作单元，刷新页面或重启进程不会丢失进度。
3. **最小权限隔离**：自定义因子代码、自定义配置器与技能脚本均在断网、只读挂载的操作系统沙箱进程中执行，绝不侵入 Studio 网关进程。

---

## 2. 源码目录与模块归属

| 目录 / 模块 | 核心职责 |
| --- | --- |
| `raqs/market_data.py`、`raqs/data_sources.py`、`raqs/ths_pit.py`、`raqs/fundamentals.py`、`raqs/intraday_features.py` | 双时态 PIT 入库（`effective_at` / `available_at`）、公司行为向后复权、退市清算、8 个因果日内微观结构特征、模拟市场、BaoStock、AkShare 与可选同花顺插件 |
| `raqs/studies.py`、`raqs/backtest.py`、`raqs/exchange.py`、`raqs/subledgers.py`、`raqs/attribution.py` | 冻结研究协议、向量化 Qlib 执行、事件驱动 Backtrader Cerebro 逐笔复算、真实手续费/印花税/市场冲击记账、3 套守恒验算专业子账本与 Carino 精确归因 |
| `raqs/estimators.py`、`raqs/models.py`、`raqs/optimization.py`、`raqs/allocation.py`、`raqs/factor_risk.py` | 14 类内置量化 ML 估计器、到期标签滚动重训、Optuna TPE SHA-256 断点搜索、10 种组合优化器与 Barra 风格 10 维结构化多因子风险协方差模型 |
| `raqs/sandbox.py`、`raqs/custom.py`、`raqs/custom_methods.py`、`raqs/engine_zygote.py`、`raqs/qlib_zygote.py` | 9 层操作系统沙箱（macOS Seatbelt `libsandbox` / Linux `bwrap`）、9 层可扩展自定义流水线与双跑确定性校验、逐日因果回放与温热 Zygote 进程池 |
| `raqs/improvement.py`、`raqs/selection.py`、`raqs/cohorts.py`、`raqs/tracking.py`、`raqs/filing_alpha.py` | 策略自动研究（AlphaEvolve 档案 + R&D-Agent(Q) Bandit）、`trial_ledger`、谱熵 `N_eff`、主动超额 DSR / Purged PBO / Holm、`temporal_leakage_redline`、封存样本外与 60 日衰减跟踪 |
| `raqs/resources.py`、`raqs/retrieval.py`、`raqs/outline.py`、`raqs/documents.py`、`raqs/web.py` | 本地文档资料库（PDF、DOCX、PPTX、零下载 RapidOCR、网页快照）、L0–L4 结构化检索与可选 Apple Silicon 本地 MLX 向量/精排 |
| `studio/src/studio.ts`、`studio/src/agent/`、`studio/src/agents/quant-ic.ts`、`studio/src/connectors/` | 网关 HTTP/SSE 接口、对话、Plan Mode、DAG 工作单元编排、4 席量化投委会（`cohort_gate`）、MCP+OAuth 连接器、本地 `llama-server` 模型、四路统一清洗、微/全量压缩与分级记忆 |
| `studio/src/team/` | 独立计划评审、多角色复核与交付前裁决 |
| `studio/src/learning/` | 双层 RSI 审校器、四桶保护用例选择器、参数化机制探针、四臂消融减法验证与漂移触发重验 |
| `studio/src/runtime/` | 版本化运行时开关目录（`catalog.ts`、`store.ts`）与分角色模型路由 |
| `studio/web/src/` | 中英双语 React + Vite 前端工作台、设计 Token 系统（`DESIGN.md`）、交互式 K 线/成交图、因子诊断与 RSI 审批队列 |

---

## 3. 从提问到不可变交付物的全链路

![团队接力与交付链路](../figures/team-handoff.svg)

1. **界定与规划**：研究员提出假设或上传研报；简单问题直接作答，复杂研究进入 **Plan Mode**，声明步骤级 `InputBinding` 依赖并接受独立计划评审。
2. **宿主驱动 DAG 派工**：Studio 将相互独立的计划步骤作为持久化工作单元派发给对应角色（因子研究员、策略回测工程师、风控与成本审查员），并锁定精确的技能版本。
3. **引擎度量与回执**：所有量化工具调用经本机私有 Unix Socket 进入 `raqs/`，冻结协议、沙箱校验因子与策略、写入 `trial_ledger`，返回结构化证据 ID。
4. **独立复核与不可变发布**：审查角色核验 PIT 合规、扣费与压力测试结果；最终报告作为 **不可变成果（Artifacts）** 发布（`raqs/outputs.py`），每条结论均可一键溯源至试验与资料库原文。

---

## 4. 上下文压缩与分级记忆

长程量化研究很容易积累数十万 Token 的工具输出。RAQS 通过四层机制保持长会话清晰无损：

- **微压缩（Micro-Compaction）**：将历史冗长工具载荷替换为紧凑回执摘要，实测最高可缩减 **97.7%** 上下文占用，同时保留归档句柄按需召回。
- **全量压缩与片段时间线（Episodes）**：将早期多轮对话提炼为结构化片段，保留数值、单位、区间、成本口径与研究员关键决策。
- **分级作用域记忆（Scoped Memory）**：严格隔离个人/工作区偏好、项目约定与智能体操作经验，并经准入检查防止临时失误污染长期记忆。
- **无损归档召回**：当后续追问质疑某个历史数值时，智能体可直接调取原始归档载荷或历史片段复核。

---

## 5. 双层自我改进架构

![双层 RSI 证据闭环](../figures/rsi-evidence.svg)

RAQS 严格解耦两条永不混淆的改进闭环：

1. **策略自动研究（`raqs/improvement.py`）**：在冻结协议、预算上限与封存样本外门禁下演进量化研究资产（因子、模型、合成、组合、策略）。
2. **智能体双层 RSI（`studio/src/learning/`）**：通过经验捕获、四桶确定性保护用例回放（必守不变量、高风险边界、最久未检轮换、无偏随机留出）、预登记 OBF 序贯停止门禁（共存规则裁剪另经四臂消融减法验证）与研究员显式采用/回滚，演进智能体的工作方法（技能、Playbook、组织挂载、分级记忆）。

---

## 相关文档

- [快速开始](GETTING-STARTED.md)
- [量化方法论](QUANT-METHODOLOGY.md)
- [安全模型](SECURITY-MODEL.md)
- [基准与验证](BENCHMARKS.md)
- [设计系统](../../DESIGN.md)
