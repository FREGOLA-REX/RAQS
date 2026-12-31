# English long-text retrieval set

Labelled English documents for measuring embedding and reranking models on realistic section lengths. The older set in `tests/fixtures/retrieval/` has English sections of 155-334 characters; here every answer sits inside sections of 1,700-4,600 characters, and most answers sit after the point where a 128-token model stops reading.

## Files

- `papers_en.json`: 4 simulated working papers (`pe-mom`, `pe-rev`, `pe-lowvol`, `pe-cost`), each with 6 sections `{title, text, summary}`. The topics are momentum crashes, short-term reversal as liquidity provision, the low-volatility anomaly, and transaction costs and capacity. Every paper says in its title and first paragraph that it is simulated.
- `outputs_en.json`: 8 platform-style research outputs `{id, title, summary, body}` with markdown bodies headed Conclusion, Findings, Setup and Limitations. The `oe-` ids cover the SSE 50 20/60-day momentum comparison, five-day reversal, CSI 300 low volatility, the IC_IR replication, 8 vs 10 bps slippage, the point-in-time data audit, EWMA minimum variance and the PCA risk model.
- `queries_en.json`: 70 queries `{q, type, relevant, kind, depth}`. `relevant` holds `"<paper id>:<section index>"` for papers or `"<output id>"` for outputs.

## Label conventions

- `early`: the answer's first occurrence in every relevant unit ends by character 200. `deep`: it starts at or after character 800, so no earlier paraphrase gives it away. No query is labelled on an answer that sits only between characters 200 and 800. At roughly 4-5 characters per English token, character 800 is about 160-200 tokens, past a 128-token cutoff.
- `doc`: a document-level question. For papers, the relevant units are the Introduction and Conclusion sections.
- `negative` queries have `"relevant": []` and `depth` set to `"doc"`. Their `kind` says whether the question reads like a request for a source or for a past output. Several are deliberate near misses, for example a 120-day SSE 50 momentum result that was never run.
- Every table row a table query targets starts after character 800.

## Counts

| Type | early | deep | doc | Total |
|---|---|---|---|---|
| zh_to_en | 8 | 15 | 3 | 26 |
| en_to_en | 3 | 16 | 3 | 22 |
| number | 1 | 7 | 0 | 8 |
| table | 0 | 6 | 0 | 6 |
| negative | - | - | 8 | 8 |
| **All** | **12** | **44** | **14** | **70** |

Of the 62 positive queries, 37 target papers and 25 target outputs, and 12 have more than one relevant unit.

## Lengths (characters, computed with Python)

| Field | Count | Min | Median | Max |
|---|---|---|---|---|
| Paper section text | 24 | 1,724 | 2,144.5 | 2,818 |
| Output body | 8 | 3,442 | 3,667 | 4,551 |
| Section summary | 24 | 255 | 292 | 347 |
| Output summary | 8 | 186 | 272.5 | 288 |
| Query | 70 | 13 | 31 | 111 |

## Known soft spots

- Conclusions restate findings in general terms. A few labelled queries have such a qualitative partial answer in an unlabelled section. For example, the momentum Conclusion says scaling raises the Sharpe ratio "three- to fourfold", while the query asks for the exact figures in sections 0 and 3. The labels count only units that state the asked-for fact.
- The data audit (`oe-pit-audit`) reports earlier results and the size of each correction for the momentum, reversal and low-volatility studies. It does not restate their final numbers, so it is not labelled for questions about those results.
