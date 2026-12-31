// Downloads under way (platform design §229): what a page shows of a fetch or a refresh while it runs, wherever it was
// started (this page, another page, an agent, a schedule). A whole refresh of an index downloads its history again
// and can take many minutes, so the stage and its count are what tell the user it is moving.
import { useEffect, useRef } from "react";
import { get } from "../api.ts";
import { Spinner, useLoad } from "../ui/kit.tsx";
import { indexName } from "../ui/names.ts";
import { data } from "../i18n/data.ts";

const copy = data.operations;

/** One download under way, as the engine lists it (raqs/market_data.py `operation`). */
export type DataOperation = { id: string; kind: "fetch" | "refresh"; stage: string; done: number; total: number; started: number; dataset?: string; index?: string | null; symbols?: string[]; symbol_count?: number; start?: string; end?: string };

const BUSY_MS = 2_000;
const IDLE_MS = 15_000;

/** The downloads under way, read every 2 s while there are any, or while the page has just started one (`starting`),
 * and every 15 s otherwise; `ended` is told of each one that leaves the list, so a page can read what it made. */
export function useDataOperations(ended?: (operation: DataOperation) => void, starting = false): DataOperation[] {
  const loaded = useLoad(get<{ operations: DataOperation[] }>("/api/data/operations"), []);
  const operations = loaded.value?.operations ?? [];
  const seen = useRef<DataOperation[]>([]);
  const told = useRef(ended);
  told.current = ended;
  useEffect(() => {
    if (!loaded.value) return;
    const gone = seen.current.filter((operation) => !operations.some((item) => item.id === operation.id));
    seen.current = operations;
    for (const operation of gone) told.current?.(operation);
  }, [loaded.value]);
  const busy = operations.length > 0 || starting;
  useEffect(() => {
    const timer = setInterval(() => { if (document.visibilityState === "visible") loaded.reload(); }, busy ? BUSY_MS : IDLE_MS);
    return () => clearInterval(timer);
  }, [busy]);
  return operations;
}

/** What the download is, in the reader's words; a refresh is named by the data it brings up to date. */
export function operationTitle(operation: DataOperation, name?: string): string {
  if (operation.kind === "refresh") return copy.bringing(name);
  const what = operation.index ? indexName(operation.index) : operation.symbol_count ? copy.namedStocks(operation.symbol_count) : undefined;
  const range = operation.start && operation.end ? copy.range(operation.start, operation.end) : "";
  return what ? copy.downloading(what, range) : copy.downloadingMarket(range);
}

/** How far it has got: the stage, with its count where the stage has one. */
export function operationStage(operation: DataOperation): string {
  if (operation.stage === "membership" && operation.total) return copy.membership(operation.done, operation.total);
  if (operation.stage === "prices" && operation.total) return copy.prices(operation.done, operation.total);
  return ({ starting: copy.stages.starting, calendar: copy.stages.calendar, cross_check: copy.stages.crossCheck } as Record<string, string>)[operation.stage] ?? operation.stage;
}

const age = (operation: DataOperation, now = Date.now()) => {
  const minutes = Math.floor((now / 1000 - operation.started) / 60);
  return minutes < 1 ? copy.underAMinute : copy.minutes(minutes);
};

/** One download under way in a line: what, how far, for how long, and that leaving the page does not stop it. */
export function DataOperationLine({ operation, name }: { operation: DataOperation; name?: string }) {
  return (
    <div className="row faint" role="status">
      <Spinner />
      <span>
        {copy.line(operationTitle(operation, name), operationStage(operation), age(operation))}
      </span>
    </div>
  );
}
