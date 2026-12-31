// Copy the original authored text. This is a browser action, never an output save or a rewrite.
import { useEffect, useRef, useState } from "react";
import { Icon } from "./icons.tsx";
import { ui } from "../i18n/ui.ts";

export function CopyText({ text, label }: { text: string; label: string }) {
  const [status, setStatus] = useState<"copying" | "copied" | "failed">();
  const attempt = useRef(0);
  useEffect(() => {
    attempt.current++;
    setStatus(undefined);
    return () => { attempt.current++; };
  }, [text]);
  useEffect(() => {
    if (status !== "copied") return;
    const timer = setTimeout(() => setStatus(undefined), 1800);
    return () => clearTimeout(timer);
  }, [status]);
  const copy = async () => {
    const current = ++attempt.current;
    setStatus("copying");
    try {
      if (!navigator.clipboard?.writeText) throw new Error("Clipboard unavailable");
      await navigator.clipboard.writeText(text);
      if (attempt.current === current) setStatus("copied");
    } catch {
      if (attempt.current === current) setStatus("failed");
    }
  };
  return <span className="copy-text">
    <button className="icon-button small" title={status === "copied" ? ui.copyText.copied : label} aria-label={label} disabled={status === "copying"} onClick={() => void copy()}><Icon name={status === "copied" ? "check" : "copy"} size={14} /></button>
    {status ? <span className="copy-feedback" role="status">{status === "copying" ? ui.copyText.copying : status === "copied" ? ui.copyText.copied : ui.copyText.failed}</span> : null}
  </span>;
}
