// Unified Portage-caliber rich document & file viewer: Markdown (+ KaTeX, Shiki, Mermaid, sticky TOC),
// interactive CSV/TSV (filterable/sortable table with numeric bars + ECharts chart), JSON (tree + auto table/chart),
// standalone Mermaid diagrams, and Shiki line-numbered code files — all sharing RAQS Light & Dark tokens.
import { useEffect, useMemo, useState } from "react";
import { formatOf, type Format } from "../../../src/shared/formats.ts";
import { extractHeadings } from "../chat/format.ts";
import { Markdown, MarkdownOutline } from "../chat/Markdown.tsx";
import { isDark, useAppearance } from "../ui/appearance.ts";
import { CopyText } from "../ui/CopyText.tsx";
import { JsonTree } from "../viewer/JsonTree.tsx";
import { codeLangOf, kindBadgeOf, viewerKindOf, type ViewerKind } from "../viewer/kind.ts";
import { InteractiveDataChart, InteractiveDataTable, isChartable, tableFromCsv, tableFromJson } from "../viewer/TabularViewer.tsx";
import { documentBody } from "./content.ts";
import { assets } from "../i18n/assets.ts";
import "../viewer/viewer.css";

const copy = assets.viewer;

type ViewTab = { id: "preview" | "table" | "chart" | "tree" | "diagram" | "source"; label: string };

function SyntaxCodeView({ text, lang }: { text: string; lang: string }) {
  const appearance = useAppearance();
  const [html, setHtml] = useState<string>();

  useEffect(() => {
    let cancelled = false;
    const dark = isDark();
    void import("../viewer/highlight.ts").then(({ highlightCode }) =>
      highlightCode(text, lang, dark).then((rendered) => {
        if (!cancelled) setHtml(rendered);
      }),
    );
    return () => {
      cancelled = true;
    };
  }, [text, lang, appearance]);

  if (!html) {
    return (
      <div className="viewer-code-view">
        <pre className="viewer-code-plain">
          <code>
            {text.replace(/\n$/, "").split("\n").map((line, i) => (
              <span key={i} className="line">
                {line}
                {"\n"}
              </span>
            ))}
          </code>
        </pre>
      </div>
    );
  }
  return <div className="viewer-code-view" dangerouslySetInnerHTML={{ __html: html }} />;
}

function StandaloneDiagram({ source }: { source: string }) {
  const appearance = useAppearance();
  const [state, setState] = useState<{ svg?: string; error?: string }>({});

  useEffect(() => {
    let cancelled = false;
    const dark = isDark();
    void import("../viewer/diagram.ts").then(({ renderMermaidSvg }) =>
      renderMermaidSvg(source, dark).then((res) => {
        if (!cancelled) setState(res);
      }),
    );
    return () => {
      cancelled = true;
    };
  }, [source, appearance]);

  if (state.svg) return <div className="md-diagram" dangerouslySetInnerHTML={{ __html: state.svg }} />;
  if (state.error) {
    return (
      <div className="md-diagram">
        <p className="md-diagram-error">{copy.diagramIssue(state.error)}</p>
        <pre className="md-diagram-source">{source}</pre>
      </div>
    );
  }
  return <div className="md-diagram"><pre className="md-diagram-source">{source}</pre></div>;
}

export function FileContent({
  path,
  text,
  source = true,
  pageTitle,
  showSource = true,
  format = formatOf(path),
  previewRows,
  outline = false,
  compactBar = false,
  hideBadge = false,
  output,
  publication,
  workRefs,
}: {
  path: string;
  text: string;
  source?: boolean;
  pageTitle?: string;
  showSource?: boolean;
  format?: Format;
  previewRows?: number;
  /** Show inline sticky "On this page" outline beside long Markdown documents (turn off when host page renders its own right rail). */
  outline?: boolean;
  compactBar?: boolean;
  /** Hide the kind badge inside `.viewer-bar` when the host header already renders one. */
  hideBadge?: boolean;
  output?: string;
  publication?: string;
  workRefs?: ReadonlySet<string>;
}) {
  const kind: ViewerKind = useMemo(() => viewerKindOf(path, format), [path, format]);
  const badge = useMemo(() => kindBadgeOf(path, format), [path, format]);
  const lang = useMemo(() => codeLangOf(path, format), [path, format]);

  const parsedJson = useMemo(() => {
    if (kind !== "json") return { ok: false as const, value: undefined };
    try {
      return { ok: true as const, value: JSON.parse(text) as unknown };
    } catch {
      return { ok: false as const, value: undefined };
    }
  }, [kind, text]);

  const table = useMemo(() => {
    if (kind === "csv" || kind === "tsv") return tableFromCsv(text, kind);
    if (kind === "json" && parsedJson.ok) return tableFromJson(parsedJson.value);
    return null;
  }, [kind, text, parsedJson]);

  const tabs = useMemo<ViewTab[]>(() => {
    const names = copy.tabs;
    const src: ViewTab[] = showSource ? [{ id: "source", label: names.source }] : [];
    if (kind === "markdown") return [{ id: "preview", label: names.preview }, ...src];
    if (kind === "mermaid") return [{ id: "diagram", label: names.diagram }, ...src];
    if (kind === "csv" || kind === "tsv") {
      return [{ id: "table", label: names.table }, ...(isChartable(table) ? [{ id: "chart" as const, label: names.chart }] : []), ...src];
    }
    if (kind === "json") {
      if (!parsedJson.ok) return [{ id: "source", label: names.source }];
      return [
        { id: "tree", label: names.tree },
        ...(table ? [{ id: "table" as const, label: names.table }] : []),
        ...(isChartable(table) ? [{ id: "chart" as const, label: names.chart }] : []),
        ...src,
      ];
    }
    return [];
  }, [kind, showSource, parsedJson.ok, table]);

  const defaultTab = tabs[0]?.id ?? "source";
  const [activeTab, setActiveTab] = useState<ViewTab["id"]>(defaultTab);
  useEffect(() => {
    setActiveTab(defaultTab);
  }, [path, kind, defaultTab]);

  const shownTab = tabs.some((t) => t.id === activeTab) ? activeTab : defaultTab;
  const mdBody = useMemo(() => (kind === "markdown" ? documentBody(text, pageTitle) : text), [kind, text, pageTitle]);
  const mdHeadings = useMemo(() => (kind === "markdown" && outline ? extractHeadings(mdBody) : []), [kind, outline, mdBody]);
  const label = path.split("/").at(-1) ?? copy.document;

  // Plain Markdown with no toolbar requested (e.g., hosted inside Artifact card which provides its own header tools)
  if (kind === "markdown" && !showSource && !outline) {
    return (
      <div className="viewer-md-doc">
        <Markdown text={mdBody} source={source} {...(output ? { output } : {})} {...(publication ? { publication } : {})} {...(workRefs ? { workRefs } : {})} />
      </div>
    );
  }

  return (
    <div className="viewer-shell">
      {(!compactBar && (!hideBadge || tabs.length > 1 || kind === "code" || kind === "text")) || tabs.length > 1 ? (
        <div className="viewer-bar">
          <div className="viewer-bar-left">
            {!hideBadge ? <span className={`viewer-kind-badge viewer-kind-${kind}`}>{badge.label}</span> : null}
            {tabs.length > 1 ? (
              <div className="viewer-seg" role="tablist" aria-label={copy.viewMode}>
                {tabs.map((tab, idx) => (
                  <button
                    key={tab.id}
                    type="button"
                    role="tab"
                    aria-selected={shownTab === tab.id}
                    tabIndex={shownTab === tab.id ? 0 : -1}
                    onClick={() => setActiveTab(tab.id)}
                    onKeyDown={(e) => {
                      const next = e.key === "ArrowRight" ? (idx + 1) % tabs.length
                        : e.key === "ArrowLeft" ? (idx - 1 + tabs.length) % tabs.length
                          : e.key === "Home" ? 0
                            : e.key === "End" ? tabs.length - 1 : -1;
                      if (next < 0) return;
                      e.preventDefault();
                      setActiveTab(tabs[next]!.id);
                      e.currentTarget.parentElement?.querySelectorAll<HTMLButtonElement>('[role="tab"]')[next]?.focus();
                    }}
                  >
                    {tab.label}
                  </button>
                ))}
              </div>
            ) : null}
          </div>
          {kind === "code" || kind === "text" || shownTab === "source" ? <CopyText text={text} label={copy.copyFile} /> : null}
        </div>
      ) : null}

      {shownTab === "source" || kind === "code" || kind === "text" ? (
        <SyntaxCodeView text={text} lang={kind === "markdown" ? "markdown" : kind === "mermaid" ? "text" : lang} />
      ) : shownTab === "preview" && kind === "markdown" ? (
        <div className={`viewer-md-layout viewer-md-doc${outline && mdHeadings.length >= 3 ? " with-outline" : ""}`}>
          <div style={{ minWidth: 0 }}>
            <Markdown text={mdBody} source={source} {...(output ? { output } : {})} {...(publication ? { publication } : {})} {...(workRefs ? { workRefs } : {})} />
          </div>
          {outline && mdHeadings.length >= 3 ? <MarkdownOutline headings={mdHeadings} /> : null}
        </div>
      ) : shownTab === "diagram" ? (
        <StandaloneDiagram source={text} />
      ) : shownTab === "tree" && parsedJson.ok ? (
        <JsonTree value={parsedJson.value} />
      ) : shownTab === "table" && table ? (
        <InteractiveDataTable table={table} label={label} maxRows={previewRows ?? 1000} />
      ) : shownTab === "chart" && table && isChartable(table) ? (
        <InteractiveDataChart table={table} />
      ) : (
        <SyntaxCodeView text={text} lang={lang} />
      )}
    </div>
  );
}

/** A known Markdown source, with an already-present title shown once and optional Source view switcher. */
export function MarkdownDocument({
  text,
  source = true,
  pageTitle,
  showSource = true,
  outline = false,
  output,
  publication,
  workRefs,
}: {
  text: string;
  source?: boolean;
  pageTitle?: string;
  showSource?: boolean;
  outline?: boolean;
  output?: string;
  publication?: string;
  workRefs?: ReadonlySet<string>;
}) {
  return <FileContent path="document.md" format="markdown" text={text} source={source} pageTitle={pageTitle} showSource={showSource} outline={outline} compactBar {...(output ? { output } : {})} {...(publication ? { publication } : {})} {...(workRefs ? { workRefs } : {})} />;
}
