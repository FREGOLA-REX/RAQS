// Pure locale & navigation helpers shared by Report, ReportSetup, Export, Factors, and Library (RAQS-U14, U15, U17, U18).

import type { PageTarget } from "../../../src/shared/pages.ts";
import { locale } from "../i18n/locale.ts";

/** Localize standard engine universe filter phrases (`raqs/studies.py`) into institutional Chinese when viewing ZH. */
export function localizeUniverseFilter(entry: string, lang: "en" | "zh" = locale): string {
  if (lang !== "zh") return entry;
  const trimmed = entry.trim();
  const exact: Record<string, string> = {
    "All instruments": "全部标的",
    "Index members at the time": "当时指数成分股",
    "Tradable that day": "当日可交易",
    "Excluding ST": "剔除 ST",
  };
  if (Object.hasOwn(exact, trimmed)) return exact[trimmed]!;
  let m = /^Selected instruments \((\d+)\):\s*(.+)$/.exec(trimmed);
  if (m) {
    const rest = m[2]!.replace(/;\s*(\d+)\s+more in the audit protocol$/i, "；另有 $1 只见审计协议");
    return `指定标的（${m[1]}）：${rest}`;
  }
  m = /^Excluded instruments \((\d+)\):\s*(.+)$/.exec(trimmed);
  if (m) {
    const rest = m[2]!.replace(/;\s*(\d+)\s+more in the audit protocol$/i, "；另有 $1 只见审计协议");
    return `排除标的（${m[1]}）：${rest}`;
  }
  m = /^Market cap at least\s+(.+)$/.exec(trimmed);
  if (m) return `市值不低于 ${m[1]}`;
  m = /^Industries:\s*(.+)$/.exec(trimmed);
  if (m) return `行业：${m[1]}`;
  return entry;
}

/** Localize standard engine construction prose (`raqs/strategies.py:construction`) for Report and Chinese exports (RAQS-U18). */
export function localizeConstruction(text: string, lang: "en" | "zh" = locale): string {
  if (!text) return "";
  if (lang !== "zh") return text.replace(/^[a-z]/, (c) => c.toUpperCase());
  const translateClause = (raw: string): string => {
    const s = raw.trim();
    if (!s) return "";
    if (/^among the stocks a custom method written in the study keeps each day$/i.test(s)) {
      return "在研究自定义选股方法每日保留的股票池内";
    }
    let m = /^the top (\d+) at equal weight$/i.exec(s);
    if (m) return `等权持有排名前 ${m[1]} 只股票`;
    if (/^the top names at equal weight$/i.test(s)) return "等权持有排名靠前的股票";
    m = /^the top (\d+) weighted for minimum variance$/i.exec(s);
    if (m) return `排名前 ${m[1]} 只股票按最小方差加权`;
    m = /^the top (\d+) weighted by expected return, risk and turnover$/i.exec(s);
    if (m) return `排名前 ${m[1]} 只股票按预期收益、风险与换手率加权`;
    m = /^the top (\d+) weighted for equal risk contribution$/i.exec(s);
    if (m) return `排名前 ${m[1]} 只股票按等风险贡献加权`;
    m = /^the top (\d+) weighted by hierarchical risk parity$/i.exec(s);
    if (m) return `排名前 ${m[1]} 只股票按分层风险平价加权`;
    m = /^the top (\d+) weighted by hierarchical equal risk contribution$/i.exec(s);
    if (m) return `排名前 ${m[1]} 只股票按分层等风险贡献加权`;
    m = /^the top (\d+) weighted by Black-Litterman posterior return and risk$/i.exec(s);
    if (m) return `排名前 ${m[1]} 只股票按 Black-Litterman 后验收益与风险加权`;
    m = /^the top (\d+) weighted by multi-period dynamic turnover and impact control$/i.exec(s);
    if (m) return `排名前 ${m[1]} 只股票按多期动态换手与冲击控制加权`;
    m = /^the top (\d+) weighted by ellipsoidal robust mean-variance$/i.exec(s);
    if (m) return `排名前 ${m[1]} 只股票按椭球稳健均值-方差加权`;
    m = /^a custom method written in the study allocates among the top (\d+)$/i.exec(s);
    if (m) return `由研究自定义组合方法在排名前 ${m[1]} 只股票中分配权重`;

    // Rebalance cadences
    if (/^rebalanced every trading day$/i.test(s)) return "每个交易日调仓";
    if (/^rebalanced every bar$/i.test(s)) return "每根 K 线调仓";
    m = /^rebalanced every (\d+) trading days(?:, the cycle starting (\d+) trading days? in)?$/i.exec(s);
    if (m) return `每 ${m[1]} 个交易日调仓${m[2] ? `（周期偏移 ${m[2]} 个交易日）` : ""}`;
    m = /^rebalanced every (\d+) bars(?:, the cycle starting (\d+) bars? in)?$/i.exec(s);
    if (m) return `每 ${m[1]} 根 K 线调仓${m[2] ? `（周期偏移 ${m[2]} 根 K 线）` : ""}`;
    m = /^rebalanced every (\d+) minutes$/i.exec(s);
    if (m) return `每 ${m[1]} 分钟调仓`;
    m = /^rebalanced on (\d+) listed dates$/i.exec(s);
    if (m) return `在指定的 ${m[1]} 个日期调仓`;
    m = /^rebalanced every (week|month|quarter|year) on its (first|1st|last|\d+(?:st|nd|rd|th)) trading day$/i.exec(s);
    if (m) {
      const unitMap: Record<string, string> = { week: "周", month: "月", quarter: "季度", year: "年" };
      const dayLabel = m[2]!.toLowerCase() === "last" ? "最后一个交易日" : m[2]!.toLowerCase() === "1st" || m[2]!.toLowerCase() === "first" ? "第 1 个交易日" : `第 ${m[2]!.replace(/\D+/g, "")} 个交易日`;
      return `每${unitMap[m[1]!.toLowerCase()] ?? m[1]}${dayLabel}调仓`;
    }

    // Cross-sectional preprocessing
    if (/across stocks each day$/i.test(s)) {
      const body = s.replace(/\s+across stocks each day$/i, "");
      const translatedSteps = body.split(/,\s*then\s+/i).map((step) => {
        const t = step.trim();
        let sm = /^winsorized at the (\d+%)\s+tails$/i.exec(t);
        if (sm) return `双尾 ${sm[1]} 缩尾`;
        if (/^z-scored$/i.test(t)) return "横截面 Z-Score 标准化";
        if (/^robust z-scored$/i.test(t)) return "稳健标准化";
        if (/^ranked$/i.test(t)) return "横截面排序";
        if (/^rank-normalized$/i.test(t)) return "高斯排序标准化";
        if (/^ranked within industry$/i.test(t)) return "行业内排序";
        sm = /^clipped at ([0-9.]+) median absolute deviations$/i.exec(t);
        if (sm) return `${sm[1]} 倍 MAD 截断`;
        sm = /^neutralized to (.+?)(?: at strength ([0-9.]+))?$/i.exec(t);
        if (sm) {
          const fields = sm[1]!
            .replace(/\blog market cap\b/gi, "对数市值")
            .replace(/\bmarket cap\b/gi, "市值")
            .replace(/\bindustry\b/gi, "行业");
          return `对${fields}中性化${sm[2] ? `（强度 ${sm[2]}）` : ""}`;
        }
        return t;
      });
      return `每日在股票池横截面上依次做${translatedSteps.join("、")}`;
    }

    // Multi-feature combination
    m = /^the average of the (\d+) features$/i.exec(s);
    if (m) return `${m[1]} 个特征等权合成`;
    m = /^predicted from the (\d+) features by (\S+) regression$/i.exec(s);
    if (m) return `由 ${m[1]} 个特征经 ${m[2]} 回归预测`;
    return s;
  };
  return text.split(";").map(translateClause).filter(Boolean).join("；");
}

/** Localize standard engine simulated-data limitation strings for Chinese UI & exports (RAQS-U18). */
export function localizeDataLimitation(text: string, lang: "en" | "zh" = locale): string {
  if (lang !== "zh") return text;
  const trimmed = text.trim();
  const exact: Record<string, string> = {
    "Synthetic price/attribute contracts, not empirical industry rotation or market evidence":
      "模拟生成的行情与属性契约数据，仅用于验证流程与机制，不代表真实行业轮动或市场实证。",
    "Simulated prices and attributes; tests mechanics, not the market":
      "模拟生成的行情与属性数据；仅用于检验流程与机制，不代表真实市场表现。",
  };
  return Object.hasOwn(exact, trimmed) ? exact[trimmed]! : text;
}

/** Localize study objective metric and direction for both ReportSetup and Export (RAQS-U18). */
export function localizeObjective(
  objective: { metric?: string; direction?: string } | undefined,
  words: {
    metric: Record<string, string>;
    higherBetter: string;
    lowerBetter: string;
    portfolioObjective: string;
    objective: (metric: string, direction: string) => string;
  },
): string {
  const metricKey = objective?.metric;
  if (!metricKey) return words.portfolioObjective;
  const metricLabel = words.metric[metricKey] ?? metricKey.replace(/_/g, " ");
  if (!objective?.direction) return metricLabel;
  const dirLabel = objective.direction === "minimize" ? words.lowerBetter : words.higherBetter;
  return words.objective(metricLabel, dirLabel);
}

/** Resolve where a saved-strategy button on a study report should link (RAQS-U14):
 * - Adopted strategies open `/strategies/<strategy_id>`.
 * - Updates to an already-adopted strategy open `/strategies/<strategy_id>#proposal:<proposal_id>`.
 * - Brand-new unadopted strategy proposals deep-link to `/strategies?from=<study_id>#proposal:<proposal_id>` so users
 *   land directly on the pending proposal card with a back-link to the report (never a 404 "No such strategy"). */
export function savedStrategyTarget(
  studyId: string,
  item: { proposal_id: string; strategy: string; state: string; is_update?: boolean },
): { target: PageTarget; fragment?: string } {
  if (item.state === "adopted") {
    return { target: { page: "strategy", params: { id: item.strategy } } };
  }
  if (item.is_update) {
    return { target: { page: "strategy", params: { id: item.strategy } }, fragment: `proposal:${item.proposal_id}` };
  }
  return {
    target: { page: "strategies", params: { from: studyId } },
    fragment: `proposal:${item.proposal_id}`,
  };
}

/** Localize standard engine Carino attribution method prose for Chinese exports (RAQS-U18). */
export function localizeAttributionMethod(text: string, lang: "en" | "zh" = locale): string {
  if (!text || lang !== "zh") return text;
  if (/Carino's method.*compounded net return/i.test(text)) {
    return "每日归因由横截面风格暴露回归得到，并按 Carino 方法跨期链接，使各分项之和等于复利净收益率。";
  }
  return text;
}

/** Format document reader subtitle cleanly, omitting "0 sections" when a document has pages without section headings (RAQS-U17). */
export function formatResourceSubtitle(
  counts: { sections: number; figures: number; pages: number },
  words: {
    sections: (n: number) => string;
    figureEntries: (n: number) => string;
    pages: (n: number) => string;
    extractedText: string;
  },
): string {
  return [
    counts.sections > 0 ? words.sections(counts.sections) : "",
    counts.figures > 0 ? words.figureEntries(counts.figures) : "",
    counts.pages > 0 ? words.pages(counts.pages) : "",
    words.extractedText,
  ]
    .filter(Boolean)
    .join(" · ");
}
