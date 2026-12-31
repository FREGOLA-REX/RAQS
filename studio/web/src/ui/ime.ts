// Shared IME composition guard (handles standard isComposing AND WebKit/Safari keyCode === 229; DTS-R-UX-11).
import type { KeyboardEvent as ReactKeyboardEvent } from "react";

export function isImeComposing(event: ReactKeyboardEvent<HTMLElement> | KeyboardEvent): boolean {
  const native = "nativeEvent" in event ? event.nativeEvent : event;
  return Boolean(native.isComposing || (native as { keyCode?: number }).keyCode === 229);
}
