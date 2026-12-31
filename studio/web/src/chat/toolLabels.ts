// What each step the assistant took is called in its conversation (platform design §143, §191): one plain phrase per
// tool, in the catalog (i18n/work.ts). A tool missing there reads as "Worked on it"; test/tool-labels.test.ts keeps every
// defined tool covered.

import { work } from "../i18n/work.ts";

const TOOL_LABELS: Readonly<Record<string, string>> = work.tools;

export const toolLabel = (name: string) => TOOL_LABELS[name] ?? work.toolFallback;

/** Steps the user never sees: memory is internal (product §7). */
export const HIDDEN_TOOLS = new Set(["memory_save", "memory_forget", "memory_source"]);
