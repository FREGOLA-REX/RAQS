// Unified DecisionCard with three clear semantic presentations across Conversation, TaskCard, TaskPage and Work:
//   - clarify: neutral, lightweight Clarification choice card (Claude Code AskUserQuestion style)
//   - approve: structured Confirmation Sheet with explicit Approve / Change action bar (Allow / Plan approval style)
//   - unblock: high-visibility Amber Paused/Blocked callout with step context, honest skip notice, and direct input
import { useMemo, useRef, useState } from "react";
import { request } from "../api.ts";
import {
  classifyDecision,
  type DecisionVariant,
  splitApprovalActions,
  structureDecisionText,
} from "./decisionText.ts";
import { Markdown } from "./Markdown.tsx";
import { Icon } from "../ui/icons.tsx";
import { isImeComposing } from "../ui/ime.ts";
import { ErrorNote, Spinner } from "../ui/kit.tsx";
import "./question.css";
import { work } from "../i18n/work.ts";
import { common } from "../i18n/common.ts";
export {
  classifyDecision,
  type DecisionVariant,
  splitApprovalActions,
  structureDecisionText,
  type StructuredDecision,
} from "./decisionText.ts";

export type PendingQuestion = {
  id: number;
  text: string;
  options: string[];
  kind?: DecisionVariant;
  recommended?: string;
  why?: string;
  needsUser?: boolean;
  asked: number;
  answered: boolean;
  origin?: string;
  plan?: string;
  planStep?: string;
  issue?: string;
};

export type DecisionPrompt = {
  id?: number;
  text: string;
  options: readonly string[];
  kind?: DecisionVariant;
  recommended?: string;
  why?: string;
  needsUser?: boolean;
  plan?: string;
  planStep?: string;
  issue?: string;
};

const SKIP = "\u0000skip";

/** The recommended option first, the rest as asked. */
export const orderedOptions = (question: Pick<DecisionPrompt, "options" | "recommended">) =>
  question.recommended && question.options.includes(question.recommended)
    ? [question.recommended, ...question.options.filter((option) => option !== question.recommended)]
    : [...question.options];

/** Shared semantic decision card used in Conversation, TaskCard, TaskPage and Work. */
export function DecisionCard({
  question,
  busy = false,
  sendingOption,
  error,
  pausedNotice,
  stepContext,
  fromRunningUnit = false,
  submitLabel,
  compact = false,
  dataAttr,
  onSubmit,
  onSkip,
}: {
  question: DecisionPrompt;
  busy?: boolean;
  sendingOption?: string;
  error?: unknown;
  pausedNotice?: string;
  /** Optional step/context badge shown in the header (e.g. "Step 3 · Run backtest"). */
  stepContext?: string;
  /** True when the question comes from a running/paused background work unit rather than initial chat clarification. */
  fromRunningUnit?: boolean;
  submitLabel?: string;
  compact?: boolean;
  dataAttr?: Record<string, string | number | undefined>;
  onSubmit(answer: string): Promise<void> | void;
  onSkip(): Promise<void> | void;
}) {
  const options = useMemo(() => orderedOptions(question), [question]);
  const structured = useMemo(() => structureDecisionText(question.text), [question.text]);
  const variant = useMemo(
    () => classifyDecision(question, { fromRunningUnit }),
    [question, fromRunningUnit],
  );
  const approvalPair = useMemo(
    () => (variant === "approve" ? splitApprovalActions(options, question.recommended) : null),
    [variant, options, question.recommended],
  );

  const openByDefault = options.length === 0;
  const [own, setOwn] = useState<string | undefined>(openByDefault ? "" : undefined);
  const [expandedDetails, setExpandedDetails] = useState(false);
  const field = useRef<HTMLTextAreaElement>(null);

  const bullets = structured.bullets ?? [];
  const collapsedBulletCount = bullets.length > 4 && !expandedDetails ? 4 : bullets.length;
  const hiddenBullets = bullets.length - collapsedBulletCount;
  const isLongMarkdown = Boolean(structured.bodyMarkdown && structured.bodyMarkdown.length > 520);

  const eyebrow =
    variant === "approve"
      ? question.plan && !question.planStep
        ? { icon: "plan" as const, label: work.decision.planApproval }
        : { icon: "check" as const, label: work.decision.confirm }
      : variant === "unblock"
        ? { icon: "alert" as const, label: question.issue ? work.decision.blocked : work.decision.paused }
        : { icon: "ask" as const, label: work.decision.clarification };

  const headerPill = stepContext || pausedNotice;
  const effectiveSubmitLabel =
    submitLabel ?? (variant === "unblock" ? work.decision.unblock : variant === "approve" ? work.decision.adjust : work.decision.send);
  const customPlaceholder =
    variant === "approve"
      ? work.decision.approvePlaceholder
      : variant === "unblock"
        ? work.decision.unblockPlaceholder
        : work.decision.clarifyPlaceholder;
  const customTriggerLabel =
    variant === "approve"
      ? work.decision.approveTrigger
      : variant === "unblock"
        ? work.decision.unblockTrigger
        : work.decision.clarifyTrigger;
  const skipLabel = variant === "unblock" && question.needsUser ? work.decision.leaveUnresolved : work.decision.skip;

  const sendOwn = async () => {
    const value = (own ?? "").trim();
    if (!value || busy) return;
    await onSubmit(value);
    if (!openByDefault) setOwn(undefined);
    else setOwn("");
  };

  return (
    <section
      className={`decision-card decision-card--${variant}${compact ? " compact" : ""}`}
      data-decision-variant={variant}
      aria-label={eyebrow.label}
      onClick={(e) => e.stopPropagation()}
      {...dataAttr}
    >
      <header className="decision-card-head">
        <span className="decision-card-eyebrow">
          <Icon name={eyebrow.icon} size={14} />
          <span>{eyebrow.label}</span>
        </span>
        {headerPill ? <span className="decision-card-pill">{headerPill}</span> : null}
      </header>

      {structured.headline ? (
        <h3 className="decision-card-headline">{structured.headline}</h3>
      ) : null}

      {bullets.length > 0 ? (
        <div className="decision-card-details">
          <ul className="decision-card-bullets">
            {bullets.slice(0, collapsedBulletCount).map((item, idx) => (
              <li key={idx}>
                {item.label ? <strong className="decision-bullet-label">{item.label}: </strong> : null}
                <span>{item.text}</span>
              </li>
            ))}
          </ul>
          {hiddenBullets > 0 ? (
            <button
              type="button"
              className="decision-details-toggle"
              onClick={() => setExpandedDetails(true)}
            >
              {work.decision.moreDetails(hiddenBullets)}
            </button>
          ) : bullets.length > 4 && expandedDetails ? (
            <button
              type="button"
              className="decision-details-toggle"
              onClick={() => setExpandedDetails(false)}
            >
              {work.decision.fewerDetails}
            </button>
          ) : null}
        </div>
      ) : null}

      {structured.bodyMarkdown ? (
        <div className={`decision-card-details${isLongMarkdown && !expandedDetails ? " clamped" : ""}`}>
          <div className="decision-card-markdown">
            <Markdown text={structured.bodyMarkdown} />
          </div>
          {isLongMarkdown ? (
            <button
              type="button"
              className="decision-details-toggle"
              onClick={() => setExpandedDetails((v) => !v)}
            >
              {expandedDetails ? work.decision.less : work.decision.full}
            </button>
          ) : null}
        </div>
      ) : null}

      {variant === "unblock" && question.needsUser ? (
        <p className="decision-scope-note">
          {work.decision.onlyYou}
        </p>
      ) : null}

      {approvalPair ? (
        <div className="decision-approve-block">
          {question.why ? (
            <p className="decision-approve-why">{question.why}</p>
          ) : null}
          <div className="decision-approve-bar" role="group" aria-label={work.decision.approval}>
            <button
              type="button"
              className="decision-approve-primary"
              disabled={busy}
              onClick={() => void onSubmit(approvalPair.primary)}
            >
              {sendingOption === approvalPair.primary ? <Spinner /> : <Icon name="check" size={14} />}
              <span className="decision-option-label">{approvalPair.primary}</span>
              {question.recommended === approvalPair.primary ? (
                <span className="decision-approve-rec">{work.decision.recommended}</span>
              ) : null}
            </button>
            <button
              type="button"
              className="decision-approve-secondary"
              disabled={busy}
              onClick={() => void onSubmit(approvalPair.secondary)}
            >
              {sendingOption === approvalPair.secondary ? <Spinner /> : null}
              <span className="decision-option-label">{approvalPair.secondary}</span>
            </button>
          </div>
        </div>
      ) : options.length > 0 ? (
        <div className="decision-options" role="group" aria-label={work.decision.choose}>
          {options.map((option) => {
            const isRec = option === question.recommended;
            const isSendingThis = sendingOption === option;
            return (
              <button
                key={option}
                type="button"
                className={`decision-option${isRec ? " recommended" : ""}`}
                disabled={busy}
                onClick={() => void onSubmit(option)}
              >
                <span className="decision-option-main">
                  <span className="decision-option-row">
                    <span className="decision-option-label">{option}</span>
                    {isRec ? <span className="decision-rec-badge">{work.decision.recommended}</span> : null}
                  </span>
                  {isRec && question.why ? (
                    <span className="decision-option-why">{question.why}</span>
                  ) : null}
                </span>
                <span className="decision-option-trailing" aria-hidden="true">
                  {isSendingThis ? <Spinner /> : <Icon name="chevron" size={14} />}
                </span>
              </button>
            );
          })}
        </div>
      ) : null}

      {own !== undefined ? (
        <form
          className="decision-custom-form"
          onSubmit={(event) => {
            event.preventDefault();
            void sendOwn();
          }}
        >
          <textarea
            ref={field}
            className="input decision-custom-input"
            rows={2}
            value={own}
            disabled={busy}
            aria-label={work.decision.yourAnswer}
            placeholder={customPlaceholder}
            onChange={(event) => setOwn(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter" && !event.shiftKey && !isImeComposing(event)) {
                event.preventDefault();
                void sendOwn();
              }
            }}
          />
          <div className="decision-custom-actions">
            <div className="row" style={{ gap: 6 }}>
              <button className="button small" type="submit" disabled={!own.trim() || busy}>
                {busy && sendingOption !== SKIP ? work.decision.sending : effectiveSubmitLabel}
              </button>
              {openByDefault ? null : (
                <button type="button" className="button quiet small" disabled={busy} onClick={() => setOwn(undefined)}>
                  {common.actions.cancel}
                </button>
              )}
            </div>
            <button
              type="button"
              className="decision-skip-btn"
              disabled={busy}
              onClick={() => void onSkip()}
              title={
                question.needsUser
                  ? work.decision.leaveOpenHint
                  : work.decision.proceedHint
              }
            >
              {sendingOption === SKIP ? work.decision.skipping : skipLabel}
            </button>
          </div>
        </form>
      ) : (
        <footer className="decision-card-foot">
          <button
            type="button"
            className="decision-custom-trigger"
            disabled={busy}
            onClick={() => {
              setOwn("");
              requestAnimationFrame(() => field.current?.focus());
            }}
          >
            <Icon name="pencil" size={13} />
            <span>{customTriggerLabel}</span>
          </button>
          <button
            type="button"
            className="decision-skip-btn"
            disabled={busy}
            onClick={() => void onSkip()}
            title={
              question.needsUser
                ? work.decision.leaveOpenHint
                : work.decision.proceedHint
            }
          >
            {sendingOption === SKIP ? work.decision.skipping : skipLabel}
          </button>
        </footer>
      )}

      {error ? <ErrorNote error={error} /> : null}
    </section>
  );
}

/** Conversation-level pending question card (§191), backed by DecisionCard. */
export function QuestionCard({ conversation, question, onAnswered }: { conversation: string; question: PendingQuestion; onAnswered: () => void }) {
  const [state, setState] = useState<{ sending?: string; error?: unknown }>({});
  const answer = async (text: string, skip = false) => {
    const value = skip ? SKIP : text.trim();
    if (!value || state.sending) return;
    setState({ sending: value });
    try {
      await request(
        "POST",
        `/api/conversations/${conversation}/messages`,
        skip
          ? { skip: true, question_id: question.id, requestId: crypto.randomUUID() }
          : { text: value, question_id: question.id, requestId: crypto.randomUUID() },
      );
      onAnswered();
    } catch (error) {
      setState({ error });
      return;
    }
    setState({});
  };
  return (
    <DecisionCard
      question={question}
      busy={Boolean(state.sending)}
      sendingOption={state.sending}
      error={state.error}
      dataAttr={{ "data-question": question.id }}
      onSubmit={(text) => answer(text, false)}
      onSkip={() => answer("", true)}
    />
  );
}
