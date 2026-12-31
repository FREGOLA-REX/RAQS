# Getting Started with RAQS

**RAQS — Reproducible Agentic Quantitative Studio** runs completely on your local machine: a Python quantitative engine (`raqs/`) paired with a Node.js + React agent workbench (`studio/`).

[English](GETTING-STARTED.md) · [简体中文](zh-CN/GETTING-STARTED.md) · [Documentation Index](README.md) · [Back to README](../README.md)

---

## 1. Prerequisites

| Requirement | Version / Package | Notes |
| --- | --- | --- |
| **Python** | `3.12+` with [`uv`](https://docs.astral.sh/uv/) | Manages the Python virtual environment and quantitative engine dependencies |
| **Node.js** | `24+` (`npm`) | Runs the RAQS Studio server (`pi-durable`) and compiles the web workbench |
| **OS Sandbox** | macOS Seatbelt (`libsandbox` / `sandbox-exec`), or Linux `bubblewrap` (`bwrap`) | **Mandatory** for custom factors, custom methods, and skill scripts; RAQS fails closed if OS isolation is absent |
| **OpenMP (macOS)** | `brew install libomp` | Required for LightGBM tree models on macOS |

On Debian / Ubuntu / WSL:

```sh
sudo apt update && sudo apt install -y bubblewrap
```

---

## 2. Clone, Install, and Launch

```sh
git clone https://github.com/FREGOLA-REX/RAQS.git
cd RAQS

# 1. Install the Python quantitative engine
uv sync --extra dev --extra public-data

# 2. Install, build, and launch RAQS Studio
cd studio
npm ci
npm run build
npm start
```

Open **<http://127.0.0.1:8780>** in your browser. Studio automatically spawns and manages the private local Python engine over a Unix domain socket; you do not need to run a second server manually.

By default, workspace state lives in `.raqs-studio/` inside the checkout (ignored by Git). Pass `--root` and `--port` to isolate multiple workspaces:

```sh
npm start -- --root ../.raqs-research --port 8781
```

---

## 3. Try the Engine Without an LLM Key (Deterministic Example, ~2–5 Min First Setup)

Before connecting any model provider, you can seed a deterministic bitemporal Point-in-Time (PIT) simulated market and inspect the engine catalog from the repository root:

```sh
uv run python -m raqs --config profiles/local.json --root .raqs-example catalog
uv run python -m raqs --config profiles/local.json --root .raqs-example prepare-example
```

This creates a local workspace under `.raqs-example/` with simulated daily prices, corporate actions, constituents, and PIT attributes that you can open directly in Studio:

```sh
cd studio && npm start -- --root ../.raqs-example
```

---

## 4. Configure Model Providers

RAQS Studio supports standard OpenAI, Anthropic, local Codex CLI, and **100% air-gapped local OpenAI-compatible servers** (such as `llama-server` via `RAQS_LOCAL_MODELS` and `--model local/<id>:high`):

- **In the UI**: Open **Settings › Models** to sign in or configure API keys and assign models per role (main conversation, planning, verification, background tasks).
- **Via CLI override**: Reuse a signed-in local Codex CLI directly (or connect a local `llama-server`):

```sh
cd studio
npm start -- --model codex/gpt-5:high
# Or air-gapped local model:
# RAQS_LOCAL_MODELS=http://127.0.0.1:8080/v1 npm start -- --model local/<model-id>:high
```

Runtime switches and per-role model bindings are persisted as versioned JSON under `<root>/runtime-control/` and can also be updated via CLI:

```sh
cd studio
node src/control.ts --root ../.raqs-studio state
node src/control.ts --root ../.raqs-studio set planner=off --reason "single-turn test"
```

---

## 5. Optional: Local Web Search & Document Reader

To search the web and ingest online reports as immutable Library snapshots with citations:

```sh
deploy/searxng/run.sh
```

- Set `RAQS_WEB_SEARCH_URL` to point at an existing SearXNG instance.
- Set `RAQS_JINA_API_KEY` to raise Jina Reader's anonymous rate limit for web and online PDF snapshots.

---

## 6. Run the Verification Suite

Verify your installation end-to-end with zero bytecode pollution:

```sh
# Python quantitative engine lint + full test suite
PYTHONDONTWRITEBYTECODE=1 uv run ruff check raqs tests
PYTHONDONTWRITEBYTECODE=1 uv run pytest -q -n auto

# Studio typecheck + production bundle + full test suite
cd studio
PYTHONDONTWRITEBYTECODE=1 npm run check
PYTHONDONTWRITEBYTECODE=1 npm run build
PYTHONDONTWRITEBYTECODE=1 npm test
```

---

## Next Steps

- Understand how the Node.js Studio plane and Python Engine communicate: [System Architecture](ARCHITECTURE.md)
- Learn how PIT provenance, dual-engine parity, and sealed OOS work: [Quantitative Methodology](QUANT-METHODOLOGY.md)
- Inspect the 9-layer OS sandbox and fail-closed boundaries: [Security Model](SECURITY-MODEL.md)
- Review verified test scale and benchmark numbers: [Benchmarks](BENCHMARKS.md)
