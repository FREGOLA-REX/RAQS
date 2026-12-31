<div align="center">

<img src="docs/assets/logo.svg" width="96" height="96" alt="RAQS Logo" />

# RAQS — Reproducible Agentic Quantitative Studio

**本地优先的量化研究工作台：将云端或本机 CLI 模型（OpenAI、Anthropic、Codex CLI）与确定性 Python 双时态 PIT 引擎、双引擎会计回归验算及 9 层 OS 沙箱严格分层。**

*智能体负责规划研究与解读证据；确定性 Python 量化引擎冻结度量协议、操作系统级沙箱隔离代码、双引擎交叉复算每笔成交，并封存一次性样本外留出期。*

[**English**](README.md) · **简体中文** · [**快速开始**](docs/zh-CN/GETTING-STARTED.md) · [**系统架构**](docs/zh-CN/ARCHITECTURE.md) · [**基准与验证**](docs/zh-CN/BENCHMARKS.md) · [**更新日志**](CHANGELOG.md)

[![CI](https://github.com/FREGOLA-REX/RAQS/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/FREGOLA-REX/RAQS/actions/workflows/ci.yml)
[![License: Apache-2.0](https://img.shields.io/badge/License-Apache--2.0-2563EB?style=flat-square)](LICENSE)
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

- **双时态 PIT 与字段级准入校验：** 每条财报、业绩重述与成分变更均同时追踪 `effective_at` 与盘后可交易日 `available_at`；静态非 PIT 免费快照会自动打标，默认拒绝（fail-closed）并禁止混入历史中性化或归因。自定义因子强制逐日截取历史切片回放，偷看未来直接拦下。
- **双引擎独立复算，终值偏差低至 `2.3e-8`：** 向量化 Qlib 组合回测与事件驱动 Backtrader Cerebro 逐笔模拟成交交叉互验，覆盖 10 种组合优化器、印花税、`sqrt_adv` 市场冲击、参与率上限与退市/停牌规则（引擎市场无关，完整核算口径见 `docs/zh-CN/BENCHMARKS.md`）。
- **安全执行自定义研究代码：** 所有自定义因子、组合配置器与技能脚本均运行在 9 层默认拒绝（fail-closed）操作系统沙箱（macOS Seatbelt / Linux bubblewrap）内，断网且仅保留最小只读挂载。
- **原生反 p-hacking 与一次性封存样本外：** 每个候选配置永久记入防篡改试验账本，强制检验 1.5×–2× 成本压力与 DSR / PBO / Holm 多重检验校正，并硬性隔离一次性封存留出期。
- **精确数据表计算与长财报本地深读：** 智能体直接通过 `DuckDB` SQL 精确聚合行情与成交表，告别心算幻觉；并借助本地 MLX 混合检索与章节树导航深度通读 20 万字符以上的 SEC 财报与券商 PDF。
- **可审计、可回滚的自我演进工作流：** 将**策略自动研究**（因子、模型、组合）与**智能体自我改进**（技能、规范、记忆）解耦，任何改进均须通过 2×2 四组消融对照校验与研究员显式批准才生效。

---

## 与现有方案对比

| 平台 / 方案 | 双时态 PIT 与因果回放 | 双引擎复算（`Qlib ↔ Cerebro`） | 自定义代码 OS 沙箱 | 反 p-hacking（`trial_ledger` + 封存 OOS） | 多智能体工作台 + 双层 RSI | 本地优先与开源协议 |
| --- | --- | --- | --- | --- | --- | --- |
| **RAQS** | **内置**（`effective_at` / `available_at` + 逐日因果回放） | **内置**（实测终值净值偏差 `2.3e-8`） | **9 层默认拒绝（fail-closed）**（macOS Seatbelt / Linux `bwrap`） | **内置**（`trial_ledger`、DSR/PBO/Holm、一次性封存 OOS） | **内置**（持久化 DAG、L0–L4 资料库、四组消融 RSI） | **100% 本地 · Apache-2.0** |
| **AI 量化框架（RD-Agent / TradingAgents）** | `RD-Agent`：Qlib 因子/模型循环；`TradingAgents`：多角色多空辩论（无双时态 PIT 账本） | 单向量化引擎（`RD-Agent`）或无逐笔核账（`TradingAgents`） | `RD-Agent` 支持 Docker 容器隔离（无逐日因果前缀回放）；`TradingAgents` 运行于宿主进程 | 无不可变 `trial_ledger` 与一次性封存 OOS 硬锁 | 偏因子循环或角色辩论；无分离式四组消融 Agent RSI 与 L0–L4 财报库 | 本地 · MIT / Apache-2.0 |
| **Qlib / Backtrader / VectorBT** | 需手工维护 | 仅单引擎 | 无（直接运行于宿主进程） | 需手工表格记录 | 无 | 本地 · 混合 / 付费 Pro |
| **通用 AI 编程智能体** | 无（极易引入前视偏差） | 无 | 仅可选终端沙箱，无因果校验 | 无（反复静默试错刷分） | 单循环对话，无量化账本 | 本地或云端 · 混合 |
| **云端量化平台** | 平台托管 | 平台黑盒 | 云端容器 | 有限 / 无封存试验账本 | 无本地双层 RSI 或私有研报库 | 云端锁定 · 闭源 |

> **与 RD-Agent、TradingAgents 及经典回测框架的分工差异：** 微软 `RD-Agent` 专注基于 Qlib 的自动化因子/模型研发循环（支持 Docker 隔离），`TradingAgents` 聚焦多角色分析师/多空辩论，Qlib 与 Backtrader 是成熟的底层引擎。**RAQS 聚焦于将端到端确定性科研防作弊链路贯通**：硬双平面隔离让 Agent 无法碰指标与封存样本外（`holdout_uses = 0`）、字段级 PIT 准入 + 9 层 OS 沙箱内逐日切片因果回放、Qlib ↔ Cerebro 跨引擎复算一致性（`2.3e-8`；引擎市场无关）、DuckDB 精确行情表查询与长财报树导航，以及两级压缩（`-97.7% / -50.9%`）后的 `18/18` 精确原文找回。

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
| **双层 RSI 自我演进**（RAQS 实机 `300` 样本 `sign_flip` 与 `484` 笔成交群体回放；80 题离线设计说明见 `docs/zh-CN/BENCHMARKS.md`） | 无回放门禁的手动提示词改动 | RAQS 实机 `sign_flip` **`0/300`** 误差与 **`484` 笔成交**群体回放通过 | 在四桶保护 + OBF α 消耗 + 2×2 四组消融下，实机端到端诊断并回放验证缺失专家技能挂载 |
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
- **操作系统沙箱**：macOS 内置 `sandbox-exec`（LightGBM 另需 `brew install libomp`），Linux 安装 `sudo apt install bubblewrap`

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
| [安全模型](docs/zh-CN/SECURITY-MODEL.md) | 9 层 OS 沙箱（`sandbox-exec` / `bwrap`）、四路统一脱敏与威胁边界 |
| [基准与验证](docs/zh-CN/BENCHMARKS.md) | 完整对照 A/B 指标、`2.3e-8` 一致性、沙箱压测、测试规模与本地复跑方法 |
| [视觉与设计系统](DESIGN.md) | Refined Desk 视觉 Token、主题预设、字体与无障碍规范 |
| [参与贡献与安全政策](CONTRIBUTING.md) | 贡献流程（[CONTRIBUTING.md](CONTRIBUTING.md)）、[SECURITY.md](SECURITY.md) 与 [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md) |
| [双语文档总索引](docs/README.md) | 中英文档对照入口与版本历史（[CHANGELOG.md](CHANGELOG.md)） |

---

## 同系列本地优先开源项目

- [**Keelbay**](https://github.com/FREGOLA-REX/keelbay) —— 本地多编程 Agent 协作工作台：为 Codex、Claude Code 与 Antigravity 提供隔离 Git Worktree、精确字节 SHA-256 独立盲审与受控本地记忆（MIT）。

---

## 开源协议

本项目基于 [Apache License, Version 2.0](LICENSE) 协议开源。

<a id="免责声明"></a>

## 免责声明

RAQS **v0.5.0** 是一款**本地量化研究与回测模拟工作台**，仅供量化研究、策略验证与教学分析使用。当前版本**不**提供云端托管、券商下单接口或实盘自动交易功能；未来若引入可选的模拟盘仿真或外部券商连接器，亦将作为完全由用户显式配置与启用的独立插件，相关实盘下单、合规与资金风险均由用户自行承担。本项目产出的任何研究报告、因子诊断或回测指标均**不**构成投资建议、招揽或未来收益保证。历史与模拟数据受模型假设、数据质量、流动性与市场风格变化影响，请谨慎独立判断。
