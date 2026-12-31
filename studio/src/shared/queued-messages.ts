export type QueuedMessage = { id: number; text: string; steering: boolean };
export type MessageQueue = { messages: QueuedMessage[]; activeInput: number | null };

/** The native inbox is the only queue. Internal writes and work receipts are not user messages. */
export function queuedMessages(inbox: readonly unknown[]): QueuedMessage[] {
  return inbox.flatMap(value => {
    if (!value || typeof value !== "object") return [];
    const item = value as { id?: unknown; mode?: unknown; entry?: { kind?: unknown; data?: { text?: unknown } } };
    return Number.isSafeInteger(item.id) && (item.mode === "followUp" || item.mode === "steer") && item.entry?.kind === "raqs.user" && typeof item.entry.data?.text === "string"
      ? [{ id: item.id as number, text: item.entry.data.text, steering: item.mode === "steer" }] : [];
  });
}
