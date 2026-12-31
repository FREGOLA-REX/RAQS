// Readable provenance over the report's exact citations. Originals and their order are never rewritten.
import { parseWorkFileRef, parseWorkResultRef } from "../../../src/shared/work-result.ts";
import { Markdown } from "../chat/Markdown.tsx";
import { referenceTarget } from "../chat/format.ts";
import { localeTag } from "../i18n/locale.ts";
import { report as catalog } from "../i18n/report.ts";

const copy = catalog.audit;

export type ReportAuditRecord = {
  study_id: string;
  objective: string;
  request: unknown;
  evidence_refs: string[];
  evidence_sources?: { id: string; kind: string; created: number }[];
  summary?: string;
};

const words = (value: string) => value.replace(/[_-]/g, " ").replace(/^\w/, (letter) => letter.toUpperCase());
/** An evidence kind as its name; a kind the catalog does not know reads as its own words. */
const kindName = (kind: string) => (Object.hasOwn(copy.kinds, kind) ? copy.kinds[kind]! : words(kind));
const quote = (value: string) => value.replace(/[\\`*_[\]<>]/g, "\\$&");
const link = (reference: string, label: string) => {
  const target = referenceTarget(reference);
  return target ? `[${quote(label)}](${target.href})` : quote(reference);
};

function sectionName(reference: string): string {
  const section = reference.slice(reference.indexOf(":") + 1);
  const match = /^(.*?)(?:\[(\d+):(\d+)\])?$/.exec(section)!;
  const path = match[1]!.split("/").filter(Boolean).map((part) => {
    try { return words(decodeURIComponent(part).replace(/~1/g, "/").replace(/~0/g, "~")); }
    catch { return words(part); }
  }).join(" › ");
  return match[2] === undefined ? path : `${path} · ${copy.rows(Number(match[2]) + 1, match[3]!)}`;
}

const category = (kind: string) => {
  if (["candidate_definition", "dataset", "data_sample", "data_coverage", "resource"].includes(kind)) return copy.groups.strategyData;
  if (["backtest", "factor_analysis", "performance_analysis", "factor_diagnostics"].includes(kind)) return copy.groups.results;
  if (kind === "account_audit") return copy.groups.accountAudits;
  if (kind === "performance_records") return copy.groups.execution;
  return copy.groups.other;
};

const refHead = (reference: string) =>
  parseWorkResultRef(reference) || parseWorkFileRef(reference) ? reference : reference.split(":", 1)[0]!;

const fallbackKind = (id: string) =>
  parseWorkFileRef(id) ? "work file"
    : parseWorkResultRef(id) ? "work result"
      : id.startsWith("run-") ? "measured run"
        : id.startsWith("data-") ? "dataset"
          : id.startsWith("res-") ? "resource"
            : "evidence";

/** The same original and section labels in a report and its exported source index. */
export function auditReferenceLabel(audit: ReportAuditRecord, reference: string): string {
  const id = refHead(reference);
  const kind = audit.evidence_sources?.find((item) => item.id === id)?.kind ?? fallbackKind(id);
  const hasSection = id === reference ? false : reference.includes(":");
  return `${kindName(kind)}${hasSection ? ` · ${sectionName(reference)}` : ""}`;
}

export function ReportAudit({ audit }: { audit: ReportAuditRecord }) {
  const originals = new Map<string, { kind: string; created?: number; references: string[] }>();
  for (const ref of audit.evidence_refs) {
    const id = refHead(ref);
    let original = originals.get(id);
    if (!original) {
      const meta = audit.evidence_sources?.find((item) => item.id === id);
      const kind = meta?.kind ?? fallbackKind(id);
      original = { kind, created: meta?.created, references: [] };
      originals.set(id, original);
    }
    original.references.push(ref);
  }
  const groups = new Map<string, string[]>();
  for (const [id, original] of originals) {
    const group = category(original.kind);
    groups.set(group, [...(groups.get(group) ?? []), id]);
  }
  return (
    <details className="audit" id="report-audit">
      <summary>{copy.title} <span className="audit-count">{copy.sources(originals.size)}</span></summary>
      <div className="audit-content">
        <p className="faint">{copy.citations(audit.evidence_refs.length)}</p>
        <div className="audit-groups">
          {[...groups].map(([name, ids]) => (
            <details className="audit-group" key={name}>
              <summary>{name}<span className="audit-count">{copy.groupSources(ids.length)}</span></summary>
              <div className="audit-sources">
                {ids.map((id, index) => {
                  const source = originals.get(id)!;
                  const label = `${kindName(source.kind)}${ids.filter((key) => originals.get(key)!.kind === source.kind).length > 1 ? ` ${ids.slice(0, index + 1).filter((key) => originals.get(key)!.kind === source.kind).length}` : ""}`;
                  const exact = source.references.filter((ref) => ref !== id && ref.includes(":"));
                  return <div className="audit-source" key={id}>
                    <div className="audit-source-heading">
                      <Markdown text={link(id, label)} />
                      {source.created ? <time className="faint" dateTime={new Date(source.created * 1000).toISOString()} title={new Date(source.created * 1000).toLocaleString(localeTag)}>{new Date(source.created * 1000).toLocaleString(localeTag, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" })}</time> : null}
                    </div>
                    {exact.length ? <details className="audit-sections">
                      <summary>{copy.citedSections(exact.length)}</summary>
                      <Markdown text={exact.map((ref) => `- ${link(ref, sectionName(ref))}`).join("\n")} />
                    </details> : null}
                  </div>;
                })}
              </div>
            </details>
          ))}
          {!groups.size ? <p className="faint">{copy.noEvidence}</p> : null}
        </div>
        <details className="audit-context">
          <summary>{copy.workingBrief}</summary>
          <pre className="code-block">{audit.objective}</pre>
        </details>
        {audit.summary ? <details className="audit-context">
          <summary>{copy.originalSummary}</summary>
          <pre className="code-block">{audit.summary}</pre>
        </details> : null}
        <details className="audit-context">
          <summary>{copy.fullProtocol}</summary>
          <p className="faint mono">{audit.study_id}</p>
          <pre className="code-block">{JSON.stringify(audit.request, null, 2)}</pre>
          <div className="faint">{copy.exactCitations}</div>
          <pre className="code-block">{audit.evidence_refs.join("\n") || copy.none}</pre>
        </details>
      </div>
    </details>
  );
}
