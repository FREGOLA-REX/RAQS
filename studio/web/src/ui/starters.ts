import { home } from "../i18n/home.ts";
// The research starting points offered where a question begins: Home's examples and a new conversation (§152). Each is a
// question in a user's words that fills the composer for the user to change or send; nothing is sent by choosing one.

export const STARTERS = [
  { kind: "strategy", icon: "chart", ...home.starters.strategy },
  { kind: "factor", icon: "factor", ...home.starters.factor },
  { kind: "reading", icon: "book", ...home.starters.reading },
] as const;
