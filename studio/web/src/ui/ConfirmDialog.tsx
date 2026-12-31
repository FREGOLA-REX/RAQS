// Accessible, themed confirmation & prompt dialogs powered by @base-ui/react/dialog (DTS-R-UX-11).
// Replaces all 21 native browser window.confirm / window.alert / window.prompt calls with keyboard-accessible
// Esc-dismissable dialogs that trap focus and restore focus to the triggering element on close.

import { Dialog } from "@base-ui/react/dialog";
import { useEffect, useRef, useState } from "react";
import { common } from "../i18n/common.ts";
import { isImeComposing } from "./ime.ts";

type PendingDialog =
  | {
      kind: "confirm";
      message: string;
      title?: string;
      confirmLabel?: string;
      cancelLabel?: string;
      danger?: boolean;
      resolve: (value: boolean) => void;
    }
  | {
      kind: "prompt";
      message: string;
      defaultValue: string;
      title?: string;
      confirmLabel?: string;
      cancelLabel?: string;
      resolve: (value: string | null) => void;
    };

let listener: ((next: PendingDialog | null) => void) | null = null;
let queue: PendingDialog[] = [];
let active: PendingDialog | null = null;

function pump(): void {
  if (!active && queue.length) {
    active = queue.shift()!;
    listener?.(active);
  }
}

function finishCurrent(): void {
  active = null;
  listener?.(null);
  pump();
}

/** Open a themed confirmation modal and resolve to `true` (confirmed) or `false` (cancelled/Esc). */
export function confirmDialog(
  message: string,
  options: { title?: string; confirmLabel?: string; cancelLabel?: string; danger?: boolean } = {},
): Promise<boolean> {
  if (typeof document === "undefined") return Promise.resolve(false);
  return new Promise<boolean>((resolve) => {
    queue.push({ kind: "confirm", message, ...options, resolve });
    pump();
  });
}

/** Open a themed text-input prompt modal and resolve to the entered string or `null` (cancelled/Esc). */
export function promptDialog(
  message: string,
  defaultValue = "",
  options: { title?: string; confirmLabel?: string; cancelLabel?: string } = {},
): Promise<string | null> {
  if (typeof document === "undefined") return Promise.resolve(null);
  return new Promise<string | null>((resolve) => {
    queue.push({ kind: "prompt", message, defaultValue, ...options, resolve });
    pump();
  });
}

/** Mounted once in App shell to render all queued confirm/prompt dialogs with focus restoration. */
export function ConfirmDialogHost() {
  const [current, setCurrent] = useState<PendingDialog | null>(() => active);
  const [inputValue, setInputValue] = useState("");
  const returnFocusTo = useRef<HTMLElement | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const confirmBtnRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    listener = (next) => {
      if (next) {
        returnFocusTo.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
        setInputValue(next.kind === "prompt" ? next.defaultValue : "");
      }
      setCurrent(next);
    };
    pump();
    return () => {
      listener = null;
    };
  }, []);

  useEffect(() => {
    if (!current) return;
    const timer = requestAnimationFrame(() => {
      if (current.kind === "prompt") {
        inputRef.current?.focus();
        inputRef.current?.select();
      } else {
        confirmBtnRef.current?.focus();
      }
    });
    return () => cancelAnimationFrame(timer);
  }, [current]);

  const restoreFocus = () => {
    const target = returnFocusTo.current;
    returnFocusTo.current = null;
    if (target && target.isConnected) {
      requestAnimationFrame(() => target.focus());
    }
  };

  const handleCancel = () => {
    if (!current) return;
    const item = current;
    finishCurrent();
    if (item.kind === "confirm") item.resolve(false);
    else item.resolve(null);
    restoreFocus();
  };

  const handleConfirm = () => {
    if (!current) return;
    const item = current;
    const value = inputValue;
    finishCurrent();
    if (item.kind === "confirm") item.resolve(true);
    else item.resolve(value);
    restoreFocus();
  };

  return (
    <Dialog.Root
      open={Boolean(current)}
      onOpenChange={(open) => {
        if (!open) handleCancel();
      }}
    >
      <Dialog.Portal>
        <Dialog.Backdrop className="raqs-dialog-backdrop" />
        <Dialog.Popup className="raqs-dialog-popup" role="alertdialog" aria-modal="true">
          {current ? (
            <div className="stack" style={{ gap: 14 }}>
              <Dialog.Title className="raqs-dialog-title">
                {current.title ?? (current.kind === "prompt" ? common.actions.save : common.actions.confirm)}
              </Dialog.Title>
              <Dialog.Description className="raqs-dialog-body">{current.message}</Dialog.Description>
              {current.kind === "prompt" ? (
                <input
                  ref={inputRef}
                  className="input"
                  value={inputValue}
                  onChange={(e) => setInputValue(e.target.value)}
                  onKeyDown={(e) => {
                    if (isImeComposing(e)) return;
                    if (e.key === "Enter") {
                      e.preventDefault();
                      handleConfirm();
                    }
                  }}
                />
              ) : null}
              <div className="row end" style={{ gap: 8 }}>
                <button type="button" className="button secondary small" onClick={handleCancel}>
                  {current.cancelLabel ?? common.actions.cancel}
                </button>
                <button
                  ref={confirmBtnRef}
                  type="button"
                  className={`button small${current.kind === "confirm" && current.danger !== false ? " danger" : ""}`}
                  onClick={handleConfirm}
                >
                  {current.confirmLabel ?? (current.kind === "prompt" ? common.actions.save : common.actions.confirm)}
                </button>
              </div>
            </div>
          ) : null}
        </Dialog.Popup>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
