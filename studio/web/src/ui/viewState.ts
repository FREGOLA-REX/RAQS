// Unsaved browser view state, bounded by LRU (<= 256 entries) for this page's lifetime (DTS-R-UX-10).
// Never a resource or backend cache.
import { type Dispatch, type SetStateAction, useCallback, useSyncExternalStore } from "react";

type ViewKey = string | object;
export const MAX_VIEW_STATE_ENTRIES = 256;

const values = new Map<ViewKey, unknown>();
const listeners = new Map<ViewKey, Set<() => void>>();

function touchAndEvict(key: ViewKey, value: unknown): void {
  if (values.has(key)) values.delete(key);
  values.set(key, value);
  if (values.size <= MAX_VIEW_STATE_ENTRIES) return;
  for (const candidate of values.keys()) {
    if (values.size <= MAX_VIEW_STATE_ENTRIES) break;
    if (candidate === key || (listeners.get(candidate)?.size ?? 0) > 0) continue;
    values.delete(candidate);
  }
  while (values.size > MAX_VIEW_STATE_ENTRIES) {
    const oldest = values.keys().next().value as ViewKey | undefined;
    if (oldest === undefined || oldest === key) break;
    values.delete(oldest);
  }
}

/** Current bounded view-state cache size (for diagnostics & tests). */
export function viewStateSize(): number {
  return values.size;
}

/** An explicit reading action may reveal an existing view before locating its content. */
export function setViewState<T>(key: ViewKey, value: T): void {
  if (values.has(key) && Object.is(values.get(key), value)) {
    touchAndEvict(key, value);
    return;
  }
  touchAndEvict(key, value);
  for (const listener of listeners.get(key) ?? []) listener();
}

export function useViewState<T>(key: ViewKey, initial: () => T): [T, Dispatch<SetStateAction<T>>] {
  const read = useCallback((): T => {
    if (!values.has(key)) touchAndEvict(key, initial());
    return values.get(key) as T;
    // Like useState's initializer, this runs once for each identity, not on every render.
  }, [key]);
  const subscribe = useCallback((listener: () => void) => {
    const group = listeners.get(key) ?? new Set<() => void>();
    listeners.set(key, group);
    group.add(listener);
    return () => { group.delete(listener); if (!group.size) listeners.delete(key); };
  }, [key]);
  const write = useCallback<Dispatch<SetStateAction<T>>>((change) => {
    const previous = read();
    const next = typeof change === "function" ? (change as (value: T) => T)(previous) : change;
    setViewState(key, next);
  }, [key, read]);
  return [useSyncExternalStore(subscribe, read), write];
}
