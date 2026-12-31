# Words in both languages (§239)

Every catalog under `web/src/i18n/` uses these words. One thing has one word in each language, the same on every page.
Add a term here before you use a new one in two places.

## How Chinese reads

- Address the reader as 你, never 您. Short, plain and friendly; say what to do, then why.
- Chinese punctuation in Chinese sentences: ，。：；！？（）“”. Keep the ellipsis as `…`.
- One space between Chinese and a Latin word or a number: `3 个对话`, `用 API 密钥登录`. No space before Chinese punctuation.
- Numbers, percentages, codes and ids stay as they are: `+5.18%`, `SH600000`, `study-…`.
- Product and model names stay in Latin script: RAQS, ChatGPT, Claude, OpenRouter, Codex, BaoStock.
- English plurals become a measure word: `plural(n, "conversation")` → `${n} 个对话`.
- Text the agents write (replies, titles, reports) is content, not a catalog entry; it keeps its own language.

## Pages and objects

| English | 中文 |
|---|---|
| Home | 首页 |
| Project | 项目 |
| Documents | 文档 |
| Materials (Library) | 资料（资料库） |
| Source (one saved material) | 资料 |
| Artifact / output | 成果 |
| Note | 笔记 |
| File | 文件 |
| Strategy | 策略 |
| Data / dataset | 数据 / 数据集 |
| Market | 行情 |
| Factor | 因子 |
| Agent | 智能体 |
| Schedules | 定时任务 |
| Settings | 设置 |
| Conversation | 对话 |
| Task | 任务 |
| Step | 步骤 |
| Plan | 计划 |
| Research Assistant | 研究助理 |
| Research report | 研究报告 |
| Study | 研究 |
| Run | 运行 |
| Backtest | 回测 |
| Evidence | 证据 |
| Skill | 技能 |
| Memory | 记忆 |
| Plugin | 插件 |
| Connector | 连接器 |
| Learning | 学习 |
| Playbook | 工作手册 |
| Organization | 组织 |
| Automatic research | 自动研究 |
| Campaign (one run of automatic research) | 一次自动研究（第 3 次自动研究、之前的自动研究） |
| Round | 轮 |
| Work unit | 工作单元 |
| Coordinator | 协调者 |
| Handoff | 交接 |
| Deliverable | 交付物 |
| Acceptance | 验收 |
| Agent Builder | 智能体构建器 |
| Brief (Agent Builder) / brief (research, round) | 需求说明 / 简报 |
| Sandbox / trial | 沙箱 / 试运行 |
| Member / Team / Stage | 成员 / 团队 / 阶段 |
| Reports to / agents under it | 汇报给 / 下属智能体 |
| Mount / take off | 挂载 / 取下 |
| Delegate | 分派 |
| Retire | 停用 |
| Install / uninstall | 安装 / 卸载 |
| Asset | 资产 |
| Instructions | 指令 |
| Capability | 能力 |
| Workbench | 工作台 |
| Snapshot | 快照 |
| Reference (@, what a result is compared with) | 引用 / 参照 |
| Sources (citations) / origin (where a thing came from) | 来源 / 出处 |
| Version in use | 在用版本 |
| Experiment (platform runs) / trial (statistics) | 实验 / 试验 |
| Regression (got worse) | 退化（不用“回归”，避免和统计混淆） |
| Memory kinds: fact / decision / pitfall / lesson / method | 事实 / 决定 / 易错点 / 经验 / 方法 |
| Proposal | 提议 |
| Draft | 草稿 |
| Version | 版本 |
| Model | 模型 |
| Budget | 预算 |
| Token | token |

## Actions

| English | 中文 |
|---|---|
| Sign in / Sign out | 登录 / 退出登录 |
| API key | API 密钥 |
| Adopt | 采用 |
| Publish | 发布 |
| Archive / Restore | 归档 / 恢复 |
| Pin | 置顶 |
| Rename | 重命名 |
| Delete | 删除 |
| Retry | 重试 |
| Cancel | 取消 |
| Save | 保存 |
| Close | 关闭 |
| Open | 打开 |

## States (§140)

| English | 中文 |
|---|---|
| Working | 进行中 |
| Needs you | 待你处理 |
| Needs your answer / decision | 等你回答 / 等你决定 |
| Waiting for results | 等待结果 |
| Paused | 已暂停 |
| Not started | 未开始 |
| Done | 已完成 |
| Blocked | 受阻 |
| Stopped | 已停止 |
| Timed out | 已超时 |
| Failed | 失败 |
| Taken back | 已撤回 |
| Delivered | 已交付 |

## Measures (§128)

| English | 中文 |
|---|---|
| Net return | 净收益率 |
| Relative return | 相对收益率 |
| Sharpe ratio | 夏普比率 |
| Max drawdown | 最大回撤 |
| Turnover | 换手率 |
| IC / Rank IC / ICIR | IC / Rank IC / ICIR |
| t-statistic | t 值 |
| Benchmark | 基准 |
| Universe | 股票池 |
| Rebalance | 调仓 |
| Holdings | 持仓 |
| Portfolio | 组合 |
| Horizon / holding period (a stretch held) | 持有期 / 持仓区间 |
| Percentage points (pp) | 个百分点（pp） |
| Search period / test period / training period | 搜索期 / 测试期 / 训练期 |
| Holdout (window) / its check / its evaluation | 留出期 / 留出期检验 / 留出期评估 |
| In-sample / out-of-sample | 样本内 / 样本外 |
| Baseline / control | 基线 / 对照 |
| Walk-forward | 滚动前推 |
| Overfitting probability (PBO) / deflated Sharpe probability | 过拟合概率（PBO） / 紧缩夏普概率 |
| Bar / daily bars / N-minute bars | K 线 / 日线 / N 分钟线 |
| Session (a trading day) | 交易日 |
| Instrument / instrument code | 标的 / 标的代码 |
| Commission / slippage / stamp duty / market impact | 佣金 / 滑点 / 印花税 / 市场冲击 |
| Fees (all trading fees) / costs | 手续费 / 成本 |
| Fill / fill price | 成交 / 成交价 |
| Basis point (bps) | 基点 |
| Adjusted / traded price basis | 复权 / 不复权 |
| Winsorize / standardize / neutralize | 缩尾 / 标准化 / 中性化 |
| Index names | 沪深300、中证500、中证1000、上证50、科创50（专名，数字前不加空格） |
