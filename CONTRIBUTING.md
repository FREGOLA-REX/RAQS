# Contributing to RAQS

Thank you for your interest in contributing to **RAQS — Reproducible Agentic Quantitative Studio**!

## Core Engineering Principles

Before opening a pull request, keep RAQS's non-negotiable invariants in mind:

1. **Zero Lookahead & Bitemporal PIT Integrity**: Never leak future prices, future constituents, or post-date corporate actions into historical features or backtests.
2. **Honest Measurement Over Inflated Metrics**: Never relax transaction costs, bypass `trial_ledger` accounting, or touch sealed out-of-sample holdouts (`holdout_uses`) to make benchmarks look better.
3. **Fail-Closed Sandbox & Security**: Custom factors, custom methods, and skill scripts must execute inside native OS isolation (`sandbox-exec` / `bwrap`) and fail closed when isolation is unavailable.
4. **No Silent Constraint Dropping**: If a portfolio specification requires turnover, industry, or tracking-error constraints, unconstrained heuristics must refuse rather than silently ignore them.

## Local Development Setup

```sh
git clone https://github.com/FREGOLA-REX/RAQS.git
cd RAQS

# Python quantitative engine
uv sync --extra dev --extra public-data

# Studio agent plane & React web UI
cd studio
npm ci
npm run build
```

## Verification Checklist

Run the full lint, typecheck, build, and test suites before submitting a PR:

```sh
# From repository root
PYTHONDONTWRITEBYTECODE=1 uv run ruff check raqs tests
PYTHONDONTWRITEBYTECODE=1 uv run pytest -q -n auto

# From studio/
cd studio
npm run check
npm run build
node scripts/run-tests-warm.mjs
```

## Where Contributions Are Most Welcome

We actively welcome RFCs and PRs in the following high-impact areas (check open [`help wanted`](https://github.com/FREGOLA-REX/RAQS/labels/help%20wanted) and [`good first issue`](https://github.com/FREGOLA-REX/RAQS/labels/good%20first%20issue) issues before starting large work):

- **Pluggable Paper-Trading & Broker Connector Adapters**: Opt-in `ExecutionAdapter` implementations for simulated live paper trading and external broker/exchange gateways (IBKR, Alpaca, Futu, QMT/CTP, etc.) keeping the core research engine strictly decoupled and fail-closed.
- **Public & Fundamental Data Connectors**: Additional PIT-safe market, macro, and international data providers with bitemporal `effective_at` / `available_at` stamps.
- **Starter Research Templates & Evaluators**: Reproducible example strategy templates, factor diagnostics, and portfolio risk allocators.
- **Full-Market Streaming Performance**: Out-of-core memory optimizations for 5,000+ stock multi-decade backtests.
- **Documentation & UI Localization**: Guides, runnable examples, and additional UI locales.

## Pull Request Guidelines

- Keep PRs focused on one clear problem or capability.
- Include deterministic regression tests for every bug fix or new invariant.
- Update the matching English (`docs/*.md`) and Simplified Chinese (`docs/zh-CN/*.md`) documentation when changing public behavior or contracts.
- Never commit `.raqs-studio/`, credentials, local machine paths, or sourcemaps (`studio/web/dist/` is gitignored).

## License

RAQS is dual-licensed under the [GNU Affero General Public License v3.0](LICENSE) (`AGPL-3.0-only`) and commercial licenses as described in [NOTICE](NOTICE). By submitting a contribution (such as a pull request, patch, or issue attachment), you represent that you have the right to submit it and grant `FREGOLA-REX` a perpetual, worldwide, non-exclusive, royalty-free, irrevocable copyright and patent license to use, modify, reproduce, distribute, and sublicense your contribution under both `AGPL-3.0-only` and commercial license terms.
