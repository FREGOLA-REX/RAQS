// What the user just changed, said in one line, and how to take it back (platform design §194.5). Each change that can
// be reversed records its reverse; the latest is offered as Undo in the toast and by ⌘Z, newest first, for this tab
// only, as Finder keeps its own for a session. The toast itself is Base UI's (§235): one at a time, announced politely
// to screen readers, its timer paused while the pointer is on it.
import { Toast } from "@base-ui/react/toast";
import { ui } from "../i18n/ui.ts";

export type Change = { id: number; text: string; undo?: () => Promise<unknown> };

/** Changes kept to take back, at most. */
export const UNDO_LIMIT = 20;
/** How long a toast stays when nothing is done with it. */
export const SHOWN_MS = 8000;

/** The toasts on screen; `data.change` names the change a toast says, so its Undo can take that one back. */
export const toasts = Toast.createToastManager<{ change: number }>();

let stack: Change[] = [];
let shown: string | undefined;
let next = 1;

/** One toast at a time: a new change replaces the one on screen. */
function show(change: Change) {
  if (shown) toasts.close(shown);
  shown = toasts.add({ title: change.text, timeout: SHOWN_MS, data: { change: change.id } });
}

/** Say what changed; with `undo`, the change can be taken back from the toast or with ⌘Z. */
export function announce(text: string, undo?: () => Promise<unknown>) {
  const change: Change = undo ? { id: next++, text, undo } : { id: next++, text };
  if (undo) stack = [...stack.slice(-(UNDO_LIMIT - 1)), change];
  show(change);
}

/** Say that something failed, in the same place. */
export const failed = (what: string, failure: unknown) => announce(ui.changes.failed(what, failure instanceof Error ? failure.message : String(failure)));

/** Take back a change: by default the latest one that can be. */
export async function undo(change = stack.at(-1)) {
  if (!change?.undo) return;
  stack = stack.filter((item) => item !== change);
  show({ id: next++, text: ui.changes.undoing });
  try {
    await change.undo();
    announce(ui.changes.undone(change.text));
  } catch (failure) {
    failed(ui.changes.couldNotUndo, failure);
  }
}

export const canUndo = () => stack.length > 0;
/** The change a toast says, while it can still be taken back. */
export const undoable = (id: number | undefined) => stack.find((change) => change.id === id);
