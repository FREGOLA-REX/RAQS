// Which results land with motion (platform design §144); presentation only, no DOM.
/** When this page first showed each conversation's results (§144). */
const firstShown = new Map<string, number>();
/** Whether a result arrived while the reader had its conversation open: made after the page first showed that
 * conversation's results. History, a reload and a reconnect redraw what was there and play nothing. */
export function arrivedLive(conversation: string, created: number, now = Date.now()): boolean {
  if (!firstShown.has(conversation)) firstShown.set(conversation, now);
  const at = created > 1e12 ? created : created * 1000;
  return at > firstShown.get(conversation)!;
}
