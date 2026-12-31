// Next steps under the latest reply (platform design §192): made by themselves after a settled reply, or when asked. A
// step goes into the message box for the user to change and send; nothing is sent from here. They belong to the reply
// they follow: the server keeps them only while that request is the conversation's latest, and the next message ends them.
import { useEffect, useId, useRef, useState } from "react";
import { ApiError, request } from "../api.ts";
import { Icon } from "../ui/icons.tsx";
import { ErrorNote, Spinner } from "../ui/kit.tsx";
import { common } from "../i18n/common.ts";
import { conversation as words } from "../i18n/conversation.ts";
import "./followups.css";

const copy = words.followups;

type Kept = { questions: string[]; through_entry: number | null; at: number; auto: boolean };
type Asked = { questions: string[]; snapshot: { through_entry: number | null } };

/** While the server says next steps may still arrive by themselves, look again: often at first, then less, and stop
 * after a few minutes (a turn-end reading on QA took 74 s, so a minute is not enough). */
const lookAfter = (elapsed: number) => (elapsed < 30_000 ? 2_500 : 6_000);
const LOOK_AT_MOST_MS = 240_000;

export function Followups({ conversation, at, onUse }: { conversation: string; at: number | null; onUse(text: string): void }) {
  const heading = useId();
  const [kept, setKept] = useState<Kept | null>(null);
  const [generating, setGenerating] = useState(false);
  const [asking, setAsking] = useState(false);
  const [asked, setAsked] = useState(false);
  const [error, setError] = useState<unknown>();
  const [used, setUsed] = useState<string[]>([]);
  const pending = useRef<AbortController | null>(null);
  // Read what is kept for this reply. Steps made by themselves land seconds after the reply settles: while the server
  // says they may still come, look again; once it says not, the request by hand is offered.
  useEffect(() => {
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const started = Date.now();
    const look = async () => {
      let again = false;
      try {
        const value = await request<{ followups: Kept | null; generating?: boolean }>("GET", `/api/conversations/${conversation}/followups`);
        if (stopped) return;
        setKept(value.followups);
        again = !value.followups && value.generating === true && Date.now() - started < LOOK_AT_MOST_MS;
        setGenerating(again);
      } catch {
        // A failed look shows nothing new; a request by hand can still bring them.
        if (!stopped) setGenerating(false);
      }
      if (!stopped && again) timer = setTimeout(() => void look(), lookAfter(Date.now() - started));
    };
    void look();
    return () => { stopped = true; if (timer) clearTimeout(timer); pending.current?.abort(); pending.current = null; };
  }, [conversation, at]);
  const ask = async () => {
    if (pending.current) return;
    const abort = new AbortController();
    pending.current = abort;
    setAsking(true);
    setError(undefined);
    try {
      const value = await request<Asked>("POST", `/api/conversations/${conversation}/followups`, { at }, abort.signal);
      if (pending.current !== abort) return;
      setKept({ questions: value.questions, through_entry: value.snapshot.through_entry, at: Date.now(), auto: false });
      setAsked(true);
      setUsed([]);
    } catch (failure) {
      if (pending.current === abort && !abort.signal.aborted) setError(failure);
    } finally {
      if (pending.current === abort) { pending.current = null; setAsking(false); }
    }
  };
  const cancel = () => { pending.current?.abort(); pending.current = null; setAsking(false); };
  const steps = kept?.questions ?? [];
  const failure = error instanceof ApiError && error.code.startsWith("budget_")
    ? <p className="followups-note" role="alert">{copy.allowance}</p>
    : error ? <ErrorNote error={error} /> : null;
  if (asking || (generating && !kept)) return (
    <div className="followups" aria-busy="true">
      <p className="followups-note" role="status"><Spinner /> {copy.finding}</p>
      {asking ? <button type="button" className="button quiet small" onClick={cancel}>{common.actions.cancel}</button> : null}
    </div>
  );
  if (!steps.length) return (
    <div className="followups">
      {asked && kept ? <p className="followups-note" role="status">{copy.noneClear}</p> : null}
      <button type="button" className="followups-ask" title={copy.suggestHint} onClick={() => void ask()}>
        <Icon name="spark" size={13} />{asked ? copy.suggestAgain : copy.suggest}
      </button>
      {failure}
    </div>
  );
  return (
    <section className="followups" aria-labelledby={heading}>
      <div className="followups-head">
        <h3 id={heading}>{copy.heading}</h3>
        <button type="button" className="icon-button small" aria-label={copy.suggestOther} title={copy.suggestOther} onClick={() => void ask()}><Icon name="restart" size={13} /></button>
      </div>
      <ul className="followups-list">
        {steps.map((step) => {
          const done = used.includes(step);
          return (
            <li key={step}>
              <button type="button" className="followup" disabled={done} title={done ? copy.inBox : copy.putInBox} onClick={() => { setUsed((previous) => [...previous, step]); onUse(step); }}>
                <Icon name={done ? "check" : "insert"} size={14} />
                <span>{step}</span>
                {done ? <span className="followup-done">{copy.inMessage}</span> : null}
              </button>
            </li>
          );
        })}
      </ul>
      {failure}
      <p className="sr-only" role="status">{copy.suggested(steps.length)}</p>
    </section>
  );
}
