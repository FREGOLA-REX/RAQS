// Collapsible, syntax-colored JSON tree viewer (Portage-inspired, adapted for RAQS Light & Dark modes).
import { useState } from "react";
import { assets } from "../i18n/assets.ts";

const copy = assets.viewer;

const DEFAULT_OPEN_DEPTH = 2;
const PAGE_SIZE = 200;

function JsonLeaf({ value }: { value: unknown }) {
  if (value === null) return <span className="j-null">null</span>;
  if (typeof value === "string") return <span className="j-string">"{value}"</span>;
  if (typeof value === "number") return <span className="j-number">{String(value)}</span>;
  if (typeof value === "boolean") return <span className="j-bool">{String(value)}</span>;
  return <span>{String(value)}</span>;
}

function JsonNode({ name, value, depth, expandAll }: { name: string | null; value: unknown; depth: number; expandAll: boolean | null }) {
  const label =
    name === null ? null : (
      <>
        <span className="j-key">{name}</span>
        <span className="j-colon">: </span>
      </>
    );

  if (value === null || typeof value !== "object") {
    return (
      <div className="j-row">
        {label}
        <JsonLeaf value={value} />
      </div>
    );
  }

  const isArr = Array.isArray(value);
  const entries: [string, unknown][] = isArr ? value.map((v, i) => [String(i), v]) : Object.entries(value as Record<string, unknown>);
  const [openBracket, closeBracket] = isArr ? ["[", "]"] : ["{", "}"];

  if (!entries.length) {
    return (
      <div className="j-row">
        {label}
        <span className="j-punct">
          {openBracket}
          {closeBracket}
        </span>
      </div>
    );
  }

  const defaultOpen = expandAll !== null ? expandAll : depth < DEFAULT_OPEN_DEPTH;
  const shown = entries.slice(0, PAGE_SIZE);
  const count = isArr ? copy.items(entries.length) : copy.keys(entries.length);

  return (
    <details className="j-node" open={defaultOpen}>
      <summary>
        {label}
        <span className="j-punct">{openBracket}</span>
        <span className="j-count">{count}</span>
        <span className="j-punct j-tail">{closeBracket}</span>
      </summary>
      <div className="j-children">
        {shown.map(([k, v]) => (
          <JsonNode key={k} name={k} value={v} depth={depth + 1} expandAll={expandAll} />
        ))}
        {entries.length > PAGE_SIZE ? <div className="j-row j-more">{copy.more(entries.length - PAGE_SIZE)}</div> : null}
      </div>
      <div className="j-punct j-close">{closeBracket}</div>
    </details>
  );
}

export function JsonTree({ value }: { value: unknown }) {
  const [expandAll, setExpandAll] = useState<boolean | null>(null);
  const [rev, setRev] = useState(0);
  return (
    <div className="json-tree-wrap">
      <div className="json-tree-toolbar">
        <button type="button" className="viewer-chip-btn" onClick={() => { setExpandAll(true); setRev((r) => r + 1); }}>
          {copy.expandAll}
        </button>
        <button type="button" className="viewer-chip-btn" onClick={() => { setExpandAll(false); setRev((r) => r + 1); }}>
          {copy.collapse}
        </button>
      </div>
      <div className="json-tree" key={rev}>
        <JsonNode name={null} value={value} depth={0} expandAll={expandAll} />
      </div>
    </div>
  );
}
