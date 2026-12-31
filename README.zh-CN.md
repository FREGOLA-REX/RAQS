<div align="center">

<img src="docs/assets/logo.svg" width="96" height="96" alt="RAQS Logo" />

# RAQS — Reproducible Agentic Quantitative Studio

**本地优先的量化研究工作台：将云端、本机 CLI 或离线本地大模型与确定性 Python 双时态 PIT 引擎、Qlib ↔ Cerebro 双引擎复算及 9 层 OS 沙箱严格分层。**

*智能体负责规划研究与解读证据；确定性 Python 量化引擎冻结度量协议、操作系统级沙箱隔离代码、双引擎交叉复算每笔成交，并封存一次性样本外留出期。*

[**English**](README.md) · **简体中文** · [**快速开始**](docs/zh-CN/GETTING-STARTED.md) · [**系统架构**](docs/zh-CN/ARCHITECTURE.md) · [**基准与验证**](docs/zh-CN/BENCHMARKS.md) · [**更新日志**](CHANGELOG.md)

[![CI](https://github.com/FREGOLA-REX/RAQS/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/FREGOLA-REX/RAQS/actions/workflows/ci.yml)
[![License: AGPL-3.0](https://img.shields.io/badge/License-AGPL--3.0-2563EB?style=flat-square)](LICENSE)
[![Python 3.12+](https://img.shields.io/badge/Python-3.12%2B-3776AB?style=flat-square&logo=python&logoColor=white)](pyproject.toml)
[![Node.js 24+](https://img.shields.io/badge/Node.js-24%2B-339933?style=flat-square&logo=node.js&logoColor=white)](studio/package.json)
[![双引擎校验](https://img.shields.io/badge/%E5%8F%8C%E5%BC%95%E6%93%8E-Qlib%20%E2%86%94%20Cerebro-5B5BD6?style=flat-square)](docs/zh-CN/QUANT-METHODOLOGY.md)
[![操作系统沙箱](https://img.shields.io/badge/%E6%B2%99%E7%AE%B1-macOS%20Seatbelt%20%7C%20Linux%20bwrap-0B8A5F?style=flat-square)](docs/zh-CN/SECURITY-MODEL.md)
[![中英双语界面](https://img.shields.io/badge/%E7%95%8C%E9%9D%A2-EN%20%26%20%E7%AE%80%E4%BD%93%E4%B8%AD%E6%96%87-7C3AED?style=flat-square)](DESIGN.md)
[![本地研究与模拟](https://img.shields.io/badge/%E7%94%A8%E9%80%94-%E4%BB%85%E9%99%90%E6%9C%AC%E5%9C%B0%E7%A0%94%E7%A9%B6%E4%B8%8E%E6%A8%A1%E6%8B%9F-3F3F46?style=flat-square)](#免责声明)

<br />

<img src="docs/assets/demo.gif" width="920" alt="RAQS — Reproducible Agentic Quantitative Studio 实时交互工作流演示" />

</div>

<details>
<summary><b>观看 1080p 完整真实交互演示视频（51 秒高清）</b></summary>

https://github.com/user-attachments/assets/112f17e6-55b1-4d7a-aec0-b79e5fb99ff0

</details>

---

## 为什么选择 RAQS

市面上多数 AI 量化脚本都在迎合“好看的净值曲线”，却悄然引入未来函数、忽略交易摩擦或靠静默重跑刷出虚高夏普。**RAQS 的设计思路正好相反：** 智能体负责提出假设与解读结果，而确定性 Python 引擎冻结每一条度量规则并独占所有计算、试验账本与证据回执。

> **证伪与拒收是同等重要的研究结论。** 证明一条策略在 1.5×–2× 成本下失效、依赖非时点（非 PIT）快照或无真实超额（`abstain_no_edge`），会以同样的审计标准记录并交付。

- **双时态 PIT 与 LLM 防事后诸葛亮红线：** 追踪 `effective_at` 与盘后 `available_at`，静态非 PIT 数据 fail-closed 拦截；`temporal_leakage_redline` 硬禁止对 `<= model_knowledge_cutoff` 的历史财报做 LLM 情绪打分。
- **全链路因子建模栈与双引擎复算（`2.3e-8`）：** 内置完整单因子诊断、14 类量化 ML 估计器、Barra 风格 10 维风险模型、10 种优化器、Qlib ↔ Cerebro 多头复算一致与 3 套守恒子账本。
- **9 层 OS 沙箱全流水线可扩展：** 量化全链路 9 个层级（`factor` 至 `objective`）及技能脚本均在默认拒绝 OS 沙箱（Seatbelt / `bwrap`）内执行，带双跑 `1e-9` 确定性与逐日因果回放。
- **硬核反 p-hacking 与 4 席量化投委会：** 永久 `trial_ledger`、谱熵 `N_eff`、主动超额 DSR、Purged CSCV PBO、`M_max = 5` 前置样本外预算，以及 `HTTP 403` 4 席量化投委会 SHA-256 `cohort_gate`。
- **可 100% 离线运行的智能体底座：** 支持本地 `llama-server`、DuckDB SQL（`-87.4%` Token）、本地 MLX + RapidOCR 财报树、两级压缩（`18/18` 召回）、MCP + PKCE OAuth、Cron 定时与 `.docx`/PDF/CSV 导出。
- **解耦自动研究与门禁驱动 Agent RSI：** 将策略自动研究（AlphaEvolve 档案 + R&D-Agent(Q) Bandit）与智能体改进分离，经四桶保护回放、预登记 OBF 序贯停止（共存规则裁剪另过 2×2 四臂消融）与研究员批准后才生效。

<details>
<summary><b>端到端量化因子研究与建模全栈速览</b></summary>

- **1. PIT 数据、因子信号与微观结构（`factors.py`、`filing_alpha.py`、`intraday_features.py`、`recipes.py`）**：双时态 PIT 面板与字段级准入；Qlib 声明式表达式（29 算子 + AST 规范化 + 内置 `qlib_alpha158_ohlcv` 配方）；8 个复权尺度不变因果日内特征（`intraday_rv`、Amaya `intraday_rskew`/`intraday_rkurt`、`vwap_close_gap`、`smart_money_q`）；非结构化财报受 `temporal_leakage_redline` 保护（精确表格坐标 `res-...@rev:t{page}-{idx}` + 冻结 SHA-256 词典）。
- **2. 因子清洗与单因子统计诊断（`factors.py`、`factor_statistics.py`、`transforms.py`、`group_portfolios.py`）**：MAD/分位去极值、截面 Z-score 标准化、线性与非线性行业/风格中性化（`cubic_poly`/`cubic_spline`）、仅训练集拟合的 PCA/ZCA/正交化；多持有期日度 **IC / RankIC / ICIR**、Newey-West HAC 置信区间、IC 衰减曲线、稳定性与风格暴露，以及真实扣费 **分层组合账户（Quantile Group Accounts）**（严格区隔于多空信号分层）。
- **3. 因子合成与 14 类内置量化 ML 估计器（`composition.py`、`estimators.py`、`models.py`、`optimization.py`）**：等权/IC/ICIR/`icir_net_cost`（扣动态印花税与分层滑点净 ICIR）；14 类估计器（`ols`、`ridge`、`lasso`、`elastic_net`、`multi_task_elastic_net`、`huber`、`quantile`、`constrained` CVXPY/CLARABEL、`pls`、`random_forest`、`gradient_boosting`、`lightgbm` MSE/L1/Huber/Quantile + 按日分组 `LambdaRank`/`XE_NDCG`、`linear_rank_ic` Cosine-IC/ListNet、带换手惩罚 `direct_sharpe_linear`）；到期标签滚动重训（`fit_index - maximum_horizon - 1`）+ Optuna TPE SHA-256 断点搜索。
- **4. Barra 风格风险、10 种优化器、双引擎与 3 套子账本（`factor_risk.py`、`allocation.py`、`attribution.py`、`subledgers.py`）**：6 种协方差模型含 10 维 `structural_multifactor`（WLS、双半衰期 EWMA、HAC、Menchero-Wang-Orr ERA、因果 VRA、低秩 $O(NK)$ CVXPY）；10 种组合优化器（`top_k`..`robust_mvo`、`custom`）；纯多头主引擎 Qlib ↔ Cerebro 逐笔复算（`2.3e-8`）+ Carino 精确归因与逐股回撤拆解；3 套独立守恒验算子账本工作流（指数增强权重和误差 `<= 1e-4` / 容差 `<= 1e-6`、融券多空保证金、中金所 `IC/IM/IF/IH` 股指期货 T+0 vs T+1 分账）。
- **5. 9 层沙箱自定义与 4 席量化投委会（`custom.py`、`custom_methods.py`、`selection.py`、`tracking.py`、`quant-ic.ts`）**：`factor`、`universe`、`processing`、`transform`、`model`、`composition`、`portfolio`、`costs`、`objective` 全 9 层经双跑 `1e-9` 确定性与运行期解释器/RNG 审计；4 席量化投委会（`因子研究员`、只读`风控审查员`、只读`盲审审计员`、`组合构建师` 须过 SHA-256 `cohort_gate`）；采纳后 60 日块自助法衰减跟踪与防回滚 OOS 底线。
- **6. 100% 离线智能体底座（`studio/src/`）**：支持 OpenAI、Anthropic、Codex CLI 与本地 `llama-server`（`RAQS_LOCAL_MODELS`）；本地 DuckDB SQL、本地 MLX + 零下载 RapidOCR（PDF/DOCX/PPTX）、MCP 连接器（stdio/HTTP/SSE + PKCE OAuth）、一句话技能蒸馏/工坊、持久化 Cron 定时、可选本地 CrispASR 语音输入、4× 图表清晰度 `.docx`/PDF/Markdown 研报导出与 `records_export` 精确 CSV 台账导出。

</details>

---

## 与现有方案对比

| 平台 / 方案 | 双时态 PIT 与防事后诸葛亮红线 | 量化 ML、风险模型与双引擎（`Qlib ↔ Cerebro`） | 自定义代码 OS 沙箱 | 反 p-hacking（`trial_ledger` + 投委会 + 封存 OOS） | 离线底座与双层 RSI | 本地优先与开源协议 |
| --- | --- | --- | --- | --- | --- | --- |
| **RAQS** | **内置**（`effective_at`/`available_at`、逐日回放 + **`temporal_leakage_redline`**） | **内置**（`2.3e-8` 多头复算、14 类估计器、Barra 10 维风险、10 种优化器、3 套子账本） | **9 层 fail-closed**（Seatbelt/`bwrap`、**9 层可扩展**、双跑 `1e-9`） | **内置**（`trial_ledger`、谱熵 `N_eff`、主动超额 DSR、Purged PBO、**4 席 Quant IC**） | **内置**（`llama-server`、DuckDB、L0–L4/OCR、MCP、四桶+OBF RSI） | **100% 本地 · AGPL-3.0** |
| **AI 量化框架（RD-Agent / TradingAgents）** | `RD-Agent`：Qlib 循环（无字段级拒收守卫与逐日因果回放）；`TradingAgents`：多角色快照辩论 | 单 Qlib 引擎（`RD-Agent`）或无机构级撮合/风险引擎 | `RD-Agent`：Docker 容器（无逐日因果回放）；`TradingAgents`：宿主裸跑 | 无 `trial_ledger`、主动超额 DSR、投委会与封存 OOS 硬锁 | 偏因子循环或角色辩论；无 DuckDB、`18/18` 压缩召回与 MCP | 本地 · MIT / Apache-2.0 |
| **Qlib / Backtrader / VectorBT** | Qlib 提供可选 PIT 接口（无字段级拒收守卫与逐日因果回放）；Backtrader/VectorBT 需手工维护 | 仅单引擎（无双引擎复算与 Barra USE4/CNE6 风险） | 无（宿主裸跑） | 需手工表格记录 | 无 | 本地 · 混合 / 付费 Pro |
| **云端量化平台** | 平台托管付费 PIT | 平台黑盒 | 云端容器 | 有限 / 无封存试验账本 | 无本地 LLM/MCP 底座或私有研报库 | 云端锁定 · 闭源 |

> **与 RD-Agent、TradingAgents 及经典回测框架的核心分工差异：** `RD-Agent` 侧重 Qlib 自动化循环，`TradingAgents` 聚焦多角色辩论，Qlib/Backtrader 是成熟的单一执行引擎。**RAQS 把端到端确定性量化栈（单因子诊断、14 类估计器、Barra 风格风险、10 种优化器、`2.3e-8` 双引擎多头复算、3 套守恒子账本）与硬性防作弊治理贯通一体**：`temporal_leakage_redline`、9 层 OS 沙箱自定义与逐日因果回放、4 席投委会 SHA-256 `cohort_gate`、谱熵 `N_eff` / 主动超额 DSR / 封存 OOS（`holdout_uses = 0`），以及可 100% 离线运行的本地智能体底座（`llama-server`、DuckDB 省 87.4% Token、`18/18` 压缩后原文召回）。

---

## 实证基准与对照 A/B 结果

<div align="center">
  <img src="docs/assets/zh-CN/benchmarks.svg" width="960" alt="RAQS v0.5.0 实证基准与对照 A/B 看板" />
</div>

<br />

RAQS 的每项核心能力均经过配对对照（Before → After）A/B 实测或机构级多年面板 / 真机内核压测验证后才进入默认主链：

| 能力模块与评测设置 | 基线表现 | RAQS 实测结果 | 关键提升幅度 |
| --- | --- | --- | --- |
| **8 年中证 500 机构级 PIT 面板**（`1,181` 股 × `1,189` 交易日） | 冷构建 `39.7 s` | 热缓存复跑 **`18.0 s`** · Parquet Sidecar 精度 **`4.5e-13`** | 复跑耗时 **`-54.7%`** · **`21/21`** 内部账务对账残差 `<= 1e-6` |
| **双引擎会计复算一致性**（`Qlib ↔ Backtrader Cerebro` · `607` 股动态 A 股 PIT 面板；引擎市场无关） | 未校验的单向量化引擎账务 | 终值净值偏差 **`2.3e-8`** | 跨引擎逐笔复算核账，覆盖复权、退市清算、印花税、`sqrt_adv` 冲击与参与率上限 |
| **行情与成交表分析型 SQL**（`L0 DuckDB` 配对 A/B · `4,680` 根 K 线 + `307` 笔成交 · `0` 工具名提示） | 精确完成 `0/4` · `501.3s` · `3.15M` tokens | **`4/4 (100%)`** · **`163.4s`** · **`398K`** tokens | **`0/4 → 4/4`** 精确完成（`N=4` 配对）· 耗时 **`-67.4%`** · Token **`-87.4%`** · `0` 留出期泄露 |
| **长财报检索与章节树导航**（`Hybrid+` 本地 MLX + `PageIndex L1` · `4` 份真实 SEC 10-Q 财报 + `180` 条查询） | `R@5` `0.858 / 0.605` · 多章节 `5/8` · 负例 `0/2` | **`R@5` `0.975 / 0.944`** · **`13/13 (100%) Rank #1`** · **`8/8`** 多章节 · **`2/2`** 负例 | **`MRR` `0.681/0.485 → 0.936/0.879`** · Token **`-21.9%` 至 `-50.5%`** · 耗时最高 **`-51.4%`** |
| **双层 RSI 自我演进**（RAQS 实机 `300` 样本 `sign_flip` 与 `484` 笔成交群体回放；80 题离线设计说明见 `docs/zh-CN/BENCHMARKS.md`） | 无回放门禁的手动提示词改动 | RAQS 实机 `sign_flip` **`0/300`** 误差与 **`484` 笔成交**群体回放通过 | 在四桶保护 + OBF α 消耗下实机端到端诊断并回放验证缺失专家技能挂载（共存规则裁剪另经 2×2 四臂消融门禁验证） |
| **自适应作用域记忆与技能路由**（`20` 条零重叠留出查询 + `20` 次真实路由运行） | 全文召回 `11/16 (68.8%)` · 多记忆 `0/5` · 噪声 `1.00` · Top-1 `92.3%` | **`16/16 (100%)`** · **`5/5`** 多记忆 · **`0.00`** 噪声 · Top-1 **`100%`**（首轮 `All@4` **`8/8`**） | 全文召回 **`+31.2 pp`** · 无关噪声清零 · **`0`** 误读与 **`0`** 版本泄露 |
| **上下文两级压缩与压缩后精确召回**（长程多轮会话 · 微压缩 + 全量 `/compact` + 双重问答实测） | 未压缩 `99.4K` 字符载荷与 `43.0K` token 历史 | 微压缩 **`-97.7%`**（`99,384 → 2,299` 字符）· 全量 `/compact` **`-50.9%`**（`43,035 → 21,134` tokens） | 压缩后精确召回 **`18/18 (100%)`**（活跃摘要句柄/指标 `7/7` + 自主调用 `episode_read` 回查归档原文 `11/11` 含精确行号引用）· **`0`** 句柄丢失 · **`0`** 已撤回记忆复活 |
| **操作系统沙箱对抗压测与封存 OOS**（恶意自定义因子与越权逃逸压测） | 宿主裸子进程 / 无保护留出期 | **`120 万` NaN** 恶意输入与 **8 路**越权套件拦截通过 | **macOS Seatbelt** 与 **Linux `bwrap`** 真机内核默认拒绝（fail-closed）实证（断网、只读挂载、`RLIMIT_CPU` 强杀）；一次性封存样本外 `holdout_uses = 0` |

完整实验方法、本地复跑命令与自动化测试规模（`pytest` + Studio `node:test`）见 [基准与验证](docs/zh-CN/BENCHMARKS.md)。

---

## 工作原理

<div align="center">
  <img src="docs/assets/zh-CN/how-it-works.svg" width="960" alt="RAQS 端到端量化研究与可信证据闭环" />
</div>

完整子系统设计、模块源码归属、Plan DAG 与 `InputBinding`、压缩片段时间线与双层 RSI 机制见 [系统架构](docs/zh-CN/ARCHITECTURE.md)。

---

## 快速开始（零 LLM Key 确定性示例）

### 环境要求

- **Python 3.12+**（配备 [`uv`](https://docs.astral.sh/uv/)）与 **Node.js 24+**（`npm`）
- **操作系统沙箱**：macOS Seatbelt（`libsandbox` / `sandbox-exec`，LightGBM 另需 `brew install libomp`），Linux 安装 `sudo apt install bubblewrap`

### 克隆、生成确定性示例并启动 Studio（首次安装依赖约 2–5 分钟）

```sh
git clone https://github.com/FREGOLA-REX/RAQS.git
cd RAQS

# 1. 安装 Python 量化引擎依赖
uv sync --extra dev --extra public-data

# 2. 生成确定性双时态 PIT 示例工作区（无需任何 LLM Key）
uv run python -m raqs --config profiles/local.json --root .raqs-example prepare-example

# 3. 安装、构建并启动 RAQS Studio
cd studio
npm ci
npm run build
npm start -- --root ../.raqs-example
```

浏览器打开 **<http://127.0.0.1:8780>**。Studio 通过私有 Unix Socket 自动托管本地 Python 引擎。

可在界面 **设置（Settings）** 中配置 OpenAI、Anthropic 或复用本机已登录的 Codex CLI，或启动时直接指定模型：

```sh
npm start -- --model codex/gpt-5:high
```

完整安装、可选 SearXNG + Jina Reader 网页抓取、自定义端口、运行时开关与全套测试命令见 [快速开始](docs/zh-CN/GETTING-STARTED.md)。

---

## 中文界面总览

<table>
  <tr>
    <td width="33.3%" align="center">
      <a href="docs/assets/zh-CN/home-chat.png"><img src="docs/assets/zh-CN/home-chat.png" alt="RAQS 研究工作台对话与计划执行" /></a>
      <br /><sub><strong>研究工作台与计划执行</strong><br />假设对话、结构化多步计划与可溯源交付链接</sub>
    </td>
    <td width="33.3%" align="center">
      <a href="docs/assets/zh-CN/strategy-backtest.png"><img src="docs/assets/zh-CN/strategy-backtest.png" alt="RAQS 研究报告与封存样本外状态" /></a>
      <br /><sub><strong>研究报告与封存样本外纪律</strong><br />扣费净值曲线、夏普/回撤指标与未触碰留出期标识</sub>
    </td>
    <td width="33.3%" align="center">
      <a href="docs/assets/zh-CN/factors-pit.png"><img src="docs/assets/zh-CN/factors-pit.png" alt="RAQS PIT 因子库与 IC 置信区间" /></a>
      <br /><sub><strong>PIT 因子库与信号诊断</strong><br />已测信号定义、IC 置信区间标尺、持仓周期与显著性</sub>
    </td>
  </tr>
  <tr>
    <td width="33.3%" align="center">
      <a href="docs/assets/zh-CN/market-chart.png"><img src="docs/assets/zh-CN/market-chart.png" alt="RAQS 交互式行情 K 线与回测模拟成交叠加" /></a>
      <br /><sub><strong>交互式行情图与回测模拟成交叠加</strong><br />日线 K 线、持仓区间高亮、逐笔买卖点与组合权重</sub>
    </td>
    <td width="33.3%" align="center">
      <a href="docs/assets/zh-CN/agents-org.png"><img src="docs/assets/zh-CN/agents-org.png" alt="RAQS 多智能体组织与能力挂载工作台" /></a>
      <br /><sub><strong>多智能体组织与能力挂载</strong><br />组织汇报树、技能挂载、近期活动与待决改进提案</sub>
    </td>
    <td width="33.3%" align="center">
      <a href="docs/assets/zh-CN/learning-rsi.png"><img src="docs/assets/zh-CN/learning-rsi.png" alt="RAQS 双层 RSI 学习漏斗与改进提案" /></a>
      <br /><sub><strong>双层 RSI 学习漏斗与改进提案</strong><br />复盘漏斗、已采用技能/记忆与待研究员决策提案队列</sub>
    </td>
  </tr>
</table>

---

## 演进路线图（Roadmap）

欢迎社区参与架构讨论、提出 RFC 或直接提交 Pull Request：

- [x] **v0.5.0** — 双时态 PIT 引擎、Qlib ↔ Backtrader Cerebro 复算一致性（`2.3e-8`）、9 层 OS 沙箱（Seatbelt 与 `bwrap`）、L0–L4 财报检索库、两级压缩与 `18/18` 精确召回、封存 OOS 与双层 RSI
- [ ] **可插拔模拟盘与券商交易适配器（`ExecutionAdapter`）** — 统一的可选模拟盘仿真与外部券商/柜台接入协议（如 IBKR、Alpaca、富途、QMT/CTP 等）*（欢迎参与 RFC 与 PR）*
- [ ] **全市场流式回测引擎** — 面向 5,000+ 全市场标的与超长历史周期的低内存流式回测引擎
- [ ] **内置常用策略与因子模板库** — 覆盖横截面多因子、趋势、事件驱动等经典研究基线 *（适合首次 PR）*
- [ ] **社区行情与基本面数据源适配器** — 拓展更多免费公开、宏观与海外市场数据接入 *（欢迎 PR）*

有兴趣共建？欢迎查看 [`help wanted`](https://github.com/FREGOLA-REX/RAQS/labels/help%20wanted) 议题、在 [Discussions](https://github.com/FREGOLA-REX/RAQS/discussions) 留言投票，或阅读 [贡献指南](CONTRIBUTING.md)。

---

## 文档导航

| 专题指南 | 内容概览 |
| --- | --- |
| [快速开始](docs/zh-CN/GETTING-STARTED.md) | 环境准备、零密钥确定性示例（首次约 2–5 分钟）、模型配置、可选 SearXNG/Jina 与全套测试命令 |
| [系统架构](docs/zh-CN/ARCHITECTURE.md) | 双平面解耦、源码目录映射、Plan/DAG 生命周期、上下文压缩与双层 RSI |
| [量化方法论](docs/zh-CN/QUANT-METHODOLOGY.md) | 双时态 PIT、逐日因果回放、Qlib ↔ Cerebro 复算、真实摩擦与封存 OOS |
| [安全模型](docs/zh-CN/SECURITY-MODEL.md) | 9 层 OS 沙箱（Seatbelt `libsandbox`/`sandbox-exec` 与 `bwrap`）、四路统一脱敏与威胁边界 |
| [基准与验证](docs/zh-CN/BENCHMARKS.md) | 完整对照 A/B 指标、`2.3e-8` 一致性、沙箱压测、测试规模与本地复跑方法 |
| [视觉与设计系统](DESIGN.md) | Refined Desk 视觉 Token、主题预设、字体与无障碍规范 |
| [参与贡献与安全政策](CONTRIBUTING.md) | 贡献流程（[CONTRIBUTING.md](CONTRIBUTING.md)）、[SECURITY.md](SECURITY.md) 与 [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md) |
| [双语文档总索引](docs/README.md) | 中英文档对照入口与版本历史（[CHANGELOG.md](CHANGELOG.md)） |

---

## 同系列本地优先开源项目

- [**Keelbay**](https://github.com/FREGOLA-REX/keelbay) —— 本地多编程 Agent 协作工作台：为 Codex、Claude Code 与 Antigravity 提供隔离 Git Worktree、精确字节 SHA-256 独立盲审与受控本地记忆（AGPL-3.0）。

---

## 开源协议与商业授权

本项目采用 **[GNU Affero General Public License v3.0 (AGPL-3.0)](LICENSE)** 协议开源，并同步提供 **商业双授权**（用于闭源集成或非开源托管服务，详见 [NOTICE](NOTICE)）。**RAQS** 名称与图标商标归 `FREGOLA-REX` 所有。

<a id="免责声明"></a>

## 免责声明

RAQS **v0.5.0** 是一款**本地量化研究与回测模拟工作台**，仅供量化研究、策略验证与教学分析使用。当前版本**不**提供云端托管、券商下单接口或实盘自动交易功能；未来若引入可选的模拟盘仿真或外部券商连接器，亦将作为完全由用户显式配置与启用的独立插件，相关实盘下单、合规与资金风险均由用户自行承担。本项目产出的任何研究报告、因子诊断或回测指标均**不**构成投资建议、招揽或未来收益保证。历史与模拟数据受模型假设、数据质量、流动性与市场风格变化影响，请谨慎独立判断。
