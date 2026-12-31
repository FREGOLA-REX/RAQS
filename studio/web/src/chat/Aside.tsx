// Transient side question; the normal composer remains the only writer of a main-request message.
import { useEffect, useId, useRef, useState } from "react";
import { request } from "../api.ts";
import { ErrorNote, Spinner } from "../ui/kit.tsx";
import { Markdown } from "./Markdown.tsx";
import { Icon } from "../ui/icons.tsx";
import { isImeComposing } from "../ui/ime.ts";
import { quickQuestionDraft, quickSnapshotTime, readQuickAnswer, type QuickAnswer } from "./quickQuestion.ts";
import "./quick-question.css";
import { work } from "../i18n/work.ts";
import { wave3 } from "../i18n/wave3.ts";

export function Aside({ conversation, group, onUse }: { conversation: string; group: string; onUse(text: string): void }) {
  const id = useId(), panel = useRef<HTMLDetailsElement>(null), summary = useRef<HTMLElement>(null), input = useRef<HTMLTextAreaElement>(null);
  const [question, setQuestion] = useState("");
  const [reply, setReply] = useState<QuickAnswer>();
  const [asked, setAsked] = useState("");
  const [error, setError] = useState<unknown>();
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<"stopped" | "added">();
  const [added, setAdded] = useState(false);
  const current = useRef<AbortController | null>(null);
  const kept = useRef<QuickAnswer | null>(null);
  useEffect(() => () => { const pending = current.current; current.current = null; pending?.abort(); }, []);
  const stop = () => {
    const pending = current.current;
    if (!pending) return;
    current.current = null;
    pending.abort();
    setBusy(false); setNotice("stopped");
  };
  const close = () => {
    stop();
    if (panel.current) panel.current.open = false;
    summary.current?.focus();
  };
  const ask = async () => {
    if (current.current || !question.trim()) return;
    const abort = new AbortController();
    current.current = abort;
    setBusy(true); setError(undefined); setReply(undefined); setAsked(question.trim()); setAdded(false); setNotice(undefined);
    try {
      const value = await request<unknown>("POST", `/api/conversations/${conversation}/aside`, { question }, abort.signal);
      if (current.current === abort && !abort.signal.aborted) setReply(readQuickAnswer(value));
    }
    catch (failure) { if (current.current === abort && !abort.signal.aborted) setError(failure); }
    finally { if (current.current === abort) { current.current = null; setBusy(false); } }
  };
  const addToDraft = () => {
    if (!reply || added || kept.current === reply) return;
    kept.current = reply;
    onUse(quickQuestionDraft(asked, reply));
    setAdded(true); setNotice("added");
    if (panel.current) panel.current.open = false;
    requestAnimationFrame(() => panel.current?.closest(".composer")?.querySelector<HTMLTextAreaElement>(".composer-box textarea")?.focus());
  };
  return <details ref={panel} name={group} className="quick-question" onToggle={event => {
    if (!event.currentTarget.open) stop();
    else if (document.activeElement === summary.current) input.current?.focus();
  }} onKeyDown={event => {
    if (event.key === "Escape" && panel.current?.open) { event.preventDefault(); event.stopPropagation(); close(); }
  }}>
    <summary ref={summary} onKeyDown={event => {
      if ((event.key === "Enter" || event.key === " ") && panel.current) {
        event.preventDefault();
        event.stopPropagation();
        panel.current.open = !panel.current.open;
        if (panel.current.open) input.current?.focus();
        else stop();
      }
    }}>
      <Icon name="chat" size={14} /><span>{work.aside.title}</span>
      {added ? <span className="quick-question-hint added" aria-live="polite"><Icon name="check" size={12} /> {work.aside.added}</span> : null}
      <Icon name="chevron" size={12} />
    </summary>
    <div className="quick-question-body">
      <div className="quick-question-intro">
        <p id={`${id}-scope`}>{work.aside.scope}</p>
        <button type="button" className="icon-button small quick-question-close" aria-label={busy ? work.aside.closeStop : work.aside.close} onClick={close}><Icon name="close" size={13} /></button>
      </div>
      <form aria-label={work.aside.title} aria-busy={busy} onSubmit={event => { event.preventDefault(); void ask(); }}>
        <label htmlFor={`${id}-question`}>{work.aside.question}</label>
        <textarea ref={input} id={`${id}-question`} className="input" rows={2} value={question} maxLength={4000} aria-describedby={`${id}-scope ${id}-keys`} onChange={event => setQuestion(event.target.value)} onKeyDown={event => {
          if (event.key === "Enter" && !event.shiftKey && !isImeComposing(event)) { event.preventDefault(); event.stopPropagation(); void ask(); }
        }} placeholder={work.aside.placeholder} />
        <div className="quick-question-controls">
          <div className="row" style={{ gap: 8 }}>
            <button className="button secondary small" type="submit" disabled={busy || !question.trim()}>{busy ? <Spinner /> : <Icon name="chat" size={13} />} {work.aside.ask}</button>
            {busy ? <button type="button" className="button quiet small" onClick={stop}>{work.aside.stop}</button> : null}
          </div>
          <span id={`${id}-keys`} className="quick-question-keys">{work.aside.keys}</span>
        </div>
      </form>
      {busy || notice === "stopped" ? <p className="quick-question-feedback" role="status">{busy ? work.aside.answering : work.aside.stopped}</p> : null}
      <ErrorNote error={error} />
      {reply ? <section className="quick-answer" aria-labelledby={`${id}-answer`}>
        <span className="sr-only" role="status">{work.aside.ready}</span>
        <h3 id={`${id}-answer`}>{work.aside.answer}</h3>
        {question.trim() !== asked ? <p className="quick-answer-question">{asked}</p> : null}
        <Markdown text={reply.answer} />
        <p className="quick-answer-snapshot"><Icon name="clock" size={12} /><span>{work.aside.snapshot}<time dateTime={new Date(reply.snapshot.observed_at).toISOString()}>{quickSnapshotTime(reply.snapshot.observed_at)}</time></span></p>
        {reply.snapshot.partial_cross_store ? (
          <div className="note warn" role="note" data-partial-cross-store="true" style={{ margin: "6px 0" }}>
            {wave3.aside.partialCrossStore}
          </div>
        ) : null}
        <p className="quick-answer-limits">{reply.snapshot.omitted_frames || reply.snapshot.omitted_chars ? work.aside.omitted : ""}{work.aside.limits}</p>
        <button type="button" className="button secondary small" disabled={added} onClick={addToDraft}><Icon name={added ? "check" : "plus"} size={13} /> {added ? work.aside.added : work.aside.addToDraft}</button>
        <p className="quick-answer-transient">{work.aside.temporary}</p>
      </section> : null}
    </div>
  </details>;
}
