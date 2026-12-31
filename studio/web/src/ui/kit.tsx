// Shared building blocks and formatting.

import { Component, createContext, type ReactNode, type Ref, useContext, useEffect, useMemo, useRef, useState } from "react";
import { ApiError, CHANGED, type ConversationSummary, domainAffectedBy, fetchQuery, get, keep, type ModelChoice, patchQuery, peek, type Provider, type Query, request } from "../api.ts";
import { pageLink } from "../router.ts";
import type { PageTarget } from "../../../src/shared/pages.ts";
import { Icon } from "./icons.tsx";
import { MARK, NEEDS } from "./states.ts";
import { Term } from "./Term.tsx";
import type { TermName } from "./terms.ts";
import { common } from "../i18n/common.ts";
import { locale } from "../i18n/locale.ts";
import { localeTag } from "../i18n/locale.ts";
import { modelLabel } from "./names.ts";
import { localizeRuntimeNote } from "./readable.ts";

/** Set by a reading canvas: a page shown inside another page names itself one level down and leaves the tab title. */
export const Embedded = createContext(false);

/** `wide` keeps one wider measure for a page whose sections need it, the same on every tab of that page. */
export function Page({ title, documentTitle = title, subtitle, actions, wide, children }: { title: string; documentTitle?: string; subtitle?: ReactNode; actions?: ReactNode; wide?: boolean; children: ReactNode }) {
  const embedded = useContext(Embedded);
  useEffect(() => { if (!embedded) document.title = `${documentTitle} · RAQS`; }, [documentTitle, embedded]);
  const Heading = embedded ? "h2" : "h1";
  return (
    <div className={["page", embedded ? "embedded" : "", wide ? "wide" : ""].filter(Boolean).join(" ")}>
      <div className="page-header">
        <div>
          <Heading className="page-title">{title}</Heading>
          {subtitle ? <p className="page-subtitle">{subtitle}</p> : null}
        </div>
        {actions ? <div className="row">{actions}</div> : null}
      </div>
      {children}
    </div>
  );
}

/** A list's search field (review batch G): the icon inside one bordered field and, once something is typed, one way to
 * clear it, the same wherever a list is searched. */
export function SearchField({ label, value, placeholder, onChange, className }: { label: string; value: string; placeholder: string; onChange(value: string): void; className?: string }) {
  const input = useRef<HTMLInputElement>(null);
  return (
    <label className={className ? `search-field ${className}` : "search-field"}>
      <Icon name="search" size={16} />
      <input ref={input} type="search" className="input" aria-label={label} placeholder={placeholder} value={value} onChange={(event) => onChange(event.target.value)} />
      {value ? <button type="button" className="search-field-clear" aria-label={common.kit.clearField(label)} title={common.actions.clear} onClick={() => { onChange(""); input.current?.focus(); }}><Icon name="close" size={13} /></button> : null}
    </label>
  );
}

export function Card({ title, actions, children, ref, id, className }: { title?: ReactNode; actions?: ReactNode; children: ReactNode; ref?: Ref<HTMLElement>; id?: string; className?: string }) {
  return (
    <section className={className ? `card ${className}` : "card"} ref={ref} id={id}>
      {title || actions ? (
        <div className="row between card-head" style={{ marginBottom: 12 }}>
          {title ? <h2 className="card-title" style={{ margin: 0 }}>{title}</h2> : <span />}
          {actions}
        </div>
      ) : null}
      {children}
    </section>
  );
}

/** Long tables keep their own scroll and a labelled keyboard entry, rather than widening the page. */
export function TableViewport({ label, children }: { label: string; children: ReactNode }) {
  return <div className="table-viewport" role="region" aria-label={label} tabIndex={0}>{children}</div>;
}

/** Read heavy detail on first opening; keep its filters and loaded content when it closes. */
export function Details({ title, children, open, onOpenChange }: { title: string; children: ReactNode; open?: boolean; onOpenChange?(open: boolean): void }) {
  const [visited, setVisited] = useState(false);
  return <details className="content-details" open={open} onToggle={(event) => {
    const shown = event.currentTarget.open;
    if (shown) setVisited(true);
    onOpenChange?.(shown);
  }}>
    <summary><span>{title}</span><Icon name="chevron" size={14} /></summary>
    <div className="content-details-body">{visited || open ? children : null}</div>
  </details>;
}

/** One headline number with its label. */
/** A figure and its name; a measure with a definition names it, so the reader can open what it means. */
export function Metric({ label, value, term }: { label: string; value: string; term?: TermName }) {
  return (
    <div className="metric">
      <span className="value">{value}</span>
      <span className="label">{term ? <Term name={term}>{label}</Term> : label}</span>
    </div>
  );
}

export function Empty({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <div className="empty">
      <h3>{title}</h3>
      {children ? <div>{children}</div> : null}
    </div>
  );
}

/** Page sections are addresses: preserve browser history, native new tabs and link semantics. */
export function PageNav<T extends string>({ label, value, options }: { label: string; value: T; options: { value: T; label: string; target: PageTarget }[] }) {
  const box = useRef<HTMLElement>(null);
  useEffect(() => {
    const chosen = box.current?.querySelector<HTMLElement>("[aria-current=page]");
    if (box.current && chosen) box.current.scrollLeft = Math.max(0, chosen.offsetLeft - (box.current.clientWidth - chosen.offsetWidth) / 2);
  }, [value]);
  return <nav className="page-nav" aria-label={label} ref={box}>
    {options.map((option) => <a key={option.value} {...pageLink(option.target)} aria-current={option.value === value ? "page" : undefined}>{option.label}</a>)}
  </nav>;
}

export function Segmented<T extends string>({ label, value, options, onChange }: { label: string; value: T; options: { value: T; label: string }[]; onChange(value: T): void }) {
  // Split desktop panels can constrain the control; the chosen option stays in view.
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const chosen = box.current?.querySelector<HTMLElement>("[aria-checked=true]");
    if (box.current && chosen) box.current.scrollLeft = Math.max(0, chosen.offsetLeft - (box.current.clientWidth - chosen.offsetWidth) / 2);
  }, [value]);
  return (
    <div className="segmented" role="radiogroup" aria-label={label} ref={box}>
      {options.map((option, index) => (
        <button key={option.value} type="button" className={option.value === value ? "active" : ""} onClick={() => onChange(option.value)} role="radio" aria-checked={option.value === value} tabIndex={index === Math.max(0, options.findIndex((item) => item.value === value)) ? 0 : -1} onKeyDown={(event) => {
          const next = event.key === "Home" ? 0 : event.key === "End" ? options.length - 1 : event.key === "ArrowRight" ? (index + 1) % options.length : event.key === "ArrowLeft" ? (index + options.length - 1) % options.length : undefined;
          if (next === undefined) return;
          event.preventDefault();
          box.current?.querySelectorAll<HTMLButtonElement>("button")[next]?.focus();
          onChange(options[next]!.value);
        }}>
          {option.label}
        </button>
      ))}
    </div>
  );
}

/** Host statuses as marks: generic states take the shared word (§140); the rest are facts of their own. */
const STATUS: Record<string, [string, string]> = {
  running: [MARK.working.label, MARK.working.tone],
  waiting_input: [NEEDS.answer, "warn"],
  done: [MARK.done.label, MARK.done.tone],
  completed: [MARK.done.label, MARK.done.tone],
  blocked: [MARK.blocked.label, MARK.blocked.tone],
  stopped: [MARK.stopped.label, MARK.stopped.tone],
  paused: [MARK.paused.label, MARK.paused.tone],
  cancelled: [common.states.cancelled, "quiet"],
  timed_out: [MARK.timed_out.label, MARK.timed_out.tone],
  failed: [MARK.failed.label, MARK.failed.tone],
  discarded: [MARK.taken_back.label, MARK.taken_back.tone],
  pending: [MARK.not_started.label, MARK.not_started.tone],
  budget_exhausted: [common.states.budgetUsedUp, "warn"],
  delivered: [common.states.delivered, "quiet"],
  partial: [common.states.partlyDelivered, "warn"],
  dropped: [common.states.removed, "quiet"],
  stale: [common.states.needsRedoing, "warn"],
};

/** A state as a dot and words: running pulses in gray, what needs attention is colored, what is settled is quiet text. */
export function Status({ value }: { value: string }) {
  const [label, tone] = STATUS[value] ?? [value, "quiet"];
  return (
    <span className={`status ${tone}`}>
      {tone === "quiet" ? null : <span className={`dot${tone === "live" ? " live" : ""}`} />}
      {label}
    </span>
  );
}

export function Spinner() {
  return <span className="spinner" aria-label={common.kit.loading} />;
}

/** Contains a rendering failure to its region; changing `reset` (such as the route) tries again. */
export class Boundary extends Component<{ reset?: unknown; children: ReactNode }, { error?: Error; reset?: unknown }> {
  override state: { error?: Error; reset?: unknown } = {};

  static getDerivedStateFromError(error: Error) {
    return { error };
  }

  static getDerivedStateFromProps(props: { reset?: unknown }, state: { error?: Error; reset?: unknown }) {
    return props.reset === state.reset ? null : { error: undefined, reset: props.reset };
  }

  override render() {
    return this.state.error ? (
      <div className="page">
        <div className="error">{common.kit.partFailed(this.state.error.message)}</div>
      </div>
    ) : (
      this.props.children
    );
  }
}

/** First signed-in provider's default model choice for one-click SignInRequired recovery (RAQS-U01). */
export function firstSignedInModel(providers: readonly Provider[] | undefined): ModelChoice | undefined {
  for (const provider of providers ?? []) {
    if (!provider.signedIn || !provider.models.length) continue;
    return { provider: provider.id, modelId: provider.models[0]!.id, thinking: "high" };
  }
  return undefined;
}

function SignInErrorBanner({ conversation, onRecovered }: { conversation?: string; onRecovered?: (switched: ModelChoice) => void }) {
  const auth = useLoad(get<{ providers: Provider[]; model: ModelChoice }>("/api/auth"), []);
  const [switching, setSwitching] = useState(false);
  const [switchedLabel, setSwitchedLabel] = useState<string>();
  const [switchError, setSwitchError] = useState<string>();
  const candidate = firstSignedInModel(auth.value?.providers);
  const candidateLabel = candidate ? modelLabel(candidate) : undefined;

  const quickSwitch = async () => {
    if (!candidate || switching) return;
    setSwitching(true);
    setSwitchError(undefined);
    try {
      if (conversation) {
        await request("PUT", `/api/conversations/${conversation}/model`, candidate);
      } else {
        await request("PUT", "/api/settings/model", { ...candidate, role: "main" });
      }
      setSwitchedLabel(candidateLabel);
      onRecovered?.(candidate);
    } catch (failure) {
      setSwitchError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setSwitching(false);
    }
  };

  if (switchedLabel) {
    return (
      <div className="notice-bar row between" role="status">
        <span>{common.kit.switchedKeepDraft(switchedLabel)}</span>
      </div>
    );
  }

  return (
    <div className="error stack" role="alert" style={{ gap: 8 }}>
      <div className="row between wrap" style={{ gap: 8 }}>
        <span>{common.kit.signInFirst}</span>
        <div className="row wrap" style={{ gap: 8 }}>
          {candidate && candidateLabel ? (
            <button type="button" className="button small" disabled={switching} onClick={() => void quickSwitch()}>
              {switching ? common.kit.switchingModel : common.kit.switchToModel(candidateLabel)}
            </button>
          ) : null}
          <a className="button secondary small" {...pageLink({ page: "settings", params: {} })}>
            {common.kit.openSettings}
          </a>
        </div>
      </div>
      {switchError ? <div className="faint">{switchError}</div> : null}
    </div>
  );
}

const CONFLICT_HINTS: Record<string, { en: string; zh: string }> = {
  conversation_busy: {
    en: "This conversation is currently running a turn. Wait for it to settle or stop the active turn before retrying.",
    zh: "当前对话正在执行中，请等待本轮结束或先停止当前回合后再试。",
  },
  engine_instance_mismatch: {
    en: "The local engine restarted since this view loaded. Reload the latest state before submitting again.",
    zh: "本地引擎已重启，请先刷新最新状态后再重新提交。",
  },
  stale_source: {
    en: "The underlying conversation or evidence changed since this candidate was prepared. Refresh to view the latest state.",
    zh: "来源对话或证据自提案生成后已发生变化，请刷新查看最新状态。",
  },
  revision_conflict: {
    en: "Another update landed first and advanced the revision. Refresh to load the latest version without overwriting.",
    zh: "已有更新推进了版本号，请先刷新最新状态以免覆盖。",
  },
  plugin_conflict: {
    en: "One or more plugin components already exist in the workspace. Choose how to adjudicate each conflicting component before installing.",
    zh: "工作区已存在同名插件组件，请先对冲突组件逐项选择保留或替换后再安装。",
  },
};

export function ErrorNote({ error, conversation, onRecovered }: { error: unknown; conversation?: string; onRecovered?: (switched: ModelChoice) => void }) {
  if (!error) return null;
  if (error instanceof ApiError && error.code === "sign_in") {
    return <SignInErrorBanner {...(conversation ? { conversation } : {})} {...(onRecovered ? { onRecovered } : {})} />;
  }
  if (error instanceof ApiError && error.status === 409) {
    const hint = CONFLICT_HINTS[error.code];
    const localized = error.message ? localizeRuntimeNote(error.message) : "";
    const hintText = hint ? (locale === "zh" ? hint.zh : hint.en) : localized;
    return (
      <div className="error stack" role="alert" data-conflict-error={error.code} style={{ gap: 6 }}>
        <span>{hintText}</span>
        {hint && localized && localized !== hintText ? <span className="faint" style={{ fontSize: "0.75rem" }}>{localized}</span> : null}
      </div>
    );
  }
  const rawMessage = error instanceof Error ? error.message : String(error);
  return <div className="error" role="alert">{localizeRuntimeNote(rawMessage)}</div>;
}

/** Load once per key change; `reload` refreshes; `set` replaces the value with one a write returned, without loading
 * again; `patch` applies acknowledged fields while preserving unrelated late-read records. A query (`get`, `call`) shows what it last returned at once while it is read again, so returning to a page
 * does not start from empty. */
export function useLoad<T>(load: (() => Promise<T>) | Query<T>, keys: unknown[]): { value?: T; error?: unknown; loading: boolean; reload(): void; set(value: T): void; patch(update: (value: T) => T): void } {
  const query = typeof load === "function" ? undefined : load;
  const scope = useMemo(() => ({}), [query?.key, ...keys]);
  const [state, setState] = useState<{ scope: object; value?: T; error?: unknown; loading: boolean }>(() => ({ scope, value: query ? peek(query) : undefined, loading: true }));
  const pending = useRef<{ scope: object; cancel(): void } | undefined>(undefined);
  const [tick, setTick] = useState(0);
  const queryKey = query?.key;
  useEffect(() => {
    const refresh = (event: Event) => {
      const detail = (event as CustomEvent<{ domain?: string }>).detail;
      if (detail?.domain && !domainAffectedBy(queryKey, detail.domain)) return;
      setTick((value) => value + 1);
    };
    const onOnline = () => setTick((value) => value + 1);
    window.addEventListener(CHANGED, refresh);
    window.addEventListener("online", onOnline);
    return () => { window.removeEventListener(CHANGED, refresh); window.removeEventListener("online", onOnline); };
  }, [queryKey]);
  useEffect(() => {
    let live = true;
    const reading = { scope, cancel: () => { live = false; } };
    pending.current = reading;
    // Keep content during a same-object refresh; a different object never borrows this one's content or errors.
    setState((previous) => ({ scope, value: query ? peek(query) : previous.scope === scope ? previous.value : undefined, error: previous.scope === scope ? previous.error : undefined, loading: true }));
    (query ? fetchQuery({ ...query, maxAge: tick ? undefined : query.maxAge }) : (load as () => Promise<T>)()).then(
      (value) => live && setState({ scope, value, loading: false }),
      (error: unknown) => live && setState((previous) => previous.scope === scope ? { ...previous, error, loading: false } : previous),
    );
    return () => {
      live = false;
      if (pending.current === reading) pending.current = undefined;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scope, tick]);
  const current = state.scope === scope ? state : { value: query ? peek(query) : undefined, loading: true, error: undefined };
  return {
    value: current.value, error: current.error, loading: current.loading,
    reload: () => setTick((value) => value + 1),
    set: (value: T) => {
      if (query) keep(query, value);
      if (pending.current?.scope === scope) pending.current.cancel();
      setState((previous) => previous.scope === scope ? { scope, value, loading: false } : previous);
    },
    patch: (update: (value: T) => T) => {
      if (query) patchQuery(query, update);
      // A field acknowledgement must not discard unrelated records returned by an already pending read.
      setState((previous) => previous.scope === scope && previous.value !== undefined ? { ...previous, value: update(previous.value) } : previous);
    },
  };
}

export { headline } from "./headline.ts";
/** A moment as people read it: today and yesterday by name with the time, other days by date, the year only when it is
 * not this one. */
/** A moment as people say it; `inline` for inside a sentence ("adopted yesterday 14:42"). */
export const when = (seconds: number, inline = false) => {
  const date = new Date(seconds > 1e12 ? seconds : seconds * 1000);
  const now = new Date();
  const time = date.toLocaleTimeString(localeTag, { hour: "2-digit", minute: "2-digit", hour12: false });
  const days = Math.round((new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime() - new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime()) / 86_400_000);
  if (days === 0) return `${inline ? common.when.todayInline : common.when.today} ${time}`;
  if (days === 1) return `${inline ? common.when.yesterdayInline : common.when.yesterday} ${time}`;
  const day = date.toLocaleDateString(localeTag, { month: "short", day: "numeric", ...(date.getFullYear() === now.getFullYear() ? {} : { year: "numeric" }) });
  return date.getFullYear() === now.getFullYear() ? common.when.dayAndTime(day, time) : day;
};
/** A count with its noun, singular for one. */
export const count = (value: number, noun: string, plural = `${noun}s`) => `${value} ${value === 1 ? noun : plural}`;

/** What makes a row or card that opens something behave as a button: reachable with Tab, opened with Enter or Space. */
export function clickable(open: () => void) {
  return {
    role: "button" as const,
    tabIndex: 0,
    onClick: open,
    onKeyDown: (event: { key: string; preventDefault(): void; target: EventTarget; currentTarget: EventTarget }) => {
      if ((event.key === "Enter" || event.key === " ") && event.target === event.currentTarget) {
        event.preventDefault();
        open();
      }
    },
  };
}

/** The user's conversations by id, archived ones included: for naming where a piece of work was started. */
export function useConversations(): Map<string, ConversationSummary> {
  const active = useLoad(get<{ conversations: ConversationSummary[] }>("/api/conversations"), []);
  const archived = useLoad(get<{ conversations: ConversationSummary[] }>("/api/conversations?archived=1"), []);
  return new Map([...(active.value?.conversations ?? []), ...(archived.value?.conversations ?? [])].map((item) => [item.id, item]));
}
