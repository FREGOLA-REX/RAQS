// Presentation of the native inbox; delivery and promotion stay with Conversations.
import { useEffect, useRef, useState } from "react";
import type { MessageQueue as Queue } from "../../../src/shared/queued-messages.ts";
import { get, request } from "../api.ts";
import { ErrorNote, useLoad } from "../ui/kit.tsx";
import "./message-queue.css";
import { work } from "../i18n/work.ts";

/** The caller keys this component by conversation, so late responses cannot settle another conversation's UI. */
export function MessageQueue({ conversation, revision }: { conversation: string; revision: string }) {
  const queue = useLoad(get<Queue>(`/api/conversations/${conversation}/queue`), [conversation, revision]);
  const [pending, setPending] = useState<number>();
  const [failed, setFailed] = useState<{ input: number; error: unknown }>();
  const inFlight = useRef<number | undefined>(undefined);
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  const steer = async (input: number) => {
    const owner = queue.value?.activeInput;
    if (!owner || inFlight.current !== undefined || queue.loading || queue.error) return;
    inFlight.current = input;
    setPending(input);
    setFailed(undefined);
    try {
      await request("POST", `/api/conversations/${conversation}/queue/${input}/steer`, { activeInput: owner });
    } catch (error) {
      if (alive.current) setFailed({ input, error });
    } finally {
      inFlight.current = undefined;
      if (alive.current) { setPending(undefined); queue.reload(); }
    }
  };
  const messages = queue.value?.messages ?? [];
  return <>
    {queue.error ? <div className="work-read-error" role="status"><span>{work.queue.unreadable}</span><button className="button secondary small" disabled={queue.loading} onClick={queue.reload}>{work.queue.retry}</button><ErrorNote error={queue.error} /></div> : null}
    {messages.length ? <section className="message-queue" aria-label={work.queue.title}>
      <div className="message-queue-heading" role="status">{messages.length === 1 ? work.queue.waitingOne : work.queue.waiting(messages.length)}</div>
      <ol>{messages.map((item, index) => <li key={item.id} data-submission={item.id}>
        <div className="message-queue-content">
          <p>{item.text}</p>
          <span role="status">{item.steering
            ? work.queue.steerRequested(queue.value?.activeInput ? work.queue.nextStep : work.queue.workResume)
            : queue.value?.activeInput ? work.queue.afterReply : work.queue.conversationResume}</span>
          {failed?.input === item.id ? <div className="message-queue-failure" role="status"><span>{work.queue.unconfirmed}</span><ErrorNote error={failed.error} /></div> : null}
        </div>
        <button className="button quiet small" disabled={item.steering || pending !== undefined || !queue.value?.activeInput || queue.loading || Boolean(queue.error)} aria-label={failed?.input === item.id ? work.queue.retrySteerLabel(index + 1) : work.queue.steerLabel(index + 1)} title={work.queue.steerHint} onClick={() => void steer(item.id)}>{pending === item.id ? work.queue.sending : failed?.input === item.id ? work.queue.retrySteer : work.queue.steer}</button>
      </li>)}</ol>
    </section> : null}
  </>;
}
