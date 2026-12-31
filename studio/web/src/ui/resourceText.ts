// One bounded resource reader. View state holds cursors; text remains in the existing immutable-query cache.
import { call, peek } from "../api.ts";
import { useLoad } from "./kit.tsx";
import { useViewState } from "./viewState.ts";

export type ResourceTextPart = {
  evidence_ref: string;
  resource: { id: string; revision: string; ref: string; title: string; outline?: { source: string; pages: number } };
  section: string;
  kind: string;
  title: string;
  pages: [number, number];
  text: string;
  offset: number;
  total_chars: number;
  next_offset: number | null;
  representation: string;
};

export function useResourceText({ id, revision, section, start = 0, end, scope }: { id: string; revision: string; section: string; start?: number; end?: number; scope: string }) {
  const [view, setView] = useViewState<{ offsets: number[] }>(`resource-text:${scope}:${id}@${revision}:${section}:${start}:${end ?? "end"}`, () => ({ offsets: [start] }));
  const offset = view.offsets.at(-1)!;
  const query = (at: number) => call<ResourceTextPart>("resource.read", { resource_id: id, revision, section, offset: at, limit: Math.min(12000, end === undefined ? 12000 : Math.max(1, end - at)) });
  const read = useLoad(query(offset), [id, revision, section, offset, end]);
  const parts: ResourceTextPart[] = [];
  for (const at of view.offsets) {
    const part = peek(query(at));
    if (!part) break;
    parts.push(part);
  }
  const last = parts.at(-1);
  const next = last?.next_offset != null && (end === undefined || last.next_offset < end) ? last.next_offset : null;
  return {
    text: parts.map((part) => part.text).join(""),
    first: parts[0], last,
    loading: read.loading, error: read.error, reload: read.reload,
    next,
    more: () => {
      if (read.loading || read.error || next === null) return;
      setView((previous) => previous.offsets.includes(next) ? previous : { offsets: [...previous.offsets, next] });
    },
  };
}
