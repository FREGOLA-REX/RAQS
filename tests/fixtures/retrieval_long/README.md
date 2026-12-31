# Chinese long-section retrieval set

A labelled test set for measuring embedding and reranking models on Chinese A-share broker reports with realistic section lengths. The older set in `tests/fixtures/retrieval/` has Chinese sections of 47-131 characters. Here sections run 806-2,337 characters, and most answers sit well past where a 128-token model stops reading.

**Everything here is simulated.** Every report title and first section says 模拟报告，数字为示意. The figures are illustrative, not research results. Real rule changes, such as the 2023-08-28 stamp duty cut, the 2021 Shenwan revision and the April 2024 delisting rules, appear only as context.

The `*_en.*` files in this folder are a separate English set; see `README_en.md`.

## Files

- `reports_zh.json`: 10 reports, `[{id, title, sections: [{title, text, summary}]}]`. Each report has 6-8 sections; `summary` is one or two English sentences that give the gist without most of the numbers. The ids are `bk-mom` (20/60-day momentum, CSI 500), `bk-rev` (5/20-day reversal and costs), `bk-lowvol` (low volatility, bull and bear markets), `bk-icw` (IC/IC_IR factor weighting), `bk-cost` (trading costs and the stamp duty cut), `bk-liq` (turnover and illiquidity), `bk-rot` (Shenwan industry rotation), `bk-value` (PB/PE/EP), `bk-quality` (ROE and accruals) and `bk-size` (micro-cap crowding and February 2024). The topics overlap on purpose: terms like 换手率, 回撤, 印花税, 动量, IC, 成分股, 调仓 and 年化 recur across reports.
- `queries_zh.json`: 110 queries, `[{q, type, relevant, depth}]`. `relevant` holds `"<report id>:<0-based section index>"`.

## How it was built and checked

The reports were written by hand as coherent sell-side quant reports, with tables written out as text lines (表 1：…). Each labelled query was drafted with an anchor: the exact answering text in each relevant section. A build script, not shipped, checked the following:

- Every anchor occurs in its section, and every `relevant` key exists.
- `depth` is computed from anchor positions. `early` means the answer ends by character 150. `deep` means the sentence or table line holding the answer starts at or after character 600. No query is labelled on an answer that sits only between 150 and 600, and all relevant sections of a query must agree on depth.
- `vague` queries are relevant to the report's first section, with depth `doc`. `negative` queries have `"relevant": []` and depth `doc`, as in the English set.
- An anchor that also appears in another section is either labelled or rewritten away. The full text was then re-read for unlabelled sections that also answer a query.

Across all sections, 64% of the numbers in the text sit after character 600. Short sections such as 风险提示 hold fewer late facts.

## Counts

| Type | early | deep | doc | Total |
|---|---|---|---|---|
| en_to_zh | 6 | 29 | - | 35 |
| zh_to_zh | 2 | 28 | - | 30 |
| number | 2 | 10 | - | 12 |
| table | 2 | 6 | - | 8 |
| vague | - | - | 8 | 8 |
| disambiguate | - | 7 | - | 7 |
| negative | - | - | 10 | 10 |
| **All** | **12** | **80** | **18** | **110** |

20 queries have more than one relevant section. In 8 of them the report's 摘要 states the same fact. In the other 12, a later section or appendix table repeats a figure or parameter, as `bk-cost:7` repeats the impact coefficients.

## Lengths (characters)

| Field | Count | Min | Median | Max |
|---|---|---|---|---|
| Section text | 73 | 806 | 1,647 | 2,337 |

These were computed with:

```
python3 -c "import json,statistics as s;R=json.load(open('reports_zh.json'));L=[len(x['text']) for r in R for x in r['sections']];print(len(L),min(L),s.median(L),max(L))"
```

## Known soft spots

- 摘要 and 风险提示 sections restate conclusions in general terms. They are labelled only when they state the asked-for fact; for example `bk-icw:0` says the cost-adjusted edge is 零点几个百分点. Some qualitative partial answers stay unlabelled. For instance, `bk-icw:6` says IC weighting draws down more than equal weights in style switches, but it does not mention February 2021.
- `disambiguate` queries and several negatives are deliberate near misses. Two examples are the ETF stamp-duty saving per rotation trade in `bk-cost:4` versus per year in `bk-rot:5`, and 可转债 or 港股通 mentioned only in passing in `bk-cost:4`.
