// URLs for registered pages, in both directions. The agent and the user address pages the same way.

import { createContext, type MouseEvent, useContext, useEffect, useState } from "react";
import { flushSync } from "react-dom";
import { parseRunId } from "../../src/shared/references.ts";
import { parseUrl, urlOf, type PageTarget } from "../../src/shared/pages.ts";

export { parseUrl, urlOf } from "../../src/shared/pages.ts";

const listeners = new Set<() => void>();

/** Client-side Task routes (§231 T2): /tasks, /c/:id/tasks, and /c/:id/tasks/:task?step=... */
export type TaskRoute =
  | { kind: "all-tasks" }
  | { kind: "conversation-tasks"; conversation: string }
  | { kind: "task"; conversation: string; task: string; step?: string };

export function parseTaskRoute(pathname: string, search: string): TaskRoute | undefined {
  const clean = pathname.replace(/\/+$/, "") || "/";
  if (clean === "/tasks") return { kind: "all-tasks" };
  const list = /^\/c\/([^/]+)\/tasks$/.exec(clean);
  if (list) return { kind: "conversation-tasks", conversation: decodeURIComponent(list[1]!) };
  const detail = /^\/c\/([^/]+)\/tasks\/([^/]+)$/.exec(clean);
  if (detail) {
    const step = new URLSearchParams(search).get("step") ?? undefined;
    return { kind: "task", conversation: decodeURIComponent(detail[1]!), task: decodeURIComponent(detail[2]!), ...(step ? { step } : {}) };
  }
  return undefined;
}

export function taskUrl(route: TaskRoute): string {
  if (route.kind === "all-tasks") return "/tasks";
  if (route.kind === "conversation-tasks") return `/c/${encodeURIComponent(route.conversation)}/tasks`;
  const base = `/c/${encodeURIComponent(route.conversation)}/tasks/${encodeURIComponent(route.task)}`;
  return route.step ? `${base}?step=${encodeURIComponent(route.step)}` : base;
}

export function navigatePath(url: string, replace = false): void {
  if (url === location.pathname + location.search + (location.hash ?? "")) return;
  const samePage = url.split("?")[0] === location.pathname;
  history[replace ? "replaceState" : "pushState"](null, "", url);
  moved(() => { for (const listener of listeners) listener(); }, samePage);
}

export function taskLink(route: TaskRoute, replace = false) {
  const href = taskUrl(route);
  return {
    href,
    onClick: (event: MouseEvent<HTMLElement>) => {
      event.stopPropagation();
      if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      event.preventDefault();
      navigatePath(href, replace);
    },
  };
}

export function useTaskRoute(): TaskRoute | undefined {
  const [route, setRoute] = useState(() => parseTaskRoute(location.pathname, location.search));
  useEffect(() => {
    const update = () => setRoute(parseTaskRoute(location.pathname, location.search));
    listeners.add(update);
    window.addEventListener("popstate", update);
    window.addEventListener("hashchange", update);
    return () => {
      listeners.delete(update);
      window.removeEventListener("popstate", update);
      window.removeEventListener("hashchange", update);
    };
  }, []);
  return route;
}

/** Client-side Run route (/runs/:id): resolves a bare run handle to its Study report (?run=) or standalone Evidence. */
export function parseRunRoute(pathname: string): { id: string } | undefined {
  const clean = pathname.replace(/\/+$/, "") || "/";
  if (!clean.startsWith("/runs/")) return undefined;
  const id = parseRunId(clean.slice("/runs/".length));
  return id ? { id } : undefined;
}

export function useRunRoute(): { id: string } | undefined {
  const [route, setRoute] = useState(() => parseRunRoute(location.pathname));
  useEffect(() => {
    const update = () => setRoute(parseRunRoute(location.pathname));
    listeners.add(update);
    window.addEventListener("popstate", update);
    window.addEventListener("hashchange", update);
    return () => {
      listeners.delete(update);
      window.removeEventListener("popstate", update);
      window.removeEventListener("hashchange", update);
    };
  }, []);
  return route;
}

export function navigate(target: PageTarget, replace = false, fragment?: string): void {
  const url = urlOf(target) + (fragment ? `#${encodeURIComponent(fragment)}` : "");
  if (url === location.pathname + location.search + (location.hash ?? "")) return;
  const samePage = urlOf(target).split("?")[0] === location.pathname;
  history[replace ? "replaceState" : "pushState"](null, "", url);
  moved(() => { for (const listener of listeners) listener(); }, samePage);
}

/** A move to another page fades the page across and carries its title to the new one (platform design §165). A change
 * within the same page (a tab, a fragment) and a reader who asks for reduced motion switch at once. */
function moved(apply: () => void, samePage: boolean): void {
  const view = typeof document === "undefined" ? undefined : document as Document & { startViewTransition?: (update: () => void) => { finished: Promise<void> } };
  if (samePage || !view?.startViewTransition || typeof matchMedia !== "function" || matchMedia("(prefers-reduced-motion: reduce)").matches) return apply();
  const root = document.documentElement;
  root.dataset.moving = "";
  view.startViewTransition(() => flushSync(apply)).finished.finally(() => delete root.dataset.moving);
}

/** Where a reader's own navigation goes: the address bar by default; a reading canvas keeps it inside (§131). */
const Navigator = createContext<typeof navigate>(navigate);
export const NavigatorScope = Navigator.Provider;
export const useNavigator = () => useContext(Navigator);

/** Object homes keep native browser links; only an ordinary click uses the existing in-app router. */
export function pageLink(target: PageTarget, replace = false, fragment?: string) {
  return {
    href: urlOf(target) + (fragment ? `#${encodeURIComponent(fragment)}` : ""),
    onClick: (event: MouseEvent<HTMLElement>) => {
      event.stopPropagation();
      if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      event.preventDefault();
      navigate(target, replace, fragment);
    },
  };
}

export function useRoute(): PageTarget {
  const [route, setRoute] = useState(() => parseUrl(location.pathname, location.search));
  useEffect(() => {
    const update = () => setRoute(parseUrl(location.pathname, location.search));
    listeners.add(update);
    window.addEventListener("popstate", update);
    window.addEventListener("hashchange", update);
    return () => {
      listeners.delete(update);
      window.removeEventListener("popstate", update);
      window.removeEventListener("hashchange", update);
    };
  }, []);
  return route;
}
