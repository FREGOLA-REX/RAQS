// Numbers as the product prints them (review §16.13.2 "same number, same precision"; platform design §159): one
// formatter for each kind, a true minus sign, and the same digits wherever the same quantity appears. A sign is shown
// only for a change or a difference, and zero carries none.

import { locale, localeTag } from "../i18n/locale.ts";

const finite = (value: number | null | undefined): value is number => value !== null && value !== undefined && Number.isFinite(value);
/** A true minus sign, not a hyphen. */
const minus = (text: string) => text.replace(/^-/, "−");
const sign = (value: number) => (value > 0 ? "+" : value < 0 ? "−" : "");
/** Snap values that would round to −0.00… to unsigned 0 so "−0.000" / "−0.00%" never renders (UX-POLISH-03). */
const zeroSnap = (value: number, digits: number): number => {
  const halfUlp = 0.5 * 10 ** -digits;
  return Math.abs(value) < halfUlp ? 0 : value;
};

/** A share or a return as a percentage: 0.0518 → "5.18%". */
export const percent = (value: number | null | undefined, digits = 2) =>
  finite(value) ? minus(`${zeroSnap(value * 100, digits).toFixed(digits)}%`) : "—";

/** A probability (DSR, PBO, etc.) formatted without collapsing small non-zero values to "0%" (RAQS-U18-DSR):
 * 0.0036676 → "0.37%", 0.00004 → "<0.01%", 0.9963 → "99.63%", 0.42 → "42%", 0 → "0%". */
export const probability = (value: number | null | undefined): string => {
  if (!finite(value)) return "—";
  if (value === 0) return "0%";
  const size = Math.abs(value);
  if (size < 0.0001) return value > 0 ? "<0.01%" : ">−0.01%";
  if (size < 0.05 || (size > 0.99 && size < 1)) return percent(value, 2);
  return percent(value, 0);
};

/** A plain number with grouping: 1234.5 → "1,234.500". */
export const number = (value: number | null | undefined, digits = 3) =>
  finite(value)
    ? minus(zeroSnap(value, digits).toLocaleString(localeTag, { minimumFractionDigits: digits, maximumFractionDigits: digits }))
    : "—";

/** A return or a change as a signed percentage: 0.0518 → "+5.18%", 0 → "0.00%". */
export const signed = (value: number | null | undefined, digits = 2) => {
  if (!finite(value)) return "—";
  const pct = zeroSnap(value * 100, digits);
  return `${sign(pct)}${Math.abs(pct).toFixed(digits)}%`;
};

/** A difference between two returns, in percentage points: 0.019 → "+1.90 pp". */
export const points = (value: number | null | undefined, digits = 2) => {
  if (!finite(value)) return "—";
  const pct = zeroSnap(value * 100, digits);
  return `${sign(pct)}${Math.abs(pct).toFixed(digits)} pp`;
};

/** A difference in a plain measure such as a Sharpe ratio: 0.19 → "+0.19". */
export const signedNumber = (value: number | null | undefined, digits = 2) => {
  if (!finite(value)) return "—";
  const snapped = zeroSnap(value, digits);
  return `${sign(snapped)}${Math.abs(snapped).toFixed(digits)}`;
};

/** A gain or loss in money, grouped: 3336.57 → "+3,336.57", -20580.3 → "−20,580.30". */
export const signedAmount = (value: number | null | undefined, digits = 2) => {
  if (!finite(value)) return "—";
  const snapped = zeroSnap(value, digits);
  return `${sign(snapped)}${Math.abs(snapped).toLocaleString(localeTag, { minimumFractionDigits: digits, maximumFractionDigits: digits })}`;
};

/** A gain or loss in money where room is short, such as a label on a chart: 94652.1 → "+94.7k", -8194.6 → "−8.2k",
 * 195.3 → "+195". Chinese counts in 万 and 亿 (§239): 94652.1 → "+9.5万", 123456789 → "+1.23亿". */
export const signedCompact = (value: number | null | undefined) => {
  if (!finite(value)) return "—";
  const size = Math.abs(value);
  const text = locale === "zh"
    ? size >= 1e8 ? `${(size / 1e8).toFixed(2)}亿` : size >= 1e4 ? `${(size / 1e4).toFixed(1)}万` : size.toFixed(0)
    : size >= 1e6 ? `${(size / 1e6).toFixed(2)}M` : size >= 1e3 ? `${(size / 1e3).toFixed(1)}k` : size.toFixed(0);
  return `${sign(Math.round(value) === 0 && size < 1e3 ? 0 : value)}${text}`;
};
