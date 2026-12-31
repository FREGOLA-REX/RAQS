# 快速开始（Getting Started）

**RAQS — Reproducible Agentic Quantitative Studio** 完全运行在本地机器上：由 Python 量化引擎（`raqs/`）与 Node.js + React 多智能体工作台（`studio/`）组成。

[English](../GETTING-STARTED.md) · [简体中文](GETTING-STARTED.md) · [文档索引](../README.md) · [返回中文 README](../../README.zh-CN.md)

---

## 1. 环境准备

| 依赖项 | 版本 / 安装包 | 说明 |
| --- | --- | --- |
| **Python** | `3.12+` 与 [`uv`](https://docs.astral.sh/uv/) | 管理 Python 虚拟环境与量化引擎依赖 |
| **Node.js** | `24+`（`npm`） | 运行 RAQS Studio 服务（`pi-durable`）并构建前端工作台 |
| **操作系统沙箱** | macOS Seatbelt（`libsandbox` / `sandbox-exec`），或 Linux `bubblewrap`（`bwrap`） | 自定义因子、自定义方法与技能脚本**必备**；缺失时系统 fail-closed 拒收 |
| **OpenMP（macOS）** | `brew install libomp` | macOS 上运行 LightGBM 树模型所需 |

Debian / Ubuntu / WSL 安装 bubblewrap：

```sh
sudo apt update && sudo apt install -y bubblewrap
```

---

## 2. 克隆、安装并启动

```sh
git clone https://github.com/FREGOLA-REX/RAQS.git
cd RAQS

# 1. 安装 Python 量化引擎依赖
uv sync --extra dev --extra public-data

# 2. 安装、构建并启动 RAQS Studio
cd studio
npm ci
npm run build
npm start
```

打开浏览器访问 **<http://127.0.0.1:8780>**。Studio 会通过本机私有 Unix Socket 自动托管并管理 Python 量化引擎，无需手动另起进程。

默认工作区数据存放在仓库目录下的 `.raqs-studio/`（已被 `.gitignore` 忽略）。可通过 `--root` 与 `--port` 隔离多个独立研究目录：

```sh
npm start -- --root ../.raqs-research --port 8781
```

---

## 3. 零模型密钥确定性体验（首次装依赖约 2–5 分钟）

在配置任何 LLM 模型前，即可直接从仓库根目录生成一份确定性双时态 PIT 模拟市场数据并查看引擎目录：

```sh
uv run python -m raqs --config profiles/local.json --root .raqs-example catalog
uv run python -m raqs --config profiles/local.json --root .raqs-example prepare-example
```

随后即可在 Studio 中直接打开该示例工作区：

```sh
cd studio && npm start -- --root ../.raqs-example
```

---

## 4. 配置模型提供商

RAQS Studio 支持标准 OpenAI、Anthropic、本机已登录的 Codex CLI，以及**100% 离线本地 OpenAI 兼容推理服务**（如 `llama-server`，通过 `RAQS_LOCAL_MODELS` 与 `--model local/<id>:high` 接入）：

- **界面配置**：在 **设置 › 模型（Settings › Models）** 中配置 API Key 或登录态，并为不同角色（主对话、规划、独立审查、后台任务）分别指定模型。
- **命令行覆盖**：直接复用本机已登录的 Codex CLI（或连接本机 `llama-server`）：

```sh
cd studio
npm start -- --model codex/gpt-5:high
# 或完全离线本地模型：
# RAQS_LOCAL_MODELS=http://127.0.0.1:8080/v1 npm start -- --model local/<model-id>:high
```

运行时功能开关与分角色模型配置以版本化 JSON 保存在 `<root>/runtime-control/`，也可通过 CLI 查看或修改：

```sh
cd studio
node src/control.ts --root ../.raqs-studio state
node src/control.ts --root ../.raqs-studio set planner=off --reason "单轮测试"
```

---

## 5. 可选：本机网页检索与研报阅读

如需检索网页并将在线研报留存为可溯源的不可变资料库快照：

```sh
deploy/searxng/run.sh
```

- 可通过 `RAQS_WEB_SEARCH_URL` 指向已有 SearXNG 实例。
- 可通过 `RAQS_JINA_API_KEY` 提升 Jina Reader 的匿名抓取配额。

---

## 6. 运行自动化验证套件

使用 `PYTHONDONTWRITEBYTECODE=1` 在不污染仓库的前提下运行完整检查与测试：

```sh
# Python 量化引擎静态检查与全量测试
PYTHONDONTWRITEBYTECODE=1 uv run ruff check raqs tests
PYTHONDONTWRITEBYTECODE=1 uv run pytest -q -n auto

# Studio 类型检查、生产构建与全量测试
cd studio
PYTHONDONTWRITEBYTECODE=1 npm run check
PYTHONDONTWRITEBYTECODE=1 npm run build
PYTHONDONTWRITEBYTECODE=1 npm test
```

---

## 延伸阅读

- 了解 Node.js Studio 层与 Python 引擎如何协作：[系统架构](ARCHITECTURE.md)
- 深入双时态 PIT、双引擎复算与一次性封存样本外纪律：[量化方法论](QUANT-METHODOLOGY.md)
- 查看 9 层操作系统沙箱与 fail-closed 安全边界：[安全模型](SECURITY-MODEL.md)
- 查看工程测试规模与基准数据：[基准与验证](BENCHMARKS.md)
