// Pure helpers to classify and structure user prompts into Clarification, Approval Gate, and Runtime Unblock cards.

export type DecisionVariant = "clarify" | "approve" | "unblock";

export type StructuredDecision = {
  /** Single scannable headline sentence (shown prominently at top). */
  headline: string;
  /** Structured detail bullets (extracted from dense single-paragraph parameter dumps). */
  bullets?: { label?: string; text: string }[];
  /** Author-structured Markdown body when the prompt already uses lists, headings, or multiple paragraphs. */
  bodyMarkdown?: string;
};

const APPROVE_HEADLINE_RE =
  /\b(approve|confirm|go ahead|proceed|allow|authorize|permission|sign off)\b|批准|同意|放行|确认.*(开始|执行|方案|设置|参数|预算|回测)/i;
const APPROVE_OPT_RE =
  /^(approve|go ahead|confirm|proceed|allow|start|run|yes|accept|continue)\b|^(批准|同意|确认|继续|开始|放行)/i;
const CHANGE_OPT_RE =
  /^(change|edit|modify|revise|adjust|decline|reject|cancel|no|stop|keep|update|wait|don't|do not)\b|^(修改|调整|拒绝|取消|暂不|改|保留)/i;
const UNBLOCK_TEXT_RE =
  /\b(blocked|paused|missing|unavailable|cannot continue|unable to|upload|provide|supply|conflict|stopped|failed)\b|卡住|受阻|缺少|缺失|无法继续|请提供|上传|冲突/i;

/** Detect a clean binary Approve / Change pair so Approval Gates can render explicit primary & secondary action buttons. */
export function splitApprovalActions(
  options: readonly string[],
  recommended?: string,
): { primary: string; secondary: string } | null {
  if (options.length !== 2) return null;
  const [a, b] = options as [string, string];
  if (APPROVE_OPT_RE.test(a) && CHANGE_OPT_RE.test(b)) return { primary: a, secondary: b };
  if (APPROVE_OPT_RE.test(b) && CHANGE_OPT_RE.test(a)) return { primary: b, secondary: a };
  if (recommended && APPROVE_OPT_RE.test(recommended)) {
    const other = recommended === a ? b : a;
    if (CHANGE_OPT_RE.test(other)) return { primary: recommended, secondary: other };
  }
  return null;
}

/** Deterministically classify a question into Clarification, Pre-Execution Approval, or Runtime Unblock. */
export function classifyDecision(
  question: {
    text: string;
    options: readonly string[];
    kind?: DecisionVariant;
    recommended?: string;
    needsUser?: boolean;
    plan?: string;
    planStep?: string;
    issue?: string;
  },
  ctx?: { fromRunningUnit?: boolean },
): DecisionVariant {
  if (question.issue) return "unblock";
  if (question.kind === "clarify" || question.kind === "approve" || question.kind === "unblock") return question.kind;
  if (question.plan || question.planStep) return "approve";
  const headline = structureDecisionText(question.text).headline || question.text.slice(0, 220);
  if (splitApprovalActions(question.options, question.recommended)) return "approve";
  if (APPROVE_HEADLINE_RE.test(headline) && question.options.length > 0 && question.options.some((o) => APPROVE_OPT_RE.test(o))) {
    return "approve";
  }
  if (ctx?.fromRunningUnit && (question.needsUser || question.options.length === 0 || UNBLOCK_TEXT_RE.test(headline))) {
    return "unblock";
  }
  if (question.needsUser && (question.options.length === 0 || UNBLOCK_TEXT_RE.test(headline))) {
    return "unblock";
  }
  return "clarify";
}

function parseLabeledClause(sentence: string): { label?: string; text: string } {
  // Match leading concise label like "Desk costs: ..." or "Budget: ..." or "Rule: ..." (up to 28 chars, not a URL/time).
  const m = /^([A-Za-z\u4e00-\u9fff][A-Za-z0-9\u4e00-\u9fff\s/-]{1,28})[:：]\s+(.+)$/u.exec(sentence);
  if (m) return { label: m[1]!.trim(), text: m[2]!.trim() };
  return { text: sentence };
}

/** Parse a decision question into a crisp headline + scannable details without altering any factual content. */
export function structureDecisionText(raw: string): StructuredDecision {
  const trimmed = raw.trim();
  if (!trimmed) return { headline: "" };

  // Already multi-paragraph or contains Markdown lists/headings: lift first line/paragraph as headline, preserve rest.
  if (/\n\s*(?:[-*+]|\d+[.)]|#)/.test(trimmed) || /\n\s*\n/.test(trimmed)) {
    const firstBreak = trimmed.search(/\n\s*\n|\n(?=\s*(?:[-*+]|\d+[.)]|#))/);
    if (firstBreak > 0) {
      const lead = trimmed.slice(0, firstBreak).replace(/^#+\s+/, "").trim();
      const rest = trimmed.slice(firstBreak).trim();
      if (lead.length <= 220 && rest) return { headline: lead, bodyMarkdown: rest };
    }
    return { headline: "", bodyMarkdown: trimmed };
  }

  // Short single paragraph: show directly as the headline.
  if (trimmed.length <= 180) return { headline: trimmed };

  // Dense single-paragraph dump: extract opening question sentence as headline, split trailing clauses into bullets.
  const qMark = trimmed.search(/[?？](?:\s+|$)/);
  let headline = "";
  let rest = trimmed;
  if (qMark > 0 && qMark < 220) {
    headline = trimmed.slice(0, qMark + 1).trim();
    rest = trimmed.slice(qMark + 1).trim();
  } else {
    const firstPeriod = trimmed.search(/[.。](?:\s+|$)/);
    if (firstPeriod > 0 && firstPeriod < 200) {
      headline = trimmed.slice(0, firstPeriod + 1).trim();
      rest = trimmed.slice(firstPeriod + 1).trim();
    }
  }
  if (!rest) return { headline: headline || trimmed };

  const sentences = rest
    .split(/(?<=[.。!?！？])\s+(?=[A-Z0-9\u4e00-\u9fff])/u)
    .map((s) => s.trim())
    .filter(Boolean);

  if (sentences.length <= 1) {
    const clauses = rest
      .split(/\s*[;；]\s*/)
      .map((s) => s.trim())
      .filter(Boolean);
    if (clauses.length >= 2) {
      return {
        headline: headline || clauses[0]!,
        bullets: (headline ? clauses : clauses.slice(1)).map(parseLabeledClause),
      };
    }
    return headline ? { headline, bodyMarkdown: rest } : { headline: "", bodyMarkdown: trimmed };
  }

  return {
    headline: headline || sentences[0]!,
    bullets: (headline ? sentences : sentences.slice(1)).map(parseLabeledClause),
  };
}
