// The getting-started guide (platform design §236): the list on Home, the card that puts a spotlight on the real
// control, and Settings' way to bring the list back. Steps, progress and placement are in guide.ts.

import { createContext, type ReactNode, useCallback, useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { type ConversationSummary, get, type Provider } from "../api.ts";
import { navigate, useRoute } from "../router.ts";
import { Icon } from "./icons.tsx";
import { Card, useLoad } from "./kit.tsx";
import { untouched } from "./recentConversations.ts";
import { type AuthStatus, type Box, GUIDE_KEY, type GuideMemory, isModelReady, markOnArrival, nextStep, opensByItself, placeCard, progress, readGuide, type Signals, type Size, stepAfter, type StepId, type StepRow, STEPS } from "./guide.ts";
import "./guide.css";
import { guide as copy } from "../i18n/guide.ts";
import { common } from "../i18n/common.ts";

/** `acted`: the step's action was already done when the step opened (a replay), so it does not move the tour on.
 * `away`: the viewer left the card's page; the card hides until the step completes or AWAY_MS passes. */
type Showing = { step: number; mark: number; path: string; acted: boolean; away?: boolean };
type GuideApi = { memory: GuideMemory; rows: StepRow[]; show(step: number, mark?: number): void; setHidden(hidden: boolean): void };

const GuideContext = createContext<GuideApi | null>(null);
export const useGuide = () => useContext(GuideContext);

/** How long a mark waits for its control to appear (a page loading its code and data) before it says what is missing. */
const FIND_MS = 3000;
/** Room between the control and the spotlight's edge. */
const SPOT_PAD = 6;
/** How long the tour waits, after the viewer leaves the card's page, for the step to complete before it ends. */
const AWAY_MS = 5000;
/** How often the accounts are read while the tour waits on Settings for a sign-in. */
const SIGN_IN_POLL_MS = 2500;
/** A first visit to an empty workspace: Home settles before the tour opens. */
const OPEN_AFTER_MS = 700;

function remembered(): GuideMemory {
  try {
    return readGuide(localStorage.getItem(GUIDE_KEY));
  } catch {
    return readGuide(null);
  }
}

export function GuideProvider({ conversations, projects, children }: { conversations: ConversationSummary[]; projects: readonly unknown[]; children: ReactNode }) {
  const route = useRoute();
  // Read again on arriving at Home or Settings, where an account may just have been signed in to.
  const auth = useLoad(get<AuthStatus & { providers: Provider[] }>("/api/auth"), [route.page === "home" || route.page === "settings" ? route.page : "elsewhere"]);
  const [memory, setMemory] = useState(remembered);
  const [showing, setShowing] = useState<Showing>();
  const opener = useRef<Element | null>(null);
  useEffect(() => {
    try {
      localStorage.setItem(GUIDE_KEY, JSON.stringify(memory));
    } catch {
      // Storage may be unavailable; the guide still works for this visit.
    }
  }, [memory]);

  const latest = conversations.find((conversation) => !conversation.archived && !untouched(conversation));
  const signals: Signals = { model: isModelReady(auth.value), ask: Boolean(latest), project: projects.length > 0 };
  const rows = progress(signals, memory.seen);
  const signalsNow = useRef(signals);
  signalsNow.current = signals;

  /** Open a step's mark. A step opened from its start skips a mark that points at a link to the page the viewer is
   * already on; Back (`exact`) does not. */
  const show = useCallback((step: number, mark = 0, exact = false) => {
    const steps = STEPS[step];
    if (!steps) return;
    const at = exact ? mark : markOnArrival(steps, mark, route.page) ?? mark;
    const target = steps.marks[at];
    if (!target) return;
    const page = target.page === "latest-conversation" ? (latest ? { page: "conversation" as const, params: { id: latest.id } } : undefined) : target.page;
    if (page) navigate(page);
    setMemory((previous) => (previous.started ? previous : { ...previous, started: true }));
    setShowing((previous) => {
      if (!previous) opener.current = document.activeElement;
      const acted = previous?.step === step ? previous.acted : Boolean(signalsNow.current[steps.id]);
      return { step, mark: at, path: location.pathname, acted };
    });
  }, [latest?.id, route.page]);
  const close = useCallback(() => {
    setShowing(undefined);
    const back = opener.current;
    opener.current = null;
    if (back instanceof HTMLElement && back.isConnected) back.focus({ preventScroll: true });
  }, []);
  const setHidden = useCallback((hidden: boolean) => setMemory((previous) => ({ ...previous, hidden })), []);

  // Arriving on another page: by the link the mark pointed at, the step goes on to its next mark there; otherwise the
  // card hides, and the tour ends unless the step is completed on the way (a message sent opens its conversation).
  useEffect(() => {
    if (!showing) return;
    if (location.pathname === showing.path) return showing.away ? setShowing({ ...showing, away: false }) : undefined;
    const step = STEPS[showing.step]!;
    const arrived = markOnArrival(step, showing.mark, route.page);
    if (arrived === undefined) return setShowing({ ...showing, away: true });
    const page = step.marks[arrived]!.page;
    if (page && page !== "latest-conversation") navigate(page, true);
    setShowing({ ...showing, mark: arrived, path: location.pathname, away: false });
  }, [route]);
  useEffect(() => {
    if (!showing?.away) return;
    const timer = setTimeout(() => setShowing(undefined), AWAY_MS);
    return () => clearTimeout(timer);
  }, [showing?.away, showing?.step]);

  // Doing what a step asks (signing in, sending, making a project) moves the tour on by itself.
  const stepId = showing ? STEPS[showing.step]!.id : undefined;
  const actedNow = stepId ? Boolean(signals[stepId]) : false;
  useEffect(() => {
    if (!showing || showing.acted || !actedNow) return;
    const after = stepAfter(progress(signals, [...memory.seen, STEPS[showing.step]!.id]), showing.step);
    if (after === undefined) close();
    else show(after);
  }, [actedNow]);
  // Settings shows a sign-in as it finishes; the guide reads the accounts again while it waits for one.
  const reloadAuth = useRef(auth.reload);
  reloadAuth.current = auth.reload;
  const waitingForSignIn = stepId === "model" && !signals.model;
  useEffect(() => {
    if (!waitingForSignIn) return;
    const timer = setInterval(() => {
      if (document.visibilityState === "visible") reloadAuth.current();
    }, SIGN_IN_POLL_MS);
    return () => clearInterval(timer);
  }, [waitingForSignIn]);

  // A workspace with nothing in it yet opens the tour by itself, once, on Home.
  const listed = useLoad(get<{ conversations: ConversationSummary[] }>("/api/conversations"), []);
  const listedProjects = useLoad(get<{ projects: unknown[] }>("/api/projects"), []);
  const fresh = route.page === "home" && auth.value !== undefined && listed.value !== undefined && listedProjects.value !== undefined
    && opensByItself(memory, { conversations: listed.value.conversations.length, projects: listedProjects.value.projects.length });
  useEffect(() => {
    if (!fresh || showing) return;
    const timer = setTimeout(() => {
      if (hasVisibleErrorAlert()) return;
      const first = nextStep(progress(signalsNow.current, []));
      if (first === undefined) setMemory((previous) => ({ ...previous, started: true }));
      else show(first);
    }, OPEN_AFTER_MS);
    return () => clearTimeout(timer);
  }, [fresh]);
  // A step is seen once its last mark is shown.
  useEffect(() => {
    const step = showing ? STEPS[showing.step] : undefined;
    if (step && showing!.mark === step.marks.length - 1 && !memory.seen.includes(step.id)) setMemory((previous) => ({ ...previous, seen: [...previous.seen, step.id] }));
  }, [showing?.step, showing?.mark]);

  const api = useMemo<GuideApi>(() => ({ memory, rows, show, setHidden }), [memory, JSON.stringify(rows), show, setHidden]);
  let coach: ReactNode = null;
  if (showing && !showing.away) {
    const step = STEPS[showing.step]!;
    const lastMark = showing.mark === step.marks.length - 1;
    const after = lastMark ? stepAfter(progress(signals, [...memory.seen, step.id]), showing.step) : undefined;
    coach = createPortal(<Coach
      step={showing.step}
      mark={showing.mark}
      nextLabel={!lastMark ? copy.coach.next : after !== undefined ? copy.coach.nextStep : copy.coach.done}
      onBack={showing.mark > 0 ? () => show(showing.step, showing.mark - 1, true) : undefined}
      onNext={() => (!lastMark ? show(showing.step, showing.mark + 1) : after !== undefined ? show(after) : close())}
      onClose={close}
    />, document.body);
  }
  return <GuideContext.Provider value={api}>{children}{coach}</GuideContext.Provider>;
}

const sameBox = (a: Box | undefined, b: Box) => a !== undefined && Math.abs(a.x - b.x) < 0.5 && Math.abs(a.y - b.y) < 0.5 && Math.abs(a.width - b.width) < 0.5 && Math.abs(a.height - b.height) < 0.5;

function visible(element: Element): boolean {
  const rect = element.getBoundingClientRect();
  return rect.width > 0 && rect.height > 0 && getComputedStyle(element).visibility !== "hidden";
}

/** True when any visible error banner or alert is on screen so the onboarding coach never obscures it (RAQS-UX-001b). */
function hasVisibleErrorAlert(): boolean {
  for (const node of document.querySelectorAll('.error, [role="alert"]')) {
    if (!node.closest(".coach") && visible(node)) return true;
  }
  return false;
}

/** The spotlight and its card. The page under it stays live: only the card takes the pointer. */
function Coach({ step, mark, nextLabel, onBack, onNext, onClose }: { step: number; mark: number; nextLabel: string; onBack?: () => void; onNext(): void; onClose(): void }) {
  const marks = STEPS[step]!.marks;
  const current = marks[mark]!;
  const [state, setState] = useState<"finding" | "found" | "missing">("finding");
  const [box, setBox] = useState<Box>();
  const [view, setView] = useState<Size>(() => ({ width: innerWidth, height: innerHeight }));
  const [size, setSize] = useState<Size>({ width: 320, height: 170 });
  const card = useRef<HTMLElement>(null);
  const titleId = useId(), bodyId = useId();

  // Event-driven target tracking (ResizeObserver + scroll/resize + bounded discovery timer): 0 idle 60fps rAF frames (DTS-R-UX-10).
  useEffect(() => {
    const started = performance.now();
    let element: HTMLElement | undefined;
    let frame = 0;
    let scrolled = false;
    let resizeObserver: ResizeObserver | undefined;
    let mutationObserver: MutationObserver | undefined;
    let timeoutId: ReturnType<typeof setTimeout> | undefined;

    const measure = () => {
      frame = 0;
      if (!element?.isConnected || !visible(element)) {
        const found = [...document.querySelectorAll<HTMLElement>(current.target)].filter(visible).at(-1);
        if (found !== element) {
          resizeObserver?.disconnect();
          element = found;
          if (element && typeof ResizeObserver !== "undefined") {
            resizeObserver = new ResizeObserver(schedule);
            resizeObserver.observe(element);
          }
        }
      }
      if (element) {
        if (timeoutId !== undefined) { clearTimeout(timeoutId); timeoutId = undefined; }
        mutationObserver?.disconnect();
        const rect = element.getBoundingClientRect();
        if (!scrolled) {
          scrolled = true;
          if (rect.top < 0 || rect.bottom > innerHeight) {
            element.scrollIntoView({ block: "center", behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
          }
        }
        const next = { x: rect.x, y: rect.y, width: rect.width, height: rect.height };
        setBox((previous) => (sameBox(previous, next) ? previous : next));
        setState("found");
      } else if (performance.now() - started > FIND_MS) {
        mutationObserver?.disconnect();
        setBox(undefined);
        setState("missing");
      } else {
        setState("finding");
      }
      setView((previous) => (previous.width === innerWidth && previous.height === innerHeight ? previous : { width: innerWidth, height: innerHeight }));
    };

    const schedule = () => {
      if (frame) return;
      frame = requestAnimationFrame(measure);
    };

    measure();
    if (!element) {
      mutationObserver = new MutationObserver(schedule);
      mutationObserver.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ["class", "style", "hidden", "data-guide"] });
      timeoutId = setTimeout(measure, FIND_MS + 20);
    }
    window.addEventListener("resize", schedule, { passive: true });
    window.addEventListener("scroll", schedule, { passive: true, capture: true });
    return () => {
      if (frame) cancelAnimationFrame(frame);
      if (timeoutId !== undefined) clearTimeout(timeoutId);
      resizeObserver?.disconnect();
      mutationObserver?.disconnect();
      window.removeEventListener("resize", schedule);
      window.removeEventListener("scroll", schedule, true);
    };
  }, [current.target, step, mark]);

  useLayoutEffect(() => {
    const element = card.current;
    if (element && (element.offsetWidth !== size.width || element.offsetHeight !== size.height)) setSize({ width: element.offsetWidth, height: element.offsetHeight });
  });
  const shown = state !== "finding";
  useEffect(() => {
    if (shown) card.current?.focus({ preventScroll: true });
  }, [shown, step, mark]);
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !event.defaultPrevented) onClose();
    };
    addEventListener("keydown", onKey);
    return () => removeEventListener("keydown", onKey);
  }, [onClose]);

  // Dismiss the floating onboarding card immediately whenever an error banner/alert surfaces (RAQS-UX-001b).
  useEffect(() => {
    if (hasVisibleErrorAlert()) {
      onClose();
      return;
    }
    const observer = new MutationObserver(() => {
      if (hasVisibleErrorAlert()) onClose();
    });
    observer.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ["class", "style", "hidden", "role"] });
    return () => observer.disconnect();
  }, [onClose]);

  const spot = state === "found" && box ? { x: box.x - SPOT_PAD, y: box.y - SPOT_PAD, width: box.width + SPOT_PAD * 2, height: box.height + SPOT_PAD * 2 } : undefined;
  const place = placeCard(spot, size, view, current.prefer);
  return (
    <div className="coach" data-state={state}>
      {spot ? <div className="coach-spot" style={{ transform: `translate(${spot.x}px, ${spot.y}px)`, width: spot.width, height: spot.height }} /> : <div className="coach-dim" />}
      <section ref={card} className="coach-card" data-side={place.side} role="dialog" aria-modal="false" aria-labelledby={titleId} aria-describedby={bodyId} tabIndex={-1} style={{ transform: `translate(${place.x}px, ${place.y}px)` }}>
        <div className="coach-top">
          <span className="coach-step">{copy.coach.step(step + 1, STEPS.length)}</span>
          {marks.length > 1 ? <span className="coach-parts" role="img" aria-label={copy.coach.part(mark + 1, marks.length)}>{marks.map((_, index) => <span key={index} className={index === mark ? "on" : undefined} />)}</span> : null}
          <button type="button" className="icon-button coach-close" aria-label={copy.coach.close} title={copy.coach.closeHint} onClick={onClose}><Icon name="close" size={14} /></button>
        </div>
        <h2 id={titleId} className="coach-title">{current.title}</h2>
        <p id={bodyId} className="coach-body">{state === "missing" && current.missing ? current.missing : current.body}</p>
        <div className="coach-actions">
          {onBack ? <button type="button" className="button quiet small" onClick={onBack}>{copy.coach.back}</button> : null}
          <button type="button" className="button small" onClick={onNext}>{nextLabel}</button>
        </div>
      </section>
    </div>
  );
}

const DONE_WORD: Record<StepId, string> = copy.doneWord;

/** Home's list of the five steps, until every step is done and the closing row is closed, or the viewer hides it. */
export function GettingStarted() {
  const guide = useGuide();
  if (!guide || guide.memory.hidden) return null;
  const done = guide.rows.filter((row) => row.done).length;
  const first = guide.rows.findIndex((row) => !row.done);
  if (first < 0) {
    return <section className="start-guide start-guide-done" aria-labelledby="start-guide-title">
      <span className="start-guide-check done" aria-hidden="true"><Icon name="check" size={13} /></span>
      <div className="start-guide-copy"><h2 id="start-guide-title" className="start-guide-name">{copy.list.allSet}</h2><p className="start-guide-hint">{copy.list.allSetHint}</p></div>
      <button type="button" className="button quiet small" onClick={() => guide.show(0)}>{copy.list.replay}</button>
      <button type="button" className="button secondary small" onClick={() => guide.setHidden(true)}>{common.actions.close}</button>
    </section>;
  }
  return (
    <section className="start-guide" aria-labelledby="start-guide-title">
      <div className="start-guide-head">
        <h2 id="start-guide-title">{copy.list.title}</h2>
        <span className="start-guide-count">{copy.list.count(done, guide.rows.length)}</span>
        <button type="button" className="icon-button" aria-label={copy.list.hide} title={copy.list.hideHint} onClick={() => guide.setHidden(true)}><Icon name="close" size={14} /></button>
      </div>
      <ol className="start-guide-steps">
        {STEPS.map((step, index) => {
          const isDone = guide.rows[index]!.done;
          return <li key={step.id} className={`start-guide-step${isDone ? " done" : ""}${index === first ? " next" : ""}`}>
            <span className={`start-guide-check${isDone ? " done" : ""}`} aria-hidden="true">{isDone ? <Icon name="check" size={13} /> : index + 1}</span>
            <span className="start-guide-copy">
              <span className="start-guide-name">{step.title}{isDone ? <span className="sr-only">{common.inBrackets(DONE_WORD[step.id])}</span> : null}</span>
              <span className="start-guide-hint">{isDone ? step.doneHint : step.hint}</span>
            </span>
            <button type="button" className={`button small ${index === first ? "" : "quiet"}`} aria-label={copy.list.showLabel(isDone ? copy.list.showAgain : copy.list.showMe, step.title)} onClick={() => guide.show(index)}>{isDone ? copy.list.showAgain : copy.list.showMe}</button>
          </li>;
        })}
      </ol>
    </section>
  );
}

/** Settings: bring the list back to Home. */
export function GuideCard() {
  const guide = useGuide();
  if (!guide) return null;
  return (
    <Card title={copy.card.title}>
      <div className="row between start-guide-settings">
        <span className="faint">{copy.card.note}</span>
        <button type="button" className="button secondary small" onClick={() => { guide.setHidden(false); navigate({ page: "home", params: {} }); }}>{copy.card.show}</button>
      </div>
    </Card>
  );
}
