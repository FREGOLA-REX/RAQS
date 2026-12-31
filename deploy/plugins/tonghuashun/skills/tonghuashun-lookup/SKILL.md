---
name: Tonghuashun lookups
description: Use when the user asks about a specific listed company, fund or index and current or reported facts about it (quotes, financial statements, index members, boards, limit-up lists, dragon-tiger lists) via the Tonghuashun MCP connectors. For reproducible historical backtests and factor measurements, use fixed PIT snapshots created through the Data page's ths-market direct REST connector.
---

# Looking things up in Tonghuashun's Financial Data API

The Tonghuashun MCP connectors answer interactive questions about named securities while you research. Ad-hoc MCP
responses remain references to cite — reproducible studies, factor tests, and backtests always read fixed PIT snapshots
created through the Data page's `ths-market` direct REST connector (which enforces rate limits, post-close rollover,
restatement layering, unit alignment, and fail-closed non-PIT endpoint gates).

## Steps

1. **Pin the security first.** Call the meta connector's ticker search with the name, ticker or code the user gave and
   take the one exact `thscode` (for example `600519.SH`, `000905.SH`, `881121.TI`, or `510300.SH`). If the search
   returns several, say which you chose and why, or ask. Never guess an exchange suffix.
2. **Ask for only what the question needs.** One security and the periods asked about; a list with a limit. Statements
   come by the last N report periods (`limit`) **or** by a date range (`start`/`end`), never both (combining them returns
   code `1004`).
3. **Say where each fact is from and as of when.** Name Tonghuashun, the report period (`period_end_ms`) and disclosure
   date (`report_date_ms`) or the trading date, and for quotes the time they were taken. Note that THS historical 3
   statements carry restated comparative figures (`report_date_ms` often 12–15 months after `period_end_ms`), so in PIT
   snapshots they are layered strictly as `report_type="restatement"` alongside BaoStock's original `pubDate` records.
4. **Keep reported figures and units exact.** Statement amounts are in exact CNY yuan (`basic_eps` in CNY/share);
   Dragon-Tiger List ratios (`change`, `net_rate`, `org_net_rate`) are **decimal fractions** (e.g. `0.099863` = +9.99%),
   whereas limit-up/down/break pools (`price_change_ratio_pct`) and fund `hold_ratio` are **percents** (e.g. `10.0` =
   +10.0%). Do not mix scales without converting. A-share income and cash-flow statements are YTD cumulative from the
   start of the year; name each period as reported (Q1, H1, Q1–Q3, FY).
5. **Large results:** summarise (counts, the first rows, the range covered) and offer to save the full list as an
   Artifact rather than pasting it.

## Errors & Horizon Limits

- `2001` or `2003` (or HTTP `401`/`403`): the key is missing, invalid, or lacks permission. Fail fast without retrying
  and tell the user to check the key in Agents › Plugins.
- HTTP `429` or code `4001`: the service is throttling. Wait with jittered backoff (`<= 2 rps`); do not retry at once
  or in parallel.
- `1002` or `1003`: Dragon-Tiger List and Limit-Up/Down/Break pools strictly enforce a **trailing 1-year rolling
  window**. Dates older than ~1 year return `1002`/`1003`; clamp to the valid window rather than retrying.
- `1004`: parameter conflict (e.g. passing `limit` together with `start`/`end` on statements).
- `/mcp/news`: currently unmounted on the Tonghuashun server (HTTP `405`) and disabled for PIT ingestion.
- Business errors return HTTP `200` with a non-zero `code`; always check `code` and `message`, not only HTTP status.

## PIT & Research Boundaries

- Nothing here is investment advice; say so when the user asks what to buy or sell.
- Ad-hoc MCP tool output never enters a backtest directly. To test signals or build factors on Tonghuashun data, create
  a reproducible snapshot via the Data page's `ths-market` direct REST connector.
- **Four endpoints are strictly Fail-Closed (`pit_eligible=False`) for historical backtests** (descriptive lookup only):
  1. `/api/a-share/valuations/snapshot` (`current_only`, no historical date parameter)
  2. `/api/a-share/financials/indicators` (`unverified`, omits explicit disclosure timestamp)
  3. `/api/a-share-index/constituents/ths-stock-list` (`current_only`, no historical `in_date`/`out_date`)
  4. `/api/fund/portfolio/stock-history` (`unverified`, omits `publish_date_ms` and strips exchange suffixes)
