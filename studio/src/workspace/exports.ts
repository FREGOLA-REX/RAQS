// A backtest's records as a file the platform writes (platform design §62): the engine produces the rows, this writes
// them in the conversation's working folder, and the agent delivers the file with output_submit. The rows never pass
// through a model's context, so what the user receives is the measurement itself, not a copy of it.

import { join } from "node:path";
import { createWriteTool } from "@earendil-works/pi-durable/tools";
import { Type } from "@earendil-works/pi-ai";
import { defineExtension, defineTool, type Extension } from "@earendil-works/pi-durable";
import { conversationKey } from "../agent/documents.ts";
import { userConversation } from "../agent/work.ts";
import type { JsonObject } from "../engine/client.ts";
import { RequestError } from "../shared/errors.ts";
import { versioned, workTarget, type WorkspaceFiles } from "./files.ts";

/** The result page's record tables (`result.view` records). */
const RECORDS = ["account", "equity", "fills", "execution_orders", "holdings", "trades", "drawdowns", "periods", "exposures"] as const;

export type ExportRecords = (result: string, query: JsonObject, origin: JsonObject) => Promise<{ artifact_id: string; rows: number; columns: string[]; csv: string }>;

/** In a conversation the file is delivered with output_submit; a Work writes it in its own folder and returns it with
 * work_return (§203.1), so delegated work exports the measurement instead of copying it. */
export function recordsExportExtension(files: WorkspaceFiles, exportRecords: ExportRecords, mode: "conversation" | "work" = "conversation"): Extension {
  const deliver = mode === "work" ? "read it back and return it with work_return" : "submit the file with output_submit to deliver it";
  return defineExtension({
    name: mode === "work" ? "work-records-export" : "records-export",
    tools: [
      defineTool({
        name: "records_export",
        description:
          "Write a backtest's records to a CSV file in your working folder, every row exactly as the platform recorded it: " +
          "account (the daily account as the run recorded it: account value, cash, costs, turnover and return), equity (the " +
          "daily curves derived from it: net and gross wealth, benchmark, relative wealth, drawdown), fills, execution_orders " +
          "(orders as routed, with what filled), holdings, trades, " +
          "drawdowns, periods or exposures, narrowed by instrument, status or dates if asked. Never copy records into a file " +
          `yourself. Read an existing export file before replacing it. The file is yours ${mode === "work" ? "in your own working folder" : "in this conversation"}: ${deliver}.`,
        parameters: Type.Object({
          result: Type.String({ minLength: 1, maxLength: 80, description: "The backtest: its run id (run-…) or result artifact id (art-…)" }),
          records: Type.Union(RECORDS.map((name) => Type.Literal(name))),
          path: Type.Optional(Type.String({ minLength: 5, maxLength: 200, pattern: "\\.csv$", description: "Where to write it, relative to your working folder; by default exports/<records>-<result>.csv" })),
          instrument: Type.Optional(Type.String({ minLength: 1, maxLength: 40 })),
          status: Type.Optional(Type.String({ minLength: 1, maxLength: 20, description: "trades: open or closed; execution_orders: filled, partial or unfilled; drawdowns: recovered or unrecovered" })),
          date_from: Type.Optional(Type.String({ minLength: 10, maxLength: 25 })),
          date_to: Type.Optional(Type.String({ minLength: 10, maxLength: 25 })),
        }),
        execute: async (args, api, context) => {
          const { result, records, path, ...filters } = args;
          const origin = { conversation: conversationKey(api.conversationId), user: conversationKey(await userConversation(api, api.conversationId, context)) };
          const exported = await exportRecords(result, { section: records, ...filters }, origin);
          if (!exported.rows) throw new RequestError(`${result} has no ${records} records${Object.keys(filters).length ? " under those filters" : ""}`);
          const target = path ?? `exports/${records}-${result}.csv`;
          const work = mode === "work" ? workTarget(files, api, target) : undefined;
          return versioned(files, "records_export", work?.absolute ?? target, api, context, async (at, checked) => {
            await createWriteTool().execute({ path: join(files.root, at), content: exported.csv }, checked, context);
            return {
              output: [{ type: "text", text: JSON.stringify({ rows: exported.rows, columns: exported.columns, result: exported.artifact_id, next: deliver }) }],
              details: { exported: { result: exported.artifact_id, records, rows: exported.rows } },
            };
          }, work?.root);
        },
      }),
    ],
  });
}
