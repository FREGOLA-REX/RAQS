import { ui } from "../i18n/ui.ts";
// The measures reports and strategies show, defined once in plain words for readers new to them (platform design §128).
// Tiles, table headings and reading guides all take their wording from here, and each definition says how this
// platform measures, not a textbook's general case.

export const TERMS = ui.terms;

export type TermName = keyof typeof TERMS;
