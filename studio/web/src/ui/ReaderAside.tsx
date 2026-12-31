// A reader's side column (platform design §131 addendum): what a document carries beside its text, such as an Artifact's
// sources, a material's contents or a note's versions. Its page renders it where it always has. A project's reading
// canvas hosts it in a panel of its own beside the text, opened by a button that names what it holds; the reader still
// owns the content, so there is never a second copy of it.
import { createContext, type ReactNode, useContext, useLayoutEffect } from "react";
import { createPortal } from "react-dom";

/** What a side column holds, as the reading layout keeps whether it is open (§239): fixed in every language. The values
 * are the English names layouts stored before the UI spoke Chinese, so those stay valid. */
export type AsideKey = "Versions" | "Sources" | "Outline" | "Attachments" | "Contents";
export type AsideClaim = { key: AsideKey; label: string; defaultOpen: boolean };
type Host = { element: HTMLElement | null; claim(aside: AsideClaim): () => void };

export const AsideHost = createContext<Host | null>(null);

export function ReaderAside({ asideKey, label, defaultOpen = true, children }: { asideKey: AsideKey; label: string; defaultOpen?: boolean; children: ReactNode }) {
  const host = useContext(AsideHost);
  useLayoutEffect(() => host?.claim({ key: asideKey, label, defaultOpen }), [host, asideKey, label, defaultOpen]);
  if (!host) return <>{children}</>;
  return host.element ? createPortal(children, host.element) : null;
}

/** Whether this reader's side column is hosted beside it, so its page lays the text out on its own. */
export const useAsideHosted = () => useContext(AsideHost) !== null;
