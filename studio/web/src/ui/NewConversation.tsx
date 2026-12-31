// A host-created conversation: one in-flight user action, an exact receipt, and navigation only for its live intent.
import { useEffect, useMemo } from "react";
import { type ConversationSummary, request } from "../api.ts";
import { navigate } from "../router.ts";
import type { PageTarget } from "../../../src/shared/pages.ts";
import { ErrorNote, Spinner } from "./kit.tsx";
import { useViewState } from "./viewState.ts";
import { ui } from "../i18n/ui.ts";

export type ConversationStartPath = "/api/conversations" | "/api/forge";
type Opening = { pending?: string; error?: unknown; created?: ConversationSummary; messageUnconfirmed?: boolean };

export function useNewConversation(scope: string, onCreated: (conversation: ConversationSummary) => void) {
  const [view, setView] = useViewState<Opening>(`new-conversation:${scope}`, () => ({}));
  const lock = useMemo(() => ({ pending: false }), [scope]);
  const address = location.pathname + location.search;
  const intent = useMemo(() => ({ active: true }), [scope, address]);
  useEffect(() => { intent.active = true; return () => { intent.active = false; }; }, [intent]);
  /** `place` names where the new conversation opens: its own page unless the caller says otherwise (a project's canvas). */
  const start = async (path: ConversationStartPath, body: Record<string, unknown>, label = ui.newConversation.creating, firstMessage?: string, place?: (created: ConversationSummary) => PageTarget) => {
    if (view.pending || lock.pending) return;
    lock.pending = true;
    const origin = location.pathname + location.search;
    setView({ pending: label });
    try {
      const created = await request<ConversationSummary>("POST", path, body);
      setView({ created, pending: firstMessage === undefined ? label : ui.newConversation.sending });
      onCreated(created);
      if (firstMessage !== undefined) await request("POST", `/api/conversations/${created.id}/messages`, { text: firstMessage, requestId: crypto.randomUUID() });
      if (intent.active && location.pathname + location.search === origin) {
        setView({});
        navigate(place?.(created) ?? { page: "conversation", params: { id: created.id } });
      }
      return created;
    } catch (error) {
      // A callback failure does not erase a conversation the host already confirmed.
      setView((previous) => ({ ...previous, pending: undefined, error, messageUnconfirmed: firstMessage !== undefined && Boolean(previous.created) }));
    } finally {
      lock.pending = false;
      setView((previous) => ({ ...previous, pending: undefined }));
    }
  };
  const open = () => {
    if (!view.created || view.pending) return;
    const id = view.created.id;
    setView({});
    navigate({ page: "conversation", params: { id } });
  };
  return { ...view, busy: Boolean(view.pending), start, open };
}

export function ConversationOpeningFeedback({ opening }: { opening: ReturnType<typeof useNewConversation> }) {
  if (!opening.pending && !opening.error && !opening.created) return null;
  return <div className="conversation-opening-feedback stack">
    <ErrorNote error={opening.error} />
    {opening.pending ? <div className="row faint" role="status"><Spinner />{opening.pending}</div> : null}
    {opening.created ? <div className="faint" role="status">{ui.newConversation.created}{opening.messageUnconfirmed ? ui.newConversation.unconfirmed : ""} <button className="link-button" disabled={opening.busy} onClick={opening.open}>{opening.created.title ? ui.newConversation.openTitled(opening.created.title) : ui.newConversation.openConversation}</button></div> : null}
  </div>;
}
