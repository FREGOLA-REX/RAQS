// Pure TypeScript helper converting raw Qlib formula factor names into institutional human-readable titles (RAQS-U09).

import { locale } from "../i18n/locale.ts";

function translateKnownFormula(raw: string, currentLocale: "en" | "zh"): string | null {
  const compact = raw.replace(/\s+/g, "");
  const revMatch = /^-\(?\$close\/Ref\(\$close,(\d+)\)-1\)?$/i.exec(compact);
  if (revMatch) return currentLocale === "zh" ? `${revMatch[1]} 日收盘反转` : `${revMatch[1]}-day close reversal`;
  const momMatch = /^\(?\$close\/Ref\(\$close,(\d+)\)-1\)?$/i.exec(compact);
  if (momMatch) return currentLocale === "zh" ? `${momMatch[1]} 日收盘动量` : `${momMatch[1]}-day close momentum`;
  const lowVolMatch = /^-Std\(\$close\/Ref\(\$close,1\)-1,(\d+)\)$/i.exec(compact);
  if (lowVolMatch) return currentLocale === "zh" ? `${lowVolMatch[1]} 日低波动率` : `${lowVolMatch[1]}-day low volatility`;
  const volMatch = /^Std\(\$close\/Ref\(\$close,1\)-1,(\d+)\)$/i.exec(compact);
  if (volMatch) return currentLocale === "zh" ? `${volMatch[1]} 日收益率波动率` : `${volMatch[1]}-day return volatility`;
  const turnoverMatch = /^Mean\(\$volume,(\d+)\)$/i.exec(compact);
  if (turnoverMatch) return currentLocale === "zh" ? `${turnoverMatch[1]} 日均成交量` : `${turnoverMatch[1]}-day average volume`;
  return null;
}

export function humanFactorTitle(name: string, definition?: string, currentLocale: "en" | "zh" = locale): string {
  const trimmedName = (name || "").trim();
  const trimmedDef = (definition || "").trim();
  const raw = trimmedName || trimmedDef;
  const looksRaw = raw.includes("$") || /\bRef\(|\bStd\(|\bMean\(|\bRank\(/i.test(raw);
  if (looksRaw) {
    return translateKnownFormula(raw, currentLocale) ?? (currentLocale === "zh" ? "自定义表达式因子" : "Custom expression factor");
  }
  // When a factor is stored under a short machine code slug (e.g. `mom20`, `rev5`) alongside a standard Qlib formula
  // definition, surface the human-readable title rather than the raw slug (RAQS-U09b).
  if (trimmedDef && /^[a-z][a-z0-9_.-]{1,24}$/i.test(trimmedName)) {
    const fromDef = translateKnownFormula(trimmedDef, currentLocale);
    if (fromDef) return fromDef;
  }
  return raw;
}
