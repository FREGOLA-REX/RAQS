// A pin's acknowledged state and feedback, shared by the existing output and factor endpoints.
import { useEffect, useMemo } from "react";
import { request } from "../api.ts";
import { Icon } from "./icons.tsx";
import { ErrorNote } from "./kit.tsx";
import { useViewState } from "./viewState.ts";
import { ui } from "../i18n/ui.ts";

export function PinButton({ id, kind = "output", pinned, onChange, small = true }: { id: string; kind?: "output" | "factor"; pinned: boolean; onChange(pinned: boolean): void; small?: boolean }) {
  const path = `/api/${kind === "factor" ? "factors" : "outputs"}/${id}/pin`;
  const [view, setView] = useViewState<{ pending?: boolean; confirmed?: boolean; error?: unknown }>(`pin:${path}`, () => ({}));
  const lock = useMemo(() => ({ pending: false }), [path]);
  const value = view.confirmed ?? pinned;
  useEffect(() => {
    if (view.confirmed === pinned) setView((previous) => previous.confirmed === pinned ? { ...previous, confirmed: undefined } : previous);
  }, [pinned, view.confirmed]);
  const toggle = async () => {
    if (view.pending || lock.pending) return;
    lock.pending = true;
    setView((previous) => ({ ...previous, pending: true, error: undefined }));
    try {
      const receipt = await request<{ pinned: boolean }>("POST", path, { pinned: !value });
      setView({ confirmed: receipt.pinned });
      onChange(receipt.pinned);
    } catch (error) {
      setView((previous) => ({ ...previous, pending: false, error }));
    } finally {
      lock.pending = false;
    }
  };
  return (
    <div className="pin-control" onClick={(event) => event.stopPropagation()}>
      <button className={`button quiet${small ? " small" : ""}${value ? " pressed" : ""}`} aria-pressed={value} disabled={view.pending} title={value ? ui.pin.unpin : kind === "factor" ? ui.pin.factorHint : ui.pin.outputHint} onClick={() => void toggle()}>
        <Icon name="pin" size={13} /> {view.pending ? ui.pin.saving : value ? ui.pin.pinned : ui.pin.pin}
      </button>
      <ErrorNote error={view.error} />
    </div>
  );
}
