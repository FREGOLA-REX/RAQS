// Which conversations the recent lists show (sidebar Recent, Home's "Continue your work"; platform design §162).

/** A conversation opened and left before its first message: never titled and never updated since it was made. Recent
 * lists leave it out; it stays under All conversations, and the one open now is always shown. */
export const untouched = (conversation: { titled?: boolean; created: number; updated: number }) => !conversation.titled && conversation.updated === conversation.created;
