// The host writes the copy; this view keeps one user action and its exact returned address.
import { useEffect, useMemo } from "react";
import { request } from "../api.ts";
import { useNavigator } from "../router.ts";
import { ErrorNote } from "./kit.tsx";
import { useViewState } from "./viewState.ts";
import { ui } from "../i18n/ui.ts";

type Source = { file: string } | { output: string };
type CopyView = { pending?: boolean; path?: string; error?: unknown };

export function LibraryCopy({ source, disabled = false, className = "button secondary small" }: { source: Source; disabled?: boolean; className?: string }) {
  const go = useNavigator();
  const identity = "file" in source ? `file:${source.file}` : `output:${source.output}`;
  const [view, setView] = useViewState<CopyView>(`library-copy:${identity}`, () => ({}));
  const lock = useMemo(() => ({ pending: false }), [identity]);
  const address = location.pathname + location.search;
  const intent = useMemo(() => ({ active: true }), [identity, address]);
  useEffect(() => { intent.active = true; return () => { intent.active = false; }; }, [intent]);
  const open = (path: string) => go({ page: "note", params: { path } });
  const copy = async () => {
    if (disabled || view.pending || lock.pending) return;
    if (view.path) { open(view.path); return; }
    lock.pending = true;
    setView({ pending: true });
    try {
      const copied = "file" in source
        ? await request<{ path: string }>("POST", "/api/files/library", { path: source.file })
        : await request<{ path: string }>("POST", `/api/outputs/${source.output}/library`);
      setView({ path: copied.path });
      if (intent.active && location.pathname + location.search === address) open(copied.path);
    } catch (error) {
      setView({ error });
    } finally {
      lock.pending = false;
    }
  };
  return <div className="library-copy" onClick={(event) => event.stopPropagation()}>
    <button className={className} disabled={disabled || view.pending} onClick={() => void copy()} title={ui.libraryCopy.hint}>
      {view.pending ? ui.libraryCopy.adding : view.path ? ui.libraryCopy.openCopy : ui.libraryCopy.add}
    </button>
    {view.path ? <span className="faint" role="status">{ui.libraryCopy.added}</span> : null}
    <ErrorNote error={view.error} />
  </div>;
}
