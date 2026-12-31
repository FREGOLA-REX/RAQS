// L0 Read-Only Analytical Query Extension (roadmap §3.6: in-process DuckDB + Study ScopeFilter).
// Exposes `analytical_query` for fast SQL aggregations, window functions, quantiles, and joins over
// authorized backtest/factor result tables and market datasets. Study scope (`studyId`) is taken
// exclusively from immutable BindingDoc — never from model arguments — and enforced inside Python.

import { Type } from "@earendil-works/pi-ai";
import { defineExtension, defineTool, type Extension } from "@earendil-works/pi-durable";
import type { EngineClient, JsonObject } from "../engine/client.ts";
import { errorFields, logger } from "../log.ts";
import { fitResult, RESULT_BUDGET } from "./budget.ts";
import { BindingDoc } from "./documents.ts";
import { factSite } from "./work.ts";

const log = logger("analytical");

export type AnalyticalPolicy = {
  enabled(root?: string): boolean;
};

/** Studio extension registering `analytical_query` (L0 read-only DuckDB over pre-filtered authorized RAQS views). */
export function analyticalExtension(engine: EngineClient, policy: AnalyticalPolicy): Extension {
  return defineExtension({
    name: "analytical",
    tools: [
      defineTool({
        name: "analytical_query",
        description:
          "Run a fast read-only SQL (SELECT / WITH) analytical query via in-process DuckDB over authorized RAQS tabular records: backtest/factor results (`artifact_id`: views `account`, `trades`, `fills`, `lot_matches`, `holdings`, `execution_orders`, `drawdowns`, `periods`, `factor_daily`) and/or market snapshots (`dataset_id` or `include_dataset: true`: views `bars`, `attributes`). Omit `sql` first to inspect exact table/column schemas. Inside a Study, all views are physically pre-filtered to `date <= search_end` and exclude `accept` holdout data.",
        parameters: Type.Object({
          artifact_id: Type.Optional(
            Type.String({
              minLength: 3,
              maxLength: 120,
              description: "Backtest or factor-analysis artifact id (art-…) or run id (run-…) to mount as SQL views",
            }),
          ),
          dataset_id: Type.Optional(
            Type.String({
              minLength: 3,
              maxLength: 120,
              description: "Versioned market dataset id (data-…) to mount as `bars` (and `attributes` if present); inside a Study this defaults to the study's frozen dataset",
            }),
          ),
          sql: Type.Optional(
            Type.String({
              minLength: 1,
              maxLength: 8000,
              description: "Single read-only SELECT or WITH SQL query over the mounted views; omit to inspect available view schemas",
            }),
          ),
          include_dataset: Type.Optional(
            Type.Boolean({
              description: "When querying `artifact_id`, also mount its frozen market dataset as `bars` (e.g. to join fills with daily volume/OHLC)",
            }),
          ),
          adjusted: Type.Optional(
            Type.Boolean({
              description: "Use back-adjusted prices on `bars` (default true, matching RAQS canonical pricing)",
            }),
          ),
          limit: Type.Optional(
            Type.Integer({
              minimum: 1,
              maximum: 500,
              description: "Maximum rows returned (default 100, max 500)",
            }),
          ),
        }),
        replay: "safe",
        execute: async (args, api, context) => {
          const site = await factSite(api, api.conversationId, context);
          if (!policy.enabled(site.root)) {
            return {
              output: [{ type: "text", text: "Analytical SQL query (analytical_query) is turned off in workspace settings; use result_view and data_sample instead." }],
              details: { disabled: true } as JsonObject,
            };
          }
          const binding = await api.snapshot(BindingDoc, api.conversationId, context);
          const studyId = binding?.kind === "study" ? binding.studyId : undefined;
          try {
            const result = await engine.analyticalQuery(
              {
                ...(args.sql !== undefined ? { sql: args.sql } : {}),
                ...(args.artifact_id !== undefined ? { artifactId: args.artifact_id } : {}),
                ...(args.dataset_id !== undefined ? { datasetId: args.dataset_id } : {}),
                ...(studyId !== undefined ? { studyId } : {}),
                ...(args.include_dataset !== undefined ? { includeDataset: args.include_dataset } : {}),
                ...(args.adjusted !== undefined ? { adjusted: args.adjusted } : {}),
                ...(args.limit !== undefined ? { limit: args.limit } : {}),
              },
              AbortSignal.timeout(25_000),
            );
            // RQ-SUPPLY-P0-2: Omit redundant full-DB `tables` schema on successful SQL queries (still returned in
            // schema-discovery mode when `sql` is omitted) and enforce RESULT_BUDGET compact JSON via fitResult().
            const { tables, ...withoutTables } = result as Record<string, unknown>;
            const modelPayload = args.sql !== undefined && args.sql.trim() ? withoutTables : { ...withoutTables, ...(tables !== undefined ? { tables } : {}) };
            const fitted = fitResult(modelPayload as unknown as JsonObject, RESULT_BUDGET);
            return {
              output: [{ type: "text", text: fitted.text }],
              details: {
                scope: result.scope,
                evidence_ref: result.evidence_ref,
                returned_rows: result.returned_rows ?? 0,
                truncated: Boolean(result.truncated) || fitted.trimmed,
                elapsed_ms: result.elapsed_ms,
                ...(result.artifact_id ? { artifact_id: result.artifact_id } : {}),
                ...(result.dataset_id ? { dataset_id: result.dataset_id } : {}),
              } as JsonObject,
            };
          } catch (error) {
            log.warn("analytical_query failed", errorFields(error));
            throw error;
          }
        },
      }),
    ],
  });
}
