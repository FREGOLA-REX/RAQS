# 量化方法论（Quantitative Methodology）

RAQS 围绕一条科学底线构建：**只有当另一位独立研究员能够基于每个历史时点真实可知的信息、真实交易摩擦与透明的多重检验账本复现同一结果时，一项量化结论才成立。**

> **诚实拒收是一等公民。** 证明一条候选策略在扣费后无正收益、存在 PIT 资格违规或判定为 `abstain_no_edge`，与发现有效策略同等重要。

[English](../QUANT-METHODOLOGY.md) · [简体中文](QUANT-METHODOLOGY.md) · [文档索引](../README.md) · [返回中文 README](../../README.zh-CN.md)

---

## 1. 双时态 PIT（Point-in-Time）数据纪律

![研究对照纪律](../figures/research-comparison.svg)

`raqs/` 中每一条财务基本面、业绩重述、指数成分变更与事件脉冲都携带两个独立时间戳：

- **`effective_at`**：该数值所描述的会计报告期或公司行为生效日期。
- **`available_at`**：市场首次合法获知该记录的精确时刻（盘后公告自动顺延至下一可交易日）。

### 强制 PIT 保护机制

| 保护项 | 强约束行为 |
| --- | --- |
| **字段级 PIT 资格门禁** | 非 PIT 静态快照字段（例如免费公开接口返回的“当前行业分类”或推算市值）均带显式资格标签，在历史截面中性化、组合行业约束与归因计算中 **fail-closed 硬阻断**。 |
| **公司行为复权** | 分红与送转按上市日期锚定向后复权，保持历史价格比率连续，同时不把未来复权系数泄露给原始流动性筛选。 |
| **退市与停牌处理** | 退市标的在其存续期内完整保留于历史股票池，并在完整日历上按承接价清算以杜绝幸存者偏差；停牌标的在调仓时严格遵守不可成交约束。 |
| **因果标签成熟期** | 监督学习模型仅使用在训练截止日前前瞻收益窗口已完全到期的样本标签。 |

---

## 2. 全套量化因子研究流程、因果校验与财报防事后诸葛亮红线

RAQS 在确定性引擎护栏内贯通了完整的机构级量化因子研究流水线：

1. **信号与因子构造**：声明式 Qlib 表达式（29 个算子 + AST 规范化 + 内置 `qlib_alpha158_ohlcv` 配方）、沙箱自定义 Python 因子（`compute(prices, attributes)`）、**8 个因果日内微观结构特征**（`raqs/intraday_features.py`：严格 `<= 15:00:00+08:00`、90% 覆盖率、零插值——`intraday_rv`、Amaya `intraday_rskew`/`intraday_rkurt`、`vwap_close_gap`、`open_vol_share`、`close_vol_share`、`am_pm_ret_spread`、`smart_money_q`），以及受 **`temporal_leakage_redline`** 保护的非结构化财报 Alpha（`raqs/filing_alpha.py` 硬拒绝在 `<= model_knowledge_cutoff` 的历史回测窗口运行 LLM 情绪/多空打分，强制精确表格坐标 `res-...@rev:t{page}-{idx}` + 冻结 SHA-256 词典）。
2. **因子清洗与单因子统计诊断（`raqs/factors.py`、`factor_statistics.py`、`transforms.py`、`group_portfolios.py`）**：MAD/分位去极值、截面 Z-score 标准化、线性与非线性行业/风格中性化（`cubic_poly`/`cubic_spline`）、仅训练集拟合的 PCA/ZCA/正交化；多持有期日度 **IC / RankIC / ICIR**、Newey-West HAC 置信区间、IC 衰减曲线、稳定性与风格暴露，以及真实扣费 **分层组合账户（Quantile Group Accounts）**（严格区隔于多空信号分层）。
3. **逐日因果前缀回放与 9 层沙箱可扩展流水线（`raqs/custom.py`、`custom_methods.py`）**：自定义因子在 9 层 OS 沙箱内经批量值与逐日 `available_at <= t` 切片对比（有偏差即拒收）；除自定义因子外，全部 **9 个层级**（`factor`、`universe`、`processing`、`transform`、`model`、`composition`、`portfolio`、`costs`、`objective`）均支持沙箱 Python 扩展，并经双进程锁步 `1e-9` 确定性与运行期解释器/RNG 不可变审计。

---

## 3. 14 类 ML 估计器、结构化风险模型、双引擎复算与专业子账本

向量化回测适合快速筛选，事件驱动账户模拟擅长捕获真实撮合、现金头寸、整手取整与调仓边界问题。RAQS 在纯多头权益账户上同时运行两者并相互交叉复算：

- **向量化引擎（Qlib）**：高效的截面信号打分、组合权重生成与换手归因。
- **事件驱动引擎（Backtrader Cerebro）**：逐 Bar 下单、现金与持仓台账及回合交易成交记录。
- **数值一致性**：在 607 只历史动态 A 股成分 PIT 面板上，相同撮合规则下的终值净值偏差实测为 **`2.3e-8`**。

### 14 类内置量化 ML 估计器、风险建模与独立子账本

- **14 类内置估计器（`raqs/estimators.py`、`raqs/models.py`）**：`ols`、`ridge`、`lasso`、`elastic_net`、`multi_task_elastic_net`、`huber`、`quantile`（HiGHS）、`constrained`（CVXPY/CLARABEL，支持系数上下界/非负/和约束）、`pls`、`random_forest`、`gradient_boosting`（HistGBDT）、`lightgbm`（MSE/L1/Huber/Quantile + 按日分组 `LambdaRank`/`XE_NDCG`）、`linear_rank_ic`（L-BFGS-B Cosine-IC 与 ListNet）以及 `direct_sharpe_linear`（带换手惩罚端到端直优夏普）。均支持固定或滚动重训（`lookback`、`refit_every`）、到期标签截断（`fit_index - maximum_horizon - 1`）以及带 SHA-256 断点校验的有界 Optuna TPE / 网格 / 随机搜索（`raqs/optimization.py`）。
- **Barra USE4/CNE6 风格结构化风险模型（`raqs/factor_risk.py`）**：内置 6 种协方差模型，含 10 维 `structural_multifactor`（市场截距、6 个 A 层风格因子、4 个 PIT 门控 B 层基本面风格因子、市值加权零和行业、WLS、双半衰期 EWMA `42/126`、Newey-West HAC、确定性 Menchero-Wang-Orr 特征因子风险调整 ERA、因果因子/特质 VRA 与低秩 $O(NK)$ CVXPY 二次型）。
- **10 种组合优化器与真实摩擦**：内置 `top_k`、`min_variance`、`mean_variance`、`erc`、`hrp`、`herc`、`black_litterman`、`dynamic_mpo`、`robust_mvo` 与沙箱 `custom`，叠加 `icir_net_cost`、PIT 分层滑点、A 股卖出印花税、`sqrt_adv` 冲击、成交量参与率上限以及 `1.5×–2×` 成本与 `+1` bar 延迟压力测试。
- **3 套独立守恒验算专业子账本工作流（`raqs/subledgers.py`）**：与纯多头主回测引擎严格隔离——指数增强对账（权重和误差 `<= 1e-4`、守恒容差 `<= 1e-6`）、融券多空保证金（PIT 可融券池、日融券息、强制召回、维持担保比例）与股指期货对冲（中金所 `IC`/`IM`/`IF`/`IH`、严格区分 T+0 期货与 T+1 股票分账、`<= 1e-6` 守恒），并配 **Carino 对数精确收益归因** 与逐股回撤片段拆解（`raqs/attribution.py`）。
- **约束 fail-closed 与账户分离**：换手率、行业暴露或跟踪误差约束若无可行解直接报错拒收；多空分层收益仅作为信号诊断指标，绝不冒充可交易账户净收益。

---

## 4. 反 p-hacking：`trial_ledger`、主动超额 DSR / Purged PBO、量化投委会与封存样本外

静默反复试错是自动化量化研究最大的过拟合陷阱。RAQS 通过四重硬门禁予以根除：

1. **防篡改 `trial_ledger` 与镜像垂钓检测**：针对同一数据暴露家族执行的每个唯一候选配置跨研究永久累计至 `N_raw`，同时检测对称 `+1/-1` 镜像因子垂钓行为（`raqs/studies.py`）。
2. **机构级多重检验统计诊断（`raqs/selection.py`）**：
   - **Shannon 谱熵有效独立试验数 `N_eff`**：按候选收益相关性矩阵有效秩折算独立试验数，避免高度相关克隆微调扭曲惩罚。
   - **相关去偏的主动超额与总超额 DSR**：总超额 DSR 采用全家族未截断 `all_trial_sharpes` 离散度；存在非退化基准时，RAQS 强制 fail-closed 以**主动超额 DSR**（`r_p - r_b`，采用同量纲留存队列主动超额 IR 离散度叠加全家族未截断 `N_raw` 与 `1/sqrt(1 - rho_bar)` 相关去偏，`DEFAULT_DSR_MIN = 0.75`）作为唯一门禁，防止市场 Beta 冒充 Alpha。
   - **Purged & Embargoed CSCV（PBO）+ 滚动前推（Anchored Walk-Forward）**：切分前自动 Purge 至少 `max(1, horizon)` 根 bar、切分后 Embargo（`DEFAULT_PBO_MAX = 0.50`），产出三态 fail-closed 裁决（`measured_ok` / `adverse` / `uncomputable`）。
   - **20,000 次配对块自助法 + 60 日分块对比 + Newey-West HAC**：保留自相关结构并做 Hall-Wilson / Ledoit-Wolf 零中心化校正；采用后通过 60 日块自助法监测衰减，并设防回滚 OOS 截止底线（`raqs/tracking.py`）。
3. **一次性封存样本外与跨研究 `M_max = 5` 预算（`raqs/studies.py`）**：
   - 任何 `split="search"` 探索运行只要重叠封存留出期，立即触发 `holdout_contaminated_by_search` 永久作废该窗口。
   - 同族跨研究最多允许 `M_max = 5` 次独立检验，批检验用 **Holm-Bonferroni**、序贯检验用**前置几何 α 分配（`delta = 0.70`）**，代码显式禁止在策略 OOS 上使用后置 OBF（OBF 仅用于 Agent RSI 评估）。
4. **4 席机构级量化投委会（`studio/src/agents/quant-ic.ts`）**：运行时 `HTTP 403` 强制职责分离（仅搜索集`因子研究员`、只读`风控与成本审查员`、只读`盲审量化审计员`与`组合构建师`），解锁封存 OOS 前须具备绑定精确 `candidateDigest` 且双审通过的密码学 SHA-256 `cohort_gate`。

---

## 5. 冻结度量协议

每项研究在启动前即冻结完整契约：

- 数据集快照与成分股规则
- 训练 / 验证 / 封存样本外区间划分
- 成交口径（`next_open` 或 `next_close`、`ioc` / `gtc`、可选 `+1–5` bar 执行延迟；日线绝不伪造日内分钟成交）
- 佣金、印花税、滑点与市场冲击参数
- 优化目标与硬风控约束

修改任一条款都将生成新协议与新试验谱系，历史对比始终锚定原始契约。

---

## 相关文档

- [系统架构](ARCHITECTURE.md)
- [安全模型](SECURITY-MODEL.md)
- [基准与验证](BENCHMARKS.md)
- [快速开始](GETTING-STARTED.md)
