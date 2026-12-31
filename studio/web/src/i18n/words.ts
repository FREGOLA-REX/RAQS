// The workbench's words in both languages (§239). Each area keeps one catalog: an English tree and a Chinese tree of
// the same shape. A text is a string, or a function of the values it names; a missing or differently shaped Chinese
// entry fails the type check. The catalog returns the tree of the page's language.

import { locale } from "./locale.ts";

export type Words = { readonly [key: string]: string | ((...values: never[]) => string) | Words };

/** The same tree in another language: every key, each text a string or a function of the same values. */
export type Same<T> = {
  readonly [K in keyof T]: T[K] extends string ? string : T[K] extends (...values: infer A) => string ? (...values: A) => string : Same<T[K]>;
};

/** Every catalog in both languages, as loaded so far: the i18n test checks each Chinese tree against its English one. */
export const catalogs: { en: Words; zh: Words }[] = [];

const englishOf = new WeakMap<object, object>();

export function words<T extends Words>(both: { en: T; zh: Same<NoInfer<T>> }): Same<T> {
  catalogs.push(both as { en: Words; zh: Words });
  // The English tree is its own shape: Same<T> only widens each text to string or to a function of the same values.
  const tree = locale === "zh" ? both.zh : (both.en as unknown as Same<T>);
  englishOf.set(tree, both.en);
  return tree;
}

/** A catalog's English tree, whatever the page's language: for the words the UI writes into the server's records (a
 * reason a version, a take-back or a rollback keeps), which stay English like every record agents read (§239). */
export function english<T extends object>(catalog: T): T {
  const tree = englishOf.get(catalog);
  if (!tree) throw new Error("english() takes a catalog as words() returned it");
  return tree as T;
}

/** English singular or plural by a count: plural(2, "conversation") → "2 conversations". Chinese needs no such form. */
export const plural = (value: number, noun: string, many = `${noun}s`) => `${value} ${value === 1 ? noun : many}`;
