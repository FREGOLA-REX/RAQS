// The toast that says what just changed, with Undo when it can be taken back; ⌘Z (Ctrl+Z) takes back the latest change
// when the keys are not typing into a field (§194.5). Base UI renders and times it (§235).
import { Toast } from "@base-ui/react/toast";
import { useEffect } from "react";
import { canUndo, toasts, undo, undoable } from "./changes.ts";
import { common } from "../i18n/common.ts";
import { ui } from "../i18n/ui.ts";

const typing = (target: EventTarget | null) => target instanceof HTMLElement && (target.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName));

export function ChangeToast() {
  useEffect(() => {
    const keys = (event: KeyboardEvent) => {
      if (!(event.metaKey || event.ctrlKey) || event.shiftKey || event.altKey || event.key.toLowerCase() !== "z" || typing(event.target) || !canUndo()) return;
      event.preventDefault();
      void undo();
    };
    window.addEventListener("keydown", keys);
    return () => window.removeEventListener("keydown", keys);
  }, []);
  return (
    <Toast.Provider toastManager={toasts} limit={1}>
      <Toast.Portal>
        <Toast.Viewport className="toast-viewport">
          <Shown />
        </Toast.Viewport>
      </Toast.Portal>
    </Toast.Provider>
  );
}

function Shown() {
  const { toasts: list } = Toast.useToastManager<{ change: number }>();
  return list.map((toast) => {
    const change = undoable(toast.data?.change);
    return (
      <Toast.Root key={toast.id} toast={toast} className="toast">
        <Toast.Title className="toast-text">{toast.title}</Toast.Title>
        {change ? <button className="link-button" title={ui.changes.undoHint} onClick={() => void undo(change)}>{common.actions.undo}</button> : null}
      </Toast.Root>
    );
  });
}
