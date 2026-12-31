## Summary
Describe what this PR changes and why.

## Area
- [ ] Python Quantitative Engine (`raqs/`)
- [ ] Studio Agent & Gateway (`studio/src/`)
- [ ] Studio Web UI (`studio/web/`)
- [ ] Documentation (`README*`, `docs/`)
- [ ] Tests / CI

## Verification
- [ ] `PYTHONDONTWRITEBYTECODE=1 uv run ruff check raqs tests`
- [ ] `PYTHONDONTWRITEBYTECODE=1 uv run pytest -q -n auto`
- [ ] `cd studio && npm run check && npm run build && node scripts/run-tests-warm.mjs`
- [ ] No local paths, credentials, or weakened PIT / sandbox / holdout assertions
