// A live conversation: the timeline from the event stream as turns, and the composer. A turn starts with the user's
// message or a work report; inside it the agent's intermediate notes and tool steps fold into one line, while its
// answer, its results (output cards, platform design §46.5), the records it made (chips) and drafts to confirm stay in
// view. Beside it, the conversation's Files and the side reader.

import { type KeyboardEvent, type ReactElement, type ReactNode, useCallback, useEffect, useId, useLayoutEffect, useMemo, useReducer, useRef, useState } from "react";
import { pageLinksIn, type PageTarget } from "../../../src/shared/pages.ts";
import { CHANGED, follow, get, type ModelChoice, type Provider, request, type Unit, upload } from "../api.ts";
import { navigate, pageLink, taskLink, useNavigator } from "../router.ts";
import { Icon } from "../ui/icons.tsx";
import { ErrorNote, Spinner, useLoad } from "../ui/kit.tsx";
import { modelLabel } from "../ui/names.ts";
import { localizePlanStepTitle } from "../ui/builtinAgents.ts";
import { DatasetChip, FactorChip, RankingChip, ReportChip, SourceChip, StrategyChip } from "../ui/chips.tsx";
import type { ConversationOutput } from "../ui/outputs.tsx";
import { CopyText } from "../ui/CopyText.tsx";
import { ReadAloud } from "../ui/ReadAloud.tsx";
import { withSpoken } from "../ui/recording.ts";
import { VoiceInput } from "../ui/VoiceInput.tsx";
import { useConversationComposer, useConversationSettings } from "../ui/conversationSettings.ts";
import { CapabilityProposalCard, DraftCard, type DraftState, draftOf, draftRequestId, ImprovementCard, ImprovementDraftCard, PageLink, Process, type ProcessStep, RankingTable, resultValue, RoundBrief, UnitCard } from "./cards.tsx";
import { HIDDEN_TOOLS } from "./toolLabels.ts";
import { FilesPanel, SideReader, useConversationSide } from "./Files.tsx";
import { type PendingQuestion, QuestionCard } from "./Question.tsx";
import { ConversationStart } from "./ConversationStart.tsx";
import { turnTook } from "./turnTime.ts";
import { onPassage, passageDraft, takePassage } from "../ui/askAbout.ts";
import { streamGate } from "./streamGate.ts";
import { SkeletonConversation } from "../ui/Skeleton.tsx";
import { TurnSources } from "./TurnSources.tsx";
import { turnSources } from "./turnSources.ts";
import { Arrival, Deliverables, indexOutputs, OutputCard, OutputsContext, PresentedAgain, PresentedOutput } from "./OutputCard.tsx";
import { ForgeCard } from "../agents/ForgeCard.tsx";
import { Markdown } from "./Markdown.tsx";
import { REPLY } from "./Work.tsx";
import { matchingTaskQuestion, TaskAnchor, TaskCard, TaskStrip, useConversationUsage } from "./TaskCard.tsx";
import { TASK_REPLY_EVENT, type TaskRecord, type TaskReplyDetail } from "./taskModel.ts";
import { ConversationViews } from "./conversationViews.ts";
import { type Block, type ConversationViewState, createConversationViewState, emptyTimeline, group, initializePageActions, type Item, items, nextPageAction, reduce, reportPresentedInReply, supersededTurns, turnEntryIds, turnStoppedUnfinished, turnUnrecoveredWebFailures } from "./model.ts";
import { MODEL_RETRIES, modelTrouble } from "../../../src/shared/model-errors.ts";
import { useReadingPosition } from "./useReadingPosition.ts";
import { type RailTurn, TurnRail } from "./TurnRail.tsx";
import { invocationQuery, invocationText } from "../../../src/shared/invocation.ts";
import { InvocationPicker, type InvocationPickerHandle } from "./InvocationPicker.tsx";
import { type ReferenceChoice, ReferencePicker, type ReferencePickerHandle, referenceQuery } from "./ReferencePicker.tsx";
import { Followups } from "./Followups.tsx";
import { keepDraft } from "./drafts.ts";
import { Aside } from "./Aside.tsx";
import { useReplyClock } from "./useReplyClock.ts";
import { useViewState } from "../ui/viewState.ts";
import { researchReferences } from "../strategies/researchReading.ts";
import { conversationActor, type ConversationActor, liveActivityLabel } from "./workAppearance.ts";
import { actionKind } from "../../../src/shared/work-view.ts";
import { MessageQueue } from "./MessageQueue.tsx";
import { common } from "../i18n/common.ts";
import { conversation as words } from "../i18n/conversation.ts";

const copy = words.timeline;

type Props = {
  /** Absent until the first message, which creates the conversation through `create`. */
  id?: string;
  create?(firstMessage: string): Promise<string>;
  /** What the user is looking at, sent with each message. */
  view?: PageTarget;
  compact?: boolean;
  /** The conversation's own settings for what is sent next (its mode and model), shown in the composer's footer (§191). */
  controls?: ReactNode;
  /** The conversation asks for approval first (§191): the composer says what will happen before the user writes. */
  asksFirst?: boolean;
  planOnly?: boolean;
  /** Navigate when the agent opens a page during this session. */
  followAgent?: boolean;
  /** "forge" shows the agent build card. */
  agent?: string;
  /** The actual public conversation's speaker; its subject/title never supplies this identity. */
  actor?: ConversationActor;
  viewState?: ConversationViewState;
  onOpenPage?(target: PageTarget): void;
  active?: boolean;
  /** Open at this message (Locate in conversation). */
  at?: number;
  /** The project the conversation is in: its folders are offered as references (§134). */
  project?: string | undefined;
};

const REFERENCE_ICON: Partial<Record<PageTarget["page"], string>> = { study: "chart", artifact: "flask", resource: "book", note: "file", conversation: "chat", strategy: "layers", project: "folder" };

/** The user's words as written; a link to a page (an @ reference, §134) shows as the object it names and opens it. */
function UserText({ text }: { text: string }) {
  const links = pageLinksIn(text);
  if (!links.length) return <>{text}</>;
  const parts: ReactNode[] = [];
  let at = 0;
  for (const link of links) {
    parts.push(text.slice(at, link.index));
    parts.push(<a key={link.index} className="reference-chip" {...pageLink(link.target)}><Icon name={REFERENCE_ICON[link.target.page] ?? "link"} size={12} />{link.title}</a>);
    at = link.index + link.length;
  }
  parts.push(text.slice(at));
  return <>{parts}</>;
}

export { ConversationViews };

/** Bookkeeping that does not split an answer from the words written before it: a plan's steps, and a study draft that
 * was started at once, both shown on their own cards (§191). */
const PLAN_BOOKKEEPING = new Set(["plan_set", "plan_deliver", "study_draft"]);

export function Conversation({ id, create, view, compact, controls, asksFirst = false, planOnly = false, followAgent, agent, actor: givenActor, viewState, onOpenPage, active = true, at, project }: Props) {
  const actor = givenActor ?? (!id || agent === "forge" ? conversationActor({ agent }) : undefined);
  const [timeline, dispatch] = useReducer((state: typeof emptyTimeline, events: any[]) => events.reduce(reduce, state), emptyTimeline);
  const [readingEpoch, setReadingEpoch] = useState(0);
  // The conversation's Tasks & units, and the assistant's own open question in it (§191), read again as a turn starts and ends.
  const work = useLoad(id ? get<{ units: Unit[]; plans: TaskRecord[]; question?: PendingQuestion | null; modelError?: { code: "no_model"; provider: string; modelId: string; message: string } | null }>(`/api/conversations/${id}/work`) : async () => ({ units: [] as Unit[], plans: [] as TaskRecord[], question: null, modelError: null }), [id, readingEpoch, timeline.busy]);
  const units = work.value?.units ?? [];
  const plans = work.value?.plans ?? [];
  const usageRead = useConversationUsage(id, [plans.length, units.length, timeline.busy]);
  const [replyRef, setReplyRef] = useState<TaskReplyDetail>();
  const localView = useRef(createConversationViewState());
  const go = useNavigator();
  const presentation = viewState ?? localView.current;
  const [composer, setComposer] = useConversationComposer(presentation);
  // The shell's draft remains the only text store. The shared view subscription also reaches a remounted panel.
  const text = presentation.draft;
  const setText = (value: string) => { presentation.draft = value; if (id) keepDraft(id, value); setComposer((previous) => ({ ...previous })); };
  const { sending, uploading, error } = composer;
  const [settings] = useConversationSettings(id);
  const setError = (error: unknown) => setComposer((previous) => ({ ...previous, error }));
  const [literalSlash, setLiteralSlash] = useState<string>();
  useEffect(() => { setLiteralSlash(undefined); }, [text]);
  const paletteQuery = id && literalSlash !== text ? invocationQuery(text) : null;
  // An @ at the caret offers what can be referenced (§134); Escape keeps it as typed until the draft changes.
  const [caret, setCaret] = useState(0);
  const [literalAt, setLiteralAt] = useState<string>();
  useEffect(() => { setLiteralAt(undefined); }, [text]);
  const mention = paletteQuery === null && literalAt !== text ? referenceQuery(text, Math.min(caret, text.length)) : null;
  const references = useRef<ReferencePickerHandle>(null);
  const drafted = pageLinksIn(text);
  const helperGroup = useId();
  const helperTools = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const tools = helperTools.current, surface = tools?.closest<HTMLElement>(".chat"), composer = tools?.closest<HTMLElement>(".composer");
    if (!tools || !surface || !composer) return;
    const measure = () => {
      const body = tools.querySelector<HTMLElement>(":scope > details[open] > .quick-question-body");
      if (!body) return;
      const history = surface.querySelector<HTMLElement>(".chat-timeline"), box = surface.getBoundingClientRect();
      const available = Math.max(0, body.getBoundingClientRect().height + (history?.getBoundingClientRect().height ?? 0) + box.bottom - composer.getBoundingClientRect().bottom - Math.min(96, box.height * .2));
      const height = `${Math.floor(available)}px`;
      if (tools.style.getPropertyValue("--composer-help-space") !== height) tools.style.setProperty("--composer-help-space", height);
    };
    const observer = new ResizeObserver(measure);
    for (const node of [surface, composer, ...surface.children]) observer.observe(node);
    tools.addEventListener("toggle", measure, true); measure();
    return () => { observer.disconnect(); tools.removeEventListener("toggle", measure, true); };
  }, [id]);
  const palette = useRef<InvocationPickerHandle>(null);
  const messageInput = useRef<HTMLTextAreaElement>(null);
  // "Reply" on a Task card populates the composer's Task › step reference chip and focuses the message box (§231.6).
  useEffect(() => {
    const onTaskReply = (event: Event) => {
      const detail = (event as CustomEvent<TaskReplyDetail>).detail;
      if (!detail || detail.conversation !== id) return;
      setReplyRef(detail);
      requestAnimationFrame(() => messageInput.current?.focus());
    };
    const reply = () => {
      const card = document.querySelector<HTMLElement>(".conversation-question");
      if (card) {
        card.scrollIntoView({ behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth", block: "center" });
        card.querySelector<HTMLButtonElement>("button:not(:disabled)")?.focus({ preventScroll: true });
      } else messageInput.current?.focus();
    };
    window.addEventListener(TASK_REPLY_EVENT, onTaskReply);
    window.addEventListener(REPLY, reply);
    return () => {
      window.removeEventListener(TASK_REPLY_EVENT, onTaskReply);
      window.removeEventListener(REPLY, reply);
    };
  }, [id]);
  // The page's assistant takes a passage the user selected on the page into its draft, after any draft (§158).
  useEffect(() => {
    if (!compact) return;
    const take = () => {
      const passage = takePassage();
      if (!passage) return;
      setText(passageDraft(passage, presentation.draft ?? ""));
      requestAnimationFrame(() => {
        const input = messageInput.current;
        if (!input) return;
        input.focus();
        input.setSelectionRange(input.value.length, input.value.length);
      });
    };
    take();
    return onPassage(take);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [compact]);
  const [loaded, setLoaded] = useState<string>();
  const loading = Boolean(id && loaded !== id);
  const reading = useReadingPosition(presentation, !loading, active, timeline.streaming ?? timeline.entries.at(-1)?.id);
  const replyClock = useReplyClock(timeline, presentation, !loading, active);

  // A lost connection is said, not hidden: the stream reconnects by itself and the notice goes with the next events.
  const [offline, setOffline] = useState(false);
  useEffect(() => {
    if (!active) return;
    dispatch([{ type: "snapshot", entries: [] }]);
    setLoaded(undefined);
    setOffline(false);
    if (!id) return;
    return follow(
      `/api/conversations/${id}/events`,
      (events, read) => {
        if (read?.baseline) setReadingEpoch(value => value + 1);
        setOffline(false);
        if (events.some((event) => event.type === "snapshot")) setLoaded(id);
        initializePageActions(presentation, events);
        dispatch(events);
        // Agent writes settle through the same read projections as user actions, including an already open note.
        if (events.some((event) => event.type === "run_end")) window.dispatchEvent(new Event(CHANGED));
      },
      () => setOffline(true),
    );
  }, [id, presentation, active]);

  // Polling and reconnects deliver snapshots rather than run_end. A new committed entry (including a returned
  // unit's result after a timeout) invalidates the same current-page projections; streaming tokens do not.
  const latestEntry = timeline.entries.at(-1)?.id;
  useEffect(() => {
    if (active && latestEntry !== undefined) window.dispatchEvent(new Event(CHANGED));
  }, [id, active, latestEntry]);

  // The conversation's outputs (platform design §46): read again when a reply ends, a message arrives or work changes
  // state, never while the agent is still answering.
  const outputsKey = timeline.busy ? "busy" : `${latestEntry ?? ""}|${units.map((unit) => `${unit.name}:${unit.status}`).join(",")}`;
  const outputsRead = useLoad(id ? get<{ outputs: ConversationOutput[] }>(`/api/conversations/${id}/outputs`) : async () => ({ outputs: [] as ConversationOutput[] }), [id, outputsKey, readingEpoch]);
  const [side, setSide] = useConversationSide(id);
  const openFile = useCallback((path: string) => setSide({ reader: path }), [setSide]);
  const delivered = useMemo(() => indexOutputs(outputsRead.value?.outputs ?? [], units, openFile, reading.show, id), [outputsRead.value, units, openFile, reading.show, id]);

  const anyLive = units.some((unit) => unit.status === "running" || unit.status === "waiting_input");
  const [locateNotice, setLocateNotice] = useState(false);
  /** Scroll to the turn holding a message and mark it for a moment: Locate in conversation. */
  const locateEntry = useCallback((entry: number) => {
    const turns = [...(reading.content.current?.querySelectorAll<HTMLElement>("[data-entries]") ?? [])];
    const holds = (turn: HTMLElement) => (turn.dataset.entries ?? "").split(" ").filter(Boolean).map(Number);
    const target = turns.find((turn) => holds(turn).includes(entry));
    if (!target) { setLocateNotice(true); return; }
    setLocateNotice(false);
    reading.show(target);
    target.classList.add("located");
    setTimeout(() => target.classList.remove("located"), 2400);
  }, [reading.content, reading.show]);
  const shown = useMemo(() => items(timeline), [timeline.entries]);
  // Opened at a message, the conversation goes there once it has loaded, after its reading place is restored.
  const locatedAt = useRef<string>(undefined);
  useEffect(() => {
    if (loading || at === undefined || !id || locatedAt.current === `${id}:${at}`) return;
    locatedAt.current = `${id}:${at}`;
    const timer = setTimeout(() => locateEntry(at), 150);
    return () => clearTimeout(timer);
  }, [loading, at, id, locateEntry]);
  // What the user brought into the conversation: documents uploaded with their messages.
  const uploads = useMemo(() => shown.items.flatMap((item) => (item.kind === "user" && item.view?.page === "resource" && item.view.params.id ? [{ resource: item.view.params.id, entry: item.id }] : [])), [shown]);
  const sourceOf = new Map(timeline.entries.filter((entry) => entry.conversationId !== undefined && String(entry.conversationId) !== id).map((entry) => [entry.id, String(entry.conversationId)]));
  const inheritedCalls = new Map(timeline.entries.flatMap((entry) => sourceOf.has(entry.id) ? (entry.model ?? []).flatMap((message) => message.role === "assistant" ? message.content.flatMap((block) => block.type === "toolCall" ? [[block.id, sourceOf.get(entry.id)!] as const] : []) : []) : []));
  const drafts = useMemo(() => draftStates(shown), [shown]);
  const [researchStarts,setResearchStarts] = useViewState<Record<string,string>>(`conversation:${id}:research-starts`,()=>({}));
  const researchReading = useMemo(() => improvementReferences(shown,researchStarts,sourceOf), [shown,researchStarts,id,timeline.entries]);
  // Request ids of drafts, so a draft started from its card finds the unit it started.
  const [requestIds, setRequestIds] = useState<Map<string, string>>(new Map());
  useEffect(() => {
    let live = true;
    const pending = [...drafts.keys()].flatMap((callId) => {
      const draft = draftOf(shown.results.get(callId));
      return draft && !requestIds.has(callId) ? [draftRequestId(draft).then((digest) => [callId, digest] as const)] : [];
    });
    if (pending.length) void Promise.all(pending).then((pairs) => live && setRequestIds((known) => new Map([...known, ...pairs])));
    return () => {
      live = false;
    };
  }, [drafts, shown.results, requestIds]);
  const startsWork = shown.items.some((item) => !sourceOf.has(item.id) && item.kind === "assistant" && item.blocks.some((block) => block.type === "toolCall" && (block.name === "work_start" || block.name === "team_start")));
  useEffect(() => {
    if(!id||!active)return;
    const moving=timeline.busy||units.some(unit=>unit.status==="running")||startsWork&&units.length===0;
    const delay=moving?1500:anyLive?5000:undefined;
    let timer:ReturnType<typeof setInterval>|undefined;
    const schedule=()=>{clearInterval(timer);if(!document.hidden&&delay)timer=setInterval(()=>{if(!document.hidden)work.reload();},delay);};
    const visible=()=>{schedule();if(!document.hidden)work.reload();};
    document.addEventListener("visibilitychange",visible);schedule();
    return()=>{clearInterval(timer);document.removeEventListener("visibilitychange",visible);};
  },[id,active,anyLive,units.some(unit=>unit.status==="running"),startsWork&&units.length===0,timeline.busy]);

  // Follow the agent to pages it opens in this session; older links stay links.
  useEffect(() => {
    if (!active) return;
    const target = nextPageAction(presentation, shown);
    if (followAgent && target) {
      (onOpenPage ?? navigate)(target);
      window.dispatchEvent(new Event(CHANGED));
    }
  }, [shown, followAgent, presentation, onOpenPage, active]);

  // An uploaded document goes to the Library and the agent is told which one; the message itself stays plain words.
  const file = useRef<HTMLInputElement>(null);
  const attach = async (picked: File | undefined) => {
    if (!picked || uploading || sending || settings.pending) return;
    const submitted = text;
    setComposer((previous) => ({ ...previous, uploading: true, error: undefined }));
    try {
      const resource = await upload(picked);
      const target = id ?? (await create!(copy.readUpload(String(resource.title ?? picked.name))));
      await request("POST", `/api/conversations/${target}/messages`, {
        text: submitted.trim() || copy.uploaded(String(resource.title ?? picked.name)),
        requestId: crypto.randomUUID(),
        view: { page: "resource", params: { id: String(resource.id ?? "") } },
      });
      if (presentation.draft === submitted) setText("");
    } catch (failure) {
      setError(failure);
    } finally {
      setComposer((previous) => ({ ...previous, uploading: false }));
    }
  };
  const send = async (submitted = text) => {
    if (loading || sending || uploading || settings.pending || paletteQuery !== null) return;
    const message = submitted.trim();
    if (!message) return;
    reading.latest();
    setComposer((previous) => ({ ...previous, sending: true, error: undefined }));
    const activeReference = replyRef?.reference;
    try {
      const target = id ?? (await create!(message));
      await request("POST", `/api/conversations/${target}/messages`, {
        text: message,
        requestId: crypto.randomUUID(),
        ...(view && view.page !== "conversation" ? { view } : {}),
        ...(activeReference ? { reference: activeReference } : {}),
      });
      if (presentation.draft === submitted) setText("");
      if (activeReference) setReplyRef(undefined);
    } catch (failure) {
      setError(failure);
    } finally {
      setComposer((previous) => ({ ...previous, sending: false }));
    }
  };
  const forkingRef = useRef(false);
  // Spoken words join the draft and go out through the same send as typed ones (§240); a failed send keeps them there.
  const speak = (spoken: string) => {
    const message = withSpoken(presentation.draft ?? "", spoken);
    setText(message);
    void send(message);
  };
  const stop = () => request("POST", `/api/conversations/${id}/abort`).catch(setError);
  const fork = async (at: number) => {
    if (forkingRef.current) return;
    forkingRef.current = true;
    try {
      const branch = await request<{ id: string }>("POST", `/api/conversations/${id}/fork`, { at });
      go({ page: "conversation", params: { id: branch.id } });
    } catch (failure) { setError(failure); }
    finally { forkingRef.current = false; }
  };
  const [editing, setEditing] = useState<string>();
  const lastUser = shown.items.findLast((item) => item.kind === "user")?.id;
  const saveEdit = async () => {
    const message = editing?.trim();
    if (!message) return;
    setEditing(undefined);
    try {
      await request("POST", `/api/conversations/${id}/edit`, {
        text: message,
        requestId: crypto.randomUUID(),
        ...(view && view.page !== "conversation" ? { view } : {}),
      });
    } catch (failure) {
      setError(failure);
    }
  };
  const onKey = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
    if (paletteQuery !== null) {
      if (event.key === "Escape") { event.preventDefault(); setLiteralSlash(text); return; }
      if (event.key === "ArrowDown" || event.key === "ArrowUp") { event.preventDefault(); palette.current?.focus(event.key === "ArrowUp" ? "last" : "first"); return; }
      if (event.key === "Enter" && !event.shiftKey) { event.preventDefault(); palette.current?.choose(); return; }
    }
    if (mention) {
      if (event.key === "Escape") { event.preventDefault(); setLiteralAt(text); return; }
      if (event.key === "ArrowDown" || event.key === "ArrowUp") { event.preventDefault(); references.current?.focus(event.key === "ArrowUp" ? "last" : "first"); return; }
      // With nothing to choose, Enter sends the message as typed.
      if (event.key === "Enter" && !event.shiftKey && references.current?.choose()) { event.preventDefault(); return; }
    }
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      void send();
    }
  };
  /** Write the chosen reference over the @ word being typed, and put the caret after it. */
  const refer = (choice: ReferenceChoice) => {
    if (!mention) return;
    const before = text.slice(0, mention.start), added = `${choice.insert} `, after = text.slice(Math.min(caret, text.length)).replace(/^ /, "");
    setText(`${before}${added}${after}`);
    const position = before.length + added.length;
    setCaret(position);
    requestAnimationFrame(() => { const input = messageInput.current; if (input) { input.focus(); input.setSelectionRange(position, position); } });
  };

  // Cards appear only for a created conversation: without an id the timeline and units stay empty.
  const conversation = id ?? "";
  const unitByName = new Map(units.map((unit) => [unit.name, unit]));
  // A started draft lives on as its unit's card: started by the assistant, the card sits where it started the work;
  // started from the draft card, it takes the draft's place.
  const startedFromCard = new Map<string, Unit>();
  for (const [callId, digest] of requestIds) {
    const unit = units.find((candidate) => candidate.origin.endsWith(`/ui:${digest}`));
    if (unit) startedFromCard.set(callId, unit);
  }
  const draftOfUnit = new Map<string, Record<string, any>>();
  for (const [callId, state] of drafts) {
    const unit = state.kind === "started" ? state.unit : startedFromCard.get(callId)?.name;
    const draft = draftOf(shown.results.get(callId));
    if (unit && draft) draftOfUnit.set(unit, draft);
  }
  /** A tool call that is a deliverable or a decision renders as a card; every other call is a step. */
  // Every Task has ONE live TaskCard anchored at the latest turn that set/revised/started work on it;
  // earlier turns that touched the same Task leave a one-line TaskAnchor jumping down to the live card (§231.8).
  const planSteps = new Map(plans.map((plan) => [plan.id, new Set(plan.steps.filter((step) => step.status !== "dropped").map((step) => step.id))]));
  const planOf = (unit: Unit | undefined) => (unit?.plan && (planSteps.has(unit.plan)) ? unit.plan : undefined);
  const planned = (unit: Unit) => Boolean(planOf(unit));
  const setsPlan = (block: Block) => (block.type === "toolCall" && block.name === "plan_set" && !shown.results.get(block.id)?.isError ? String(shown.results.get(block.id)?.details?.plan ?? "p1") : undefined);
  const startsPlan = (block: Block) =>
    block.type === "toolCall" && !inheritedCalls.has(block.id) && (block.name === "work_start" || block.name === "team_start") ? planOf(unitByName.get(shown.results.get(block.id)?.details?.unit)) : undefined;

  const taskLiveBlocks = new Map<Block, TaskRecord>();
  const taskEarlierBlocks = new Map<Block, { task: TaskRecord; reason?: string }>();
  const seenLatestTask = new Set<string>();
  const allBlocksReverse = [...shown.items].reverse().flatMap((item) => (item.kind === "assistant" ? [...item.blocks].reverse() : []));
  for (const block of allBlocksReverse) {
    const pid = setsPlan(block) ?? startsPlan(block);
    const task = pid ? plans.find((item) => item.id === pid) : undefined;
    if (!task) continue;
    if (!seenLatestTask.has(task.id)) {
      seenLatestTask.add(task.id);
      taskLiveBlocks.set(block, task);
    } else if (setsPlan(block)) {
      const why = typeof (block.type === "toolCall" ? block.arguments.why : undefined) === "string" ? String((block as Extract<Block, { type: "toolCall" }>).arguments.why) : undefined;
      taskEarlierBlocks.set(block, { task, ...(why ? { reason: why } : {}) });
    }
  }
  const unanchoredTasks = plans.filter((task) => !seenLatestTask.has(task.id));
  const jumpToTaskCard = (taskId: string) => {
    const el = reading.content.current?.querySelector<HTMLElement>(`[data-task-card="${CSS.escape(taskId)}"]`);
    if (el) reading.show(el);
  };
  // What earlier turns showed, filled as the turns render in order: presented again later, it is one line back to it.
  const shownEarlier = new Set<string>();
  const reportCard = (studyId: string, title: string, key?: number) => {
    shownEarlier.add(`study:${studyId}`);
    return <ReportChip key={key} studyId={studyId} title={title} expectedKind={units.find(unit=>unit.studyId===studyId)?.studyKind} />;
  };
  // A record already shown in a turn, as an output's attachment or a chip, is not shown again in that turn (§46.5).
  const cardOf = (block: Extract<Block, { type: "toolCall" }>, key: string, shownInTurn: Set<string>) => {
    const result = shown.results.get(block.id);
    // A unit's card turns into its result in place, with what it made: those records are shown here.
    const unitCard = (unit: Unit, draft?: Record<string, any>) => {
      for (const item of delivered.byUnit.get(unit.name)?.attachments ?? []) shownInTurn.add(`${item.kind}:${item.id}`);
      return <UnitCard key={key} unit={unit} conversation={conversation} {...(draft ? { draft } : {})} />;
    };
    const inherited = inheritedCalls.get(block.id);
    if (inherited && result && !result.isError && [...DRAFTS, "work_start", "team_start", "improvement_draft"].includes(block.name)) {
      if (DRAFTS.includes(block.name) && (!draftOf(result) || drafts.get(block.id)?.kind === "superseded")) return undefined;
      return <div className="notice" key={key}>{DRAFTS.includes(block.name) ? copy.earlierDraft : copy.earlierWork} <a className="button quiet small" {...pageLink({ page: "conversation", params: { id: inherited } })}>{copy.openOriginal}</a></div>;
    }
    const liveTask = taskLiveBlocks.get(block);
    if (liveTask) {
      return (
        <TaskCard
          key={key}
          task={liveTask}
          units={units.filter((u) => planOf(u) === liveTask.id)}
          outputs={delivered.all}
          conversation={conversation}
          conversationQuestion={work.value?.question}
          onOpenFile={openFile}
          onLocateEntry={locateEntry}
          onRefresh={work.reload}
          usage={usageRead.value}
        />
      );
    }
    const earlier = taskEarlierBlocks.get(block);
    if (earlier) {
      return <TaskAnchor key={key} task={earlier.task} {...(earlier.reason ? { reason: earlier.reason } : {})} onJump={jumpToTaskCard} />;
    }
    if (DRAFTS.includes(block.name)) {
      const draft = draftOf(result);
      const fromCard = startedFromCard.get(block.id);
      if (draft && fromCard) return unitCard(fromCard, draft);
      if (draft && (drafts.get(block.id) ?? { kind: "pending" }).kind === "pending") return <DraftCard key={key} draft={draft} conversation={conversation} replying={timeline.busy} {...(requestIds.get(block.id) ? { requestId: requestIds.get(block.id)! } : {})} />;
    }
    if ((block.name === "work_start" || block.name === "team_start") && result?.details?.unit && unitByName.get(result.details.unit)) {
      const unit = unitByName.get(result.details.unit)!;
      if (planned(unit)) return undefined;
      return unitCard(unit, draftOfUnit.get(unit.name));
    }
    if (block.name === "ui_open" && result?.details?.directive) return <PageLink key={key} directive={result.details.directive} />;
    if (block.name === "capability_propose") return <CapabilityProposalCard key={key} conversation={conversation} call={block} result={result} />;
    if (block.name === "improvement_run" && result && !result.isError) return researchReading.repeated.has(block.id) ? undefined : <ImprovementCard key={key} strategy={block.arguments.strategy_id as string | undefined} />;
    if (block.name === "improvement_draft" && result && !result.isError) return <ImprovementDraftCard key={key} scope={`conversation:${conversation}/tool:${block.id}`} result={result} superseded={researchReading.superseded.has(block.id)} repeated={researchReading.repeated.has(block.id)} {...(researchStarts[block.id]?{startedLine:researchStarts[block.id]}:{})} onStarted={status=>setResearchStarts(previous=>({...previous,[block.id]:status.strategy}))} />;
    // What a tool made that stands by itself shows as its chip where the tool ran.
    const value = resultValue(result);
    const once = (ref: string) => !shownInTurn.has(ref) && Boolean(shownInTurn.add(ref));
    if (block.name === "factor_custom" && value?.field && once(`factor:${value.field}@${value.dataset}`)) return <FactorChip key={key} field={value.field} dataset={value.dataset} value={value} />;
    if (block.name === "strategy_save" && value?.asset_id && once(`strategy:${value.asset_id}`)) return <StrategyChip key={key} id={value.asset_id} name={value.name} proposal={value.proposal_id} />;
    if ((block.name === "data_fetch" || block.name === "data_refresh") && typeof value?.id === "string" && once(`dataset:${value.id}`)) return <DatasetChip key={key} id={value.id} />;
    if (block.name === "study_compare" && value?.ranking?.length && once(`comparison:${value.artifact_id}`)) {
      const carrier = delivered.all.find((output) => output.attachments.some((item) => item.ref === `comparison:${value.artifact_id}`));
      return (
        <RankingChip key={key} value={value} {...(carrier ? { output: carrier.id } : {})}>
          <RankingTable value={value} />
        </RankingChip>
      );
    }
    const deliverable = !result?.isError ? result?.details?.deliverable as { kind: "study" | "dataset" | "resource" | "output"; id: string } | undefined : undefined;
    if (block.name === "present" && deliverable && shownEarlier.has(`${deliverable.kind}:${deliverable.id}`)) {
      return <PresentedAgain key={key} kind={deliverable.kind} id={deliverable.id} learning={deliverable.kind === "study" && units.some((unit) => unit.studyId === deliverable.id && unit.studyKind === "learning")} />;
    }
    if (block.name === "present" && deliverable && once(`${deliverable.kind}:${deliverable.id}`)) {
      if (deliverable.kind === "study") return <ReportChip key={key} studyId={deliverable.id} expectedKind={units.find(unit=>unit.studyId===deliverable.id)?.studyKind} />;
      if (deliverable.kind === "output") return <PresentedOutput key={key} id={deliverable.id} />;
      return deliverable.kind === "dataset" ? <DatasetChip key={key} id={deliverable.id} /> : <SourceChip key={key} id={deliverable.id} />;
    }
    return undefined;
  };
  const renderAssistants = (assistants: Extract<Item, { kind: "assistant" }>[], key: string, running: boolean, liveLabel?: string, latest = false, superseded = false, lead?: Item, stoppedUnfinished = false) => {
    const steps: ProcessStep[] = [];
    const cards: ReactElement[] = [];
    const shownInTurn = new Set<string>();
    const entries = assistants.flatMap((item) =>
      item.blocks.map((block, at) => ({ item, block, card: block.type === "toolCall" ? cardOf(block, `${item.id}-${at}`, shownInTurn) : undefined })),
    );
    for (const ref of shownInTurn) shownEarlier.add(ref);
    const written = (block: Block) => block.type === "text" && Boolean(block.text.trim());
    // Once the turn settles, the answer is everything written after its last working step: a card (a presented report,
    // a draft) is not a step, so a question written beside one stays in view. With nothing written after it (an answer
    // written before a final finish call), the last message with text is the answer. While the turn runs, only the newest
    // message counts.
    // Setting or delivering a plan's step is bookkeeping, shown on the plan card: it does not split the answer from the
    // words written before it, so what the user is asked to confirm is never folded away (§191).
    const lastStep = entries.findLastIndex((entry) => entry.block.type === "toolCall" && !entry.card && !HIDDEN_TOOLS.has(entry.block.name) && !PLAN_BOOKKEEPING.has(entry.block.name));
    const closing = !running && entries.some((entry, index) => index > lastStep && written(entry.block));
    const last = running ? assistants.at(-1) : (assistants.findLast((item) => item.blocks.some(written)) ?? assistants.at(-1));
    // A reply that is an output (saved, or it made something) carries the line of what it made.
    const kept = last && !running ? delivered.byEntry.get(last.id) : undefined;
    let answer = "";
    entries.forEach(({ item, block, card }, index) => {
      if (block.type === "text" && block.text.trim()) {
        if (closing ? index > lastStep : item === last) answer += (answer ? "\n\n" : "") + block.text;
        else steps.push({ kind: "text", text: block.text });
      } else if (block.type === "toolCall" && !HIDDEN_TOOLS.has(block.name)) {
        if (card) cards.push(card);
        else steps.push({ kind: "tool", call: block, result: shown.results.get(block.id), running: timeline.running[block.id]?.output });
      }
    });
    const errors = assistants.flatMap((item) => (item.error ? [item.error] : []));
    // Failed attempts the assistant recovered from, later in this turn or in a later reply, are history: one quiet line.
    const recovered = errors.length > 0 && (superseded || assistants.findLastIndex((item) => Boolean(item.error)) < assistants.findLastIndex((item) => !item.error && item.blocks.some(written)));
    // RAQS-U06-R1 & RAQS-U12: Tie reply status to actual per-target tool receipts and turn-guard execution checks —
    // unrecovered per-target web failure or turn-guard STILL_STOPPED suppresses Save-to-Artifacts and explains clearly.
    const unrecoveredWeb = !running ? turnUnrecoveredWebFailures(assistants, shown.results) : [];
    const webFailed = unrecoveredWeb.length > 0;
    const unfinishedTurn = !running && stoppedUnfinished;
    const unverifiedFailure = (errors.length > 0 && !recovered) || webFailed || unfinishedTurn;
    // The reply being written arrives where it will stay once the turn settles (§185). While words are the newest thing,
    // the live head keeps to one line; a turn with no steps keeps it under the words, so nothing above them moves when
    // the head goes.
    const streamed = running && latest ? streamingShown : "";
    const writing = running && Boolean(streamed.trim() || answer.trim()) && !Object.keys(timeline.running).length;
    const process = <Process steps={steps} writing={writing} {...(liveLabel ? { live: offline ? copy.reconnectWait : liveLabel } : {})} {...(running && actor ? { actor, actorState: offline || timeline.retry ? "paused" as const : Object.values(timeline.running).some(tool => actionKind(tool.name) === "ask") ? "needs_you" as const : "running" as const } : {})} active={active && !loading && !offline} view={presentation} identity={`process:${key}`} {...(!running ? { took: turnTook(lead && "at" in lead ? lead : undefined, assistants) } : {})} />;
    const headBelow = writing && !steps.length;
    return (
      <div className="message-agent" key={key} data-reading-key={key}>
        {headBelow ? null : process}
        {answer && superseded ? (
          <details className="superseded">
            <summary>{copy.earlierProgress}</summary>
            <Markdown text={answer} />
          </details>
        ) : answer ? (
          <Markdown text={answer} />
        ) : null}
        {streamed.trim() ? <Markdown text={streamed} /> : null}
        {headBelow ? process : null}
        {webFailed ? (
          <div className="notice-bar stack" role="alert" data-web-failure="true" style={{ gap: 6, marginTop: 8 }}>
            <strong>{words.failure.webFailedTitle}</strong>
            <span className="faint">{words.failure.webFailedBody}</span>
            {unrecoveredWeb.length > 0 ? (
              <span className="faint" style={{ fontSize: "0.75rem" }}>
                {words.failure.webFailedTargets(unrecoveredWeb.map((t) => t.label).join(words.listSeparator))}
              </span>
            ) : null}
            <div className="row wrap" style={{ gap: 8 }}>
              <button type="button" className="button secondary small" onClick={() => file.current?.click()}>
                <Icon name="plus" size={13} /> {words.failure.webUploadHint}
              </button>
            </div>
          </div>
        ) : null}
        {unfinishedTurn ? (
          <div className="notice-bar stack" role="alert" data-unfinished-turn="true" style={{ gap: 6, marginTop: 8 }}>
            <strong>{words.failure.unfinishedTitle}</strong>
            <span className="faint">{words.failure.unfinishedBody}</span>
          </div>
        ) : null}
        {/* The latest answer shows its actions; earlier ones show them when pointed at or focused, so a long
            conversation is not lined with the same buttons. Failed/unverified replies suppress Save to Artifacts (RAQS-U06). */}
        {answer && !running && !superseded ? <div className={`row message-actions${latest ? "" : " on-hover"}`} style={{ gap: 4 }}>
          <CopyText text={answer} label={copy.copyResponse} />
          <ReadAloud id={`${id ?? "new"}/${key}`} text={answer} />
          {last && id && agent !== "forge" ? <button className="button quiet small" title={copy.forkTitle} onClick={() => void fork(last.id)}><Icon name="branch" size={13} /> {copy.fork}</button> : null}
          {last && id && agent !== "forge" && !unverifiedFailure ? <SaveReply conversation={id} entry={last.id} output={kept} onSaved={outputsRead.reload} /> : null}
        </div> : null}
        {/* What the answer rests on, from the turn's own reads (§166). */}
        {answer && !running && !superseded ? <TurnSources sources={turnSources(steps.flatMap((step) => (step.kind === "tool" ? [step.call] : [])))} /> : null}
        {cards}
        {kept ? <Deliverables output={kept} onViewAll={() => setSide({ files: true })} /> : null}
        {errors.length && recovered ? (
          <details className="more faint">
            <summary>{copy.recovered(errors.length)}</summary>
            <span className="faint">{errors.at(-1)}</span>
          </details>
        ) : errors.length ? (
          <ModelFailure error={errors.at(-1)!} count={errors.length} active={running} />
        ) : null}
      </div>
    );
  };
  const renderUser = (item: Extract<Item, { kind: "user" }>) => {
    const last = item.id === lastUser && !item.taskAnswer;
    if (last && editing !== undefined) {
      return (
        <div className="message-user" key={item.id} data-reading-key={`user-${item.id}`}>
          <textarea className="input" rows={3} value={editing} onChange={(event) => setEditing(event.target.value)} />
          <div className="row">
            <button className="button quiet small" onClick={() => setEditing(undefined)}>
              {common.actions.cancel}
            </button>
            <button className="button small" disabled={!editing.trim()} onClick={saveEdit}>
              {copy.sendAgain}
            </button>
          </div>
        </div>
      );
    }
    const refTask = item.reference ? plans.find((p) => p.id === item.reference!.task) : undefined;
    const refStep = refTask && item.reference ? refTask.steps.find((s) => s.id === item.reference!.step) : undefined;
    return (
      <div className="message-user" key={item.id} data-reading-key={`user-${item.id}`}>
        {item.origin ? <p className="faint message-origin" style={{ margin: "0 0 4px" }}><Icon name="clock" size={12} /> {copy.scheduleOrigin(item.origin.run)}<a {...pageLink({ page: "schedules", params: {} })}>{common.pages.schedules}</a></p> : null}
        {item.reference && id ? (
          <div className="message-task-ref">
            <a className="task-ref-chip" style={{ textDecoration: "none" }} {...taskLink({ kind: "task", conversation: id, task: item.reference.task, step: item.reference.step })}>
              <Icon name="plan" size={12} />
              <span>{refTask?.goal ?? copy.task}{refStep ? ` › ${localizePlanStepTitle(refStep)}` : ""}</span>
            </a>
          </div>
        ) : null}
        <div className="bubble"><UserText text={item.text} /></div>
        <div className="message-actions">
          {item.view ? (
            <a className="view-chip" {...pageLink(item.view!)} title={copy.backToPage}>
              {common.pages[item.view.page]}
            </a>
          ) : null}
          <CopyText text={item.text} label={copy.copyMessage} />
          {last && id && !sourceOf.has(item.id) && !item.origin ? (
            <button className="icon-button small" title={copy.editResend} aria-label={copy.editResend} onClick={() => setEditing(item.text)}>
              <Icon name="pencil" size={14} />
            </button>
          ) : null}
          {id && agent !== "forge" ? <button className="button quiet small" title={copy.forkTitle} onClick={() => void fork(item.id)}><Icon name="branch" size={13} /> {copy.fork}</button> : null}
        </div>
      </div>
    );
  };
  const turns = useMemo(() => group(shown.items), [shown.items]);
  // The questions the user asked, for the rail beside a long transcript; a result is a deliverable the answer returned.
  const railTurns = useMemo(() => {
    const list: RailTurn[] = [];
    for (const turn of turns) {
      if (turn.lead?.kind === "user") list.push({ key: `turn-${turn.lead.id}`, text: turn.lead.text, result: false });
      const current = list.at(-1);
      if (!current || current.result) continue;
      current.result = turn.assistants.some((assistant) => assistant.blocks.some((block) => {
        if (block.type !== "toolCall") return false;
        const result = shown.results.get(block.id);
        return Boolean(result && !result.isError && result.details?.deliverable);
      }));
    }
    return list;
  }, [turns, shown.results]);
  const sourceEntries = useMemo(() => turnEntryIds(turns, timeline.entries, shown.results), [turns, timeline.entries, shown.results]);
  const superseded = supersededTurns(turns);
  // A unit that reports again (after more work was sent to it) shows one line, at its latest report.
  const lastReportOf = new Map<string, number>();
  for (const turn of turns) if (turn.lead?.kind === "report") lastReportOf.set(turn.lead.data.unit, turn.lead.id);
  const runningTools = Object.values(timeline.running);
  const running = runningTools.find(tool => actionKind(tool.name) === "ask") ?? runningTools.at(-1);
  const streamingText = (timeline.streaming ?? []).filter((block) => block.type === "text").map((block) => (block as { text: string }).text).join("");
  // A reply still being written shows its finished structures only (§160).
  const streamingShown = useMemo(() => (streamingText ? streamGate(streamingText) : ""), [streamingText]);
  const liveLabel = timeline.busy
    ? timeline.retry
      ? copy.retrying(words.trouble[modelTrouble(timeline.retry.error)], retryIn(timeline.retry.at, replyClock.now), timeline.retry.attempt, MODEL_RETRIES.maxRetries)
      : running
        ? liveActivityLabel(running.name)
        : streamingText.trim()
          ? copy.writing
          : copy.thinking
    : undefined;
  const startedHere = new Set(
    [...shown.results.values()].flatMap((result) => ((result.toolName === "work_start" || result.toolName === "team_start") && result.details?.unit ? [result.details.unit] : [])),
  );
  for (const unit of startedFromCard.values()) startedHere.add(unit.name);
  const productUnits = units.filter((unit) => !startedHere.has(unit.name) && unit.origin.includes("/ui:"));

  return (
    <OutputsContext.Provider value={delivered}>
    <div className="chat" data-conversation={id}>
      {!loading && id ? <TaskStrip conversation={id} tasks={plans} units={units} /> : null}
      <div className="chat-timeline">
      <div className="chat-scroll" ref={reading.viewport}>
        <div className="chat-body" ref={reading.content}>
          {loading ? (compact ? <div className="empty" role="status" style={{ paddingTop: 24 }}><Spinner /> {copy.loading}</div> : <SkeletonConversation label={copy.loadingLabel} />) : shown.items.length === 0 && !timeline.busy ? (
            <ConversationStart agent={agent} compact={Boolean(compact)} draft={text} onChoose={(question) => { setText(question); requestAnimationFrame(() => messageInput.current?.focus()); }} />
          ) : null}
          {!loading && turns.map((turn, index) => {
            const lastTurn = index === turns.length - 1;
            const item = turn.lead;
            // When a STILL_STOPPED notice immediately follows an assistant turn, the banner renders directly on that turn
            // with Save-to-Artifacts suppressed (RAQS-U12); skip duplicating the standalone notice bar.
            if (
              item?.kind === "notice" &&
              item.unfinished === true &&
              turn.assistants.length === 0 &&
              index > 0 &&
              turns[index - 1]!.assistants.length > 0
            ) {
              return null;
            }
            const stoppedUnfinished = turnStoppedUnfinished(turns, index);
            const lead = !item ? null : item.kind === "notice" ? (
              item.detail ? <details className="notice more" key={item.id}><summary>{item.text}</summary><div className="audit-text">{item.detail}</div></details> : <div className="notice" key={item.id}>{item.text}</div>
            ) : item.kind === "round" ? (
              <RoundBrief key={item.id} number={item.data.number} text={item.data.text} />
            ) : item.kind === "round-result" && item.data.strategy && delivered.byCampaign.get(item.data.round) ? (
              <OutputCard key={item.id} output={delivered.byCampaign.get(item.data.round)!} />
            ) : item.kind === "round-result" ? (
              <div className="notice" key={item.id}>{item.data.text}</div>
            ) : item.kind === "report" && sourceOf.has(item.id) ? (
              <div className="stack" key={item.id} style={{ gap: 6 }}>
                <div className="notice">{copy.earlierReport(item.data.title)}<a className="link-button" {...pageLink({ page: "conversation", params: { id: sourceOf.get(item.id)! } })}>{copy.openOriginal}</a></div>
                {item.data.study ? reportCard(item.data.study, item.data.title) : null}
              </div>
            ) : item.kind === "report" && (lastReportOf.get(item.data.unit) !== item.id || reportPresentedInReply(turn,shown.results)) ? null : item.kind === "report" && unitByName.get(item.data.unit)?.studyKind === "learning" && item.data.study ? (
              reportCard(item.data.study,item.data.title,item.id)
            ) : item.kind === "report" && unitByName.get(item.data.unit) ? (
              <Arrival key={item.id} unit={item.data.unit} title={item.data.title} />
            ) : item.kind === "report" ? (
              item.data.study ? reportCard(item.data.study,item.data.title,item.id) : <div className="notice" key={item.id}>{words.cameBack(item.data.title)}</div>
            ) : item.kind === "user" ? (
              renderUser(item)
            ) : null;
            return (
              <div className="turn" key={item?.id ?? `turn-${index}`} data-reading-key={`turn-${item?.id ?? index}`} data-entries={sourceEntries[index]!.join(" ")}>
                {lead}
                {turn.assistants.length || (lastTurn && liveLabel) ? renderAssistants(turn.assistants, `answer-${item?.id ?? index}`, lastTurn && timeline.busy, lastTurn ? liveLabel : undefined, lastTurn, superseded.has(index), turn.lead, stoppedUnfinished) : null}
              </div>
            );
          })}
          {!loading && unanchoredTasks.map((task) => (
            <TaskCard
              key={task.id}
              task={task}
              units={units.filter((u) => planOf(u) === task.id)}
              outputs={delivered.all}
              conversation={conversation}
              conversationQuestion={work.value?.question}
              onOpenFile={openFile}
              onLocateEntry={locateEntry}
              onRefresh={work.reload}
              usage={usageRead.value}
            />
          ))}
          {!loading && productUnits.filter((unit) => !planned(unit)).map((unit) => (
            <UnitCard key={unit.name} unit={unit} conversation={conversation} />
          ))}
          {agent === "forge" && id && (turns.length > 0 || timeline.busy) ? (
            <ForgeCard conversation={id} working={timeline.busy} hasUserTurn={shown.items.some((item) => item.kind === "user")} />
          ) : null}
          {!loading && id && !timeline.busy && work.value?.modelError?.code === "no_model" ? (() => {
            const lastTurn = turns.at(-1);
            const unanswered = lastTurn?.lead?.kind === "user" && lastTurn.assistants.length === 0 ? lastTurn.lead.text : undefined;
            return (
              <NoModelRecoveryCard
                conversation={id}
                modelError={work.value.modelError}
                {...(unanswered ? { unansweredText: unanswered } : {})}
                onSwitched={() => work.reload()}
                onRestoreDraft={(draftText) => {
                  setText(draftText);
                  requestAnimationFrame(() => messageInput.current?.focus());
                }}
              />
            );
          })() : null}
          {!loading && id && !timeline.busy && work.value?.question && !work.value.question.answered && !plans.some((task) => Boolean(matchingTaskQuestion(work.value?.question, task.id))) ? <QuestionCard conversation={id} question={work.value.question} onAnswered={work.reload} /> : null}
          {/* Next steps follow only a settled reply: nothing at work and no question waiting (§192). */}
          {!loading && id && active && !timeline.busy && turns.length && !(work.value?.question && !work.value.question.answered) ? <Followups key={`followups:${id}:${timeline.entries.at(-1)?.id ?? "empty"}`} conversation={id} at={timeline.entries.at(-1)?.id ?? null} onUse={(value) => {
            const previous = presentation.draft;
            setText(previous.trim() ? `${previous}\n\n${value}` : value);
            requestAnimationFrame(() => messageInput.current?.focus());
          }} /> : null}
          {/* Words with no turn to write into yet; a running turn writes them in its own place. */}
          {streamingShown.trim() && (loading || !turns.length || !(turns.at(-1)!.assistants.length || liveLabel)) ? (
            <div className="message-agent">
              <Markdown text={streamingShown} />
            </div>
          ) : null}
        </div>
      </div>
      {!loading && !compact ? <TurnRail turns={railTurns} viewport={reading.viewport} content={reading.content} onGo={reading.show} /> : null}
      {side.files && id ? (
        <FilesPanel conversation={id} outputs={delivered.all} uploads={uploads} tasks={plans} units={units} reading={{ loading: outputsRead.loading, error: outputsRead.error, known: outputsRead.value !== undefined, retry: outputsRead.reload }} onOpenFile={openFile} onLocate={locateEntry} onClose={() => setSide({})} />
      ) : side.reader ? (
        <SideReader path={side.reader} conversation={id} locateAt={delivered.all.find((output) => output.attachments.some((item) => item.kind === "file" && item.id === side.reader))?.locate ?? null} onLocate={locateEntry} onClose={() => setSide({})} onBack={() => setSide({ files: true })} />
      ) : null}
      </div>
      {reading.away ? <div className="chat-reading-controls"><button className="chat-latest" onClick={reading.latest}><Icon name="arrow" size={14} /><span>{reading.arrived ? copy.newActivity : copy.backToLatest}</span></button></div> : null}
      <div className="composer">
        {locateNotice ? <div className="notice-bar row between" role="status"><span>{copy.notShown}</span><button className="button quiet small" onClick={() => setLocateNotice(false)}>{copy.dismiss}</button></div> : null}
        {outputsRead.error ? <div className="work-read-error output-read-error" role="status"><div><strong>{outputsRead.value ? copy.outputsNotRefreshed : copy.outputsNotLoaded}</strong><p>{copy.outputsStillAvailable}</p></div><button className="button secondary small" disabled={outputsRead.loading} onClick={outputsRead.reload}>{copy.retryOutputs}</button><details className="more"><summary>{copy.errorDetails}</summary><ErrorNote error={outputsRead.error} /></details></div> : null}
        {offline ? <div className="notice-bar conversation-connection" role="status">{copy.dropped}</div> : null}
        {!offline && !timeline.retry && replyClock.minutes !== undefined ? <div className="reply-wait" role="status">
          <Icon name="clock" size={15} />
          <div><strong>{copy.noUpdate(replyClock.minutes)}</strong><p>{copy.stillActive}</p></div>
        </div> : null}
        {work.error ? <div className="work-read-error" role="status">
          <div><strong>{work.value ? copy.workNotRefreshed : copy.workNotLoaded}</strong>
          <p>{work.value ? copy.lastStatus : ""}{copy.retryStatusHint}</p></div>
          <button className="button secondary small" disabled={work.loading} onClick={work.reload}>{copy.retryWorkStatus}</button>
          <details className="more"><summary>{copy.errorDetails}</summary><ErrorNote error={work.error} /></details>
        </div> : null}
        <ErrorNote error={error ?? settings.error} {...(id ? { conversation: id } : {})} onRecovered={() => { setError(undefined); work.reload(); }} />
        {settings.pending ? <div className="faint" role="status" style={{ marginBottom: 6 }}>{settings.pending === "model" ? copy.updatingModel : copy.movingProject}</div> : null}
        {id ? <MessageQueue key={id} conversation={id} revision={JSON.stringify([timeline.inbox ?? [], timeline.runInputs?.[0] ?? null])} /> : null}
        <div className="composer-entry">
          {mention ? <ReferencePicker ref={references} project={project} query={mention.query} onChoose={refer} onDismiss={() => { setLiteralAt(text); requestAnimationFrame(() => messageInput.current?.focus()); }} /> : null}
          {id && paletteQuery !== null ? <InvocationPicker key={`invocations:${id}`} ref={palette} conversation={id} query={paletteQuery} onChoose={choice => { setText(invocationText(choice)); requestAnimationFrame(() => messageInput.current?.focus()); }} onDismiss={() => { setLiteralSlash(text); requestAnimationFrame(() => messageInput.current?.focus()); }} /> : null}
          <div className="composer-box" data-guide="reply">
            {replyRef ? (
              <div className="row" style={{ padding: "8px 10px 0" }}>
                <span className="task-ref-chip">
                  <Icon name="plan" size={12} />
                  <span>{replyRef.taskTitle}{replyRef.stepTitle ? ` › ${replyRef.stepTitle}` : ""}</span>
                  <button type="button" aria-label={copy.clearTaskReference} title={copy.clearTaskReference} onClick={() => setReplyRef(undefined)}>
                    <Icon name="close" size={11} />
                  </button>
                </span>
              </div>
            ) : null}
            <input ref={file} type="file" accept=".pdf,.docx,.pptx,.md,.txt" hidden onChange={(event) => { const picked = event.target.files?.[0]; event.target.value = ""; void attach(picked); }} />
            <textarea
              ref={messageInput}
              rows={1}
              value={text}
              placeholder={timeline.busy ? (compact ? copy.queueShort : copy.queue) : compact ? copy.askPage : planOnly ? copy.planWork : asksFirst ? copy.describeWork : copy.askAnything}
              aria-label={copy.message}
              onChange={(event) => { setText(event.target.value); setCaret(event.target.selectionStart); }}
              onSelect={(event) => setCaret(event.currentTarget.selectionStart)}
              onKeyDown={onKey}
            />
            {/* One footer for what goes with the message, as chat products keep it: add a document, pick a skill; the
                conversation's mode and model; send (§191). */}
            <div className="composer-footer">
              <button className="icon-button composer-add" title={copy.addDocumentHint} aria-label={copy.addDocument} disabled={loading || uploading || sending || Boolean(settings.pending)} onClick={() => file.current?.click()}>
                {uploading ? <Spinner /> : <Icon name="plus" size={16} />}
              </button>
              {/* Skills stay visible, as the reference harness keeps its catalog button for users who browse rather than type "/";
                  researchers meet skills that grow with learning (review §16.16). */}
              {id && !compact ? <button type="button" className="composer-toggle" title={copy.skillHint} onClick={() => { setLiteralSlash(undefined); setText(text.startsWith("/") ? text : `/${text}`); requestAnimationFrame(() => messageInput.current?.focus()); }}>
                <Icon name="spark" size={13} /> {copy.skills}
              </button> : null}
              <span className="composer-footer-gap" />
              {compact ? null : controls}
              <span className="composer-footer-actions">
                <VoiceInput disabled={loading || sending || uploading || Boolean(settings.pending)} onText={speak} />
                {timeline.busy && !text.trim() ? (
                  <button className="send" onClick={stop} title={copy.stop} aria-label={copy.stopResponding}>
                    <Icon name="stop" size={14} />
                  </button>
                ) : (
                  <>
                  {timeline.busy ? <button className="icon-button" onClick={stop} title={copy.stopResponding} aria-label={copy.stopResponding}><Icon name="stop" size={14} /></button> : null}
                  <button className="send" onClick={() => void send()} disabled={loading || sending || uploading || Boolean(settings.pending) || paletteQuery !== null || !text.trim()} title={sending ? copy.sending : copy.send} aria-label={copy.send}>
                    {sending ? <Spinner /> : <Icon name="arrow" size={16} />}
                  </button>
                  </>
                )}
              </span>
            </div>
          </div>
          {drafted.length ? <div className="reference-chips" aria-label={copy.referenced}>
            {drafted.map((item) => <span key={item.index} className="reference-chip"><Icon name={REFERENCE_ICON[item.target.page] ?? "link"} size={12} /><span title={item.title}>{item.title}</span>
              <button type="button" aria-label={copy.keepAsWords(item.title)} title={copy.removeReference} onClick={() => setText(text.slice(0, item.index) + item.title + text.slice(item.index + item.length))}><Icon name="close" size={11} /></button>
            </span>)}
          </div> : null}
        </div>
        <div ref={helperTools} className="composer-tools">
          {id ? <Aside group={helperGroup} key={id} conversation={id} onUse={value => setText(text.trim() ? `${text}\n\n${value}` : value)} /> : null}
        </div>
      </div>
    </div>
    </OutputsContext.Provider>
  );
}


/** The tools that draft work for the user to start: a study, or a research team and the measurement it shares. */
const DRAFTS = ["study_draft", "team_draft"];

/** A study or team start settles the latest draft before it; a newer draft supersedes an unstarted one. */
function draftStates(shown: ReturnType<typeof items>): Map<string, DraftState> {
  const states = new Map<string, DraftState>();
  let open: string | undefined;
  for (const item of shown.items) {
    if (item.kind !== "assistant") continue;
    for (const block of item.blocks) {
      if (block.type !== "toolCall") continue;
      const result = shown.results.get(block.id);
      if (DRAFTS.includes(block.name) && draftOf(result)) {
        if (open) states.set(open, { kind: "superseded" });
        open = block.id;
        states.set(open, { kind: "pending" });
      // A study start (`research` now, `kind: "study"` in conversations from before execution modes), or a study team's,
      // whose members share the drafted measurement.
      } else if (((block.name === "work_start" && (block.arguments.research === true || block.arguments.kind === "study")) || (block.name === "team_start" && block.arguments.kind === "research")) && open && result && !result.isError) {
        const unit = result.details?.unit;
        states.set(open, { kind: "started", ...(typeof unit === "string" ? { unit } : {}) });
        open = undefined;
      }
    }
  }
  return states;
}

/** Automatic-research drafts a later one of the same subject replaced: the same strategy, or this conversation's
 * question, redrafted. */
function improvementReferences(shown: ReturnType<typeof items>, started:Readonly<Record<string,string>>, inherited:ReadonlyMap<number,string>) {
  const mentions:{call:string;kind:"strategy"|"question";resource:string;draft:boolean}[]=[];
  for (const item of shown.items) {
    if (item.kind !== "assistant" || inherited.has(item.id)) continue;
    for (const block of item.blocks) {
      if (block.type !== "toolCall" || !["improvement_draft","improvement_run"].includes(block.name)) continue;
      const result=shown.results.get(block.id);if(!result||result.isError)continue;
      const value=resultValue(result),question=typeof value?.line==="string";
      const resource=started[block.id]??(question?value?.line:typeof value?.strategy==="string"?value.strategy:block.arguments.strategy_id);
      if(typeof resource!=="string"||!resource)continue;
      mentions.push({call:block.id,kind:question?"question":"strategy",resource,draft:block.name==="improvement_draft"});
    }
  }
  return researchReferences(mentions);
}

const retryIn = (at: number, now: number) => {
  const seconds = Math.round((at - now) / 1000);
  return seconds > 5 ? (seconds < 90 ? copy.inSeconds(seconds) : copy.inMinutes(Math.round(seconds / 60))) : copy.now;
};

/** Persistent recovery card when a conversation's configured model is unregistered (`no_model`), surviving reload (RAQS-U02). */
function NoModelRecoveryCard({
  conversation,
  modelError,
  unansweredText,
  onSwitched,
  onRestoreDraft,
}: {
  conversation: string;
  modelError: { code: "no_model"; provider: string; modelId: string; message: string };
  unansweredText?: string;
  onSwitched(): void;
  onRestoreDraft(text: string): void;
}) {
  const auth = useLoad(get<{ providers: Provider[] }>("/api/auth"), []);
  const options = (auth.value?.providers ?? [])
    .filter((provider) => provider.signedIn)
    .flatMap((provider) => provider.models.map((item) => ({ value: `${provider.id}/${item.id}`, choice: { provider: provider.id, modelId: item.id, thinking: "high" } as ModelChoice, label: modelLabel({ provider: provider.id, modelId: item.id }) })));
  const [selected, setSelected] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<unknown>();
  const activeValue = selected || options[0]?.value || "";
  const activeOption = options.find((opt) => opt.value === activeValue);

  const switchModel = async () => {
    if (!activeOption || busy) return;
    setBusy(true);
    setErr(undefined);
    try {
      await request("PUT", `/api/conversations/${conversation}/model`, activeOption.choice);
      if (unansweredText) onRestoreDraft(unansweredText);
      onSwitched();
    } catch (failure) {
      setErr(failure);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="error stack" role="alert" data-no-model-card="true" style={{ gap: 8, marginTop: 10 }}>
      <strong>{words.failure.noModelTitle}</strong>
      <span>{words.failure.noModelBody(`${modelError.provider}/${modelError.modelId}`)}</span>
      {options.length > 0 ? (
        <div className="row wrap" style={{ gap: 8 }}>
          <select className="model-picker" aria-label={words.controls.model} value={activeValue} disabled={busy} onChange={(e) => setSelected(e.target.value)}>
            {options.map((opt) => <option key={opt.value} value={opt.value}>{opt.label}</option>)}
          </select>
          <button type="button" className="button small" disabled={busy || !activeOption} onClick={() => void switchModel()}>
            {busy ? words.failure.noModelSwitching : words.failure.noModelSwitch}
          </button>
          {unansweredText ? (
            <button type="button" className="button secondary small" disabled={busy} onClick={() => onRestoreDraft(unansweredText)}>
              {words.failure.noModelRestoreDraft}
            </button>
          ) : null}
        </div>
      ) : (
        <div className="row between wrap" style={{ gap: 8 }}>
          <span>{words.failure.noModelNoSignedIn}</span>
          <a className="button small" {...pageLink({ page: "settings", params: {} })}>{common.kit.openSettings}</a>
        </div>
      )}
      {err ? <ErrorNote error={err} /> : null}
    </div>
  );
}

/** A reply the model stopped short of, said plainly with what to do next; the provider's own text under Details. */
function ModelFailure({ error, count = 1, active = false }: { error: string; count?: number; active?: boolean }) {
  const trouble = modelTrouble(error);
  const said = words.failure;
  const next = active ? said.stillActive : trouble === "limit" ? said.limit : trouble === "sign_in" ? said.signIn : said.other;
  return (
    <div className="error">
      {words.trouble[trouble]}{count > 1 ? said.attemptsInRow(count) : ""}{active ? said.notFinished : said.stoppedHere}{next}
      <details className="more">
        <summary>{said.details}</summary>
        <span className="faint">{error}</span>
      </details>
    </div>
  );
}

/** Keep an answer of the agent in Artifacts, so later work in the project can build on it; once kept (saved, or because
 * the reply made something), the way to it. */
function SaveReply({ conversation, entry, output, onSaved }: { conversation: string; entry: number; output: ConversationOutput | undefined; onSaved(): void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>();
  if (output) {
    return (
      <a className="button quiet small" title={words.save.keptTitle} {...pageLink({ page: "artifact", params: { id: output.id } })}>
        <Icon name="check" size={13} /> {output.source.saved ? words.save.saved : words.save.kept}
      </a>
    );
  }
  const save = async () => {
    setBusy(true);
    setError(undefined);
    try {
      await request("POST", `/api/conversations/${conversation}/saved`, { entry, keep: true });
      onSaved();
    } catch (failure) {
      setError(failure);
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      <button className="button quiet small" disabled={busy} title={words.save.saveTitle} onClick={() => void save()}>
        <Icon name="file" size={13} /> {words.save.save}
      </button>
      {error ? <ErrorNote error={error} /> : null}
    </>
  );
}

