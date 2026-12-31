// Markdown for agent prose and documents. Raw HTML and images stay off: model text is data, not markup to trust.
// Lazily enhances KaTeX math, Shiki syntax highlighting, Mermaid diagrams, and copy-code buttons when present.
import { memo, type MouseEvent, useEffect, useMemo, useRef, useState } from "react";
import { fetchQuery, get } from "../api.ts";
import { navigatePath, parseRunRoute, parseTaskRoute, parseUrl, useNavigator } from "../router.ts";
import { isDark, useAppearance } from "../ui/appearance.ts";
import { Evidence, type EvidenceOrigin } from "./Evidence.tsx";
import { type MarkdownHeading, renderMarkdown } from "./format.ts";
import "../viewer/viewer.css";
import { work } from "../i18n/work.ts";

export const Markdown = memo(function Markdown({ text, source = false, onNavigate, output, publication, workRefs }: { text: string; source?: boolean; onNavigate?(): void; output?: string; publication?: string; workRefs?: ReadonlySet<string> }) {
  const [evidence, setEvidence] = useState<{ reference: string; opening: number }>();
  const opening = useRef(0);
  const rootRef = useRef<HTMLDivElement>(null);
  const appearance = useAppearance();
  const go = useNavigator();
  const html = useMemo(() => renderMarkdown(text, source), [text, source]);

  // Lazily hydrate KaTeX math, Shiki code highlighting, and Mermaid diagrams only when elements exist in this block.
  useEffect(() => {
    const el = rootRef.current;
    if (!el || source) return;
    let cancelled = false;
    const dark = isDark();

    const mathNodes = [...el.querySelectorAll<HTMLElement>(".md-math-inline, .md-math-block")];
    if (mathNodes.length) {
      void import("../viewer/katex.ts").then(async ({ renderKatexHtml }) => {
        for (const node of mathNodes) {
          if (cancelled) return;
          const expr = node.dataset.math ?? "";
          if (!expr) continue;
          const displayMode = node.classList.contains("md-math-block");
          const rendered = await renderKatexHtml(expr, displayMode);
          if (!cancelled) node.innerHTML = rendered;
        }
      });
    }

    const codeBlocks = [...el.querySelectorAll<HTMLElement>(".md-code-block")];
    if (codeBlocks.length) {
      void import("../viewer/highlight.ts").then(async ({ highlightCode }) => {
        for (const block of codeBlocks) {
          if (cancelled) return;
          const pre = block.querySelector<HTMLElement>("pre");
          if (!pre) continue;
          const raw = block.dataset.rawCode ?? pre.textContent ?? "";
          block.dataset.rawCode = raw;
          const lang = block.dataset.lang || "text";
          try {
            const highlighted = await highlightCode(raw, lang, dark);
            if (!cancelled) {
              const tmp = document.createElement("div");
              tmp.innerHTML = highlighted;
              const nextPre = tmp.firstElementChild;
              if (nextPre) pre.replaceWith(nextPre);
            }
          } catch {
            // Keep crisp fallback <pre> if highlighting fails.
          }
        }
      });
    }

    const diagrams = [...el.querySelectorAll<HTMLElement>(".md-diagram")];
    if (diagrams.length) {
      void import("../viewer/diagram.ts").then(async ({ renderMermaidSvg }) => {
        for (const box of diagrams) {
          if (cancelled) return;
          const src = box.dataset.mermaid ?? box.textContent ?? "";
          if (!src.trim()) continue;
          const res = await renderMermaidSvg(src, dark);
          if (cancelled) return;
          if (res.svg) {
            box.innerHTML = res.svg;
          } else {
            const p = document.createElement("p");
            p.className = "md-diagram-error";
            p.textContent = work.markdown.diagramIssue(res.error ?? work.markdown.couldNotRender);
            const pre = document.createElement("pre");
            pre.className = "md-diagram-source";
            pre.textContent = src;
            box.replaceChildren(p, pre);
          }
        }
      });
    }

    return () => {
      cancelled = true;
    };
  }, [html, source, appearance]);

  const click = (event: MouseEvent<HTMLDivElement>) => {
    const target = event.target as HTMLElement;
    const copyBtn = target.closest<HTMLButtonElement>(".md-code-copy");
    if (copyBtn) {
      const block = copyBtn.closest<HTMLElement>(".md-code-block");
      const raw = block?.dataset.rawCode ?? block?.querySelector("pre")?.textContent ?? "";
      void navigator.clipboard?.writeText(raw).then(() => {
        copyBtn.textContent = work.markdown.copied;
        copyBtn.classList.add("done");
        window.setTimeout(() => {
          copyBtn.textContent = work.markdown.copy;
          copyBtn.classList.remove("done");
        }, 1600);
      });
      return;
    }

    const anchor = target.closest("a");
    const href = anchor?.getAttribute("href");
    if (!anchor || !href) return;
    if (href.startsWith("#evidence=")) {
      event.preventDefault();
      setEvidence({ reference: decodeURIComponent(href.slice("#evidence=".length)), opening: ++opening.current });
      return;
    }
    if (href.startsWith("/")) {
      const url = new URL(href, window.location.origin);
      if (url.origin !== window.location.origin || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      event.preventDefault();
      const runRoute = parseRunRoute(url.pathname);
      if (runRoute) {
        // Bare run-... opens its Study report focused on this run, or gracefully falls back to Evidence drawer if standalone.
        void fetchQuery(get<EvidenceOrigin>(`/api/evidence/origin?reference=${encodeURIComponent(runRoute.id)}`, 60_000))
          .then((origin) => {
            if (origin.study) {
              onNavigate?.();
              go({ page: "study", params: { id: origin.study, run: runRoute.id } });
            } else {
              setEvidence({ reference: runRoute.id, opening: ++opening.current });
            }
          })
          .catch(() => {
            setEvidence({ reference: runRoute.id, opening: ++opening.current });
          });
        return;
      }
      onNavigate?.();
      if (parseTaskRoute(url.pathname, url.search)) navigatePath(url.pathname + url.search);
      else go(parseUrl(url.pathname, url.search));
    }
  };

  return (
    <>
      <div ref={rootRef} className="prose" onClick={click} dangerouslySetInnerHTML={{ __html: html }} />
      {evidence ? (
        <Evidence
          key={evidence.opening}
          reference={evidence.reference}
          {...(output ? { output } : {})}
          {...(publication ? { publication } : {})}
          {...(workRefs ? { workRefs } : {})}
          onClose={() => setEvidence((current) => (current?.opening === evidence.opening ? undefined : current))}
          {...(onNavigate ? { onNavigate } : {})}
        />
      ) : null}
    </>
  );
});

/** Portage-style sticky "On this page" outline for long Markdown documents (shown when >= 3 headings). */
export function MarkdownOutline({ headings, title = work.markdown.outline }: { headings: readonly MarkdownHeading[]; title?: string }) {
  const [activeId, setActiveId] = useState<string | undefined>(headings[0]?.id);

  useEffect(() => {
    if (headings.length < 3) return;
    const nodes = headings.map((h) => document.getElementById(h.id)).filter((el): el is HTMLElement => Boolean(el));
    if (!nodes.length) return;
    const observer = new IntersectionObserver(
      (entries) => {
        const visible = entries.filter((e) => e.isIntersecting).sort((a, b) => a.boundingClientRect.top - b.boundingClientRect.top);
        if (visible[0]?.target.id) setActiveId(visible[0].target.id);
      },
      { rootMargin: "-12% 0px -70% 0px", threshold: 0 },
    );
    for (const el of nodes) observer.observe(el);
    return () => observer.disconnect();
  }, [headings]);

  if (headings.length < 3) return null;

  return (
    <nav className="md-outline" aria-label={title}>
      <span className="md-outline-title">{title}</span>
      {headings.map((h) => (
        <a
          key={h.id}
          href={`#${h.id}`}
          className={`level-${h.level}${activeId === h.id ? " active" : ""}`}
          title={h.text}
          onClick={(e) => {
            e.preventDefault();
            const target = document.getElementById(h.id);
            if (!target) return;
            setActiveId(h.id);
            target.scrollIntoView({
              behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth",
              block: "start",
            });
          }}
        >
          {h.text}
        </a>
      ))}
    </nav>
  );
}
