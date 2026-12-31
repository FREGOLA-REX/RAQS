// Original evidence uses the same bounded readers as the agent. This view owns only selection and pagination.
import { useEffect, useRef, useState } from "react";
import { call, get, keep } from "../api.ts";
import { ErrorNote, Spinner, useLoad, when } from "../ui/kit.tsx";
import { useResourceText } from "../ui/resourceText.ts";
import { parseResourceReference, type ResourceReference, type ResourceSpan } from "./resourceReference.ts";
import { evidenceSections } from "./evidenceSections.ts";
import { useViewState } from "../ui/viewState.ts";
import { pageLink, urlOf, useRoute } from "../router.ts";
import { ResourceSource } from "../ui/ResourceSource.tsx";
import { originalAddress, originalOffer, type ResourceSnapshot, sourceTarget } from "../ui/resourceSource.ts";
import { FileContent } from "../assets/FileContent.tsx";
import type { Lineage } from "../assets/Lineage.tsx";
import { SKILL } from "../assets/content.ts";
import { SkillFiles } from "../assets/SkillFiles.tsx";
import { MethodContent } from "../assets/MethodView.tsx";
import { parseAssetVersionReference, type AssetVersionReference } from "./assetReference.ts";
import { Icon } from "../ui/icons.tsx";
import { parseEngineEvidenceRef } from "../../../src/shared/references.ts";
import { parseWorkFileRef, parseWorkResultRef } from "../../../src/shared/work-result.ts";
import { common } from "../i18n/common.ts";
import { conversation } from "../i18n/conversation.ts";

const copy = conversation.evidence;

type EvidencePage = { evidence_ref: string; available_sections?: string[]; nested_sections?: Record<string, string[]>; content?: unknown; next_offset?: number | null; total?: number; returned_items?: number };
export type EvidenceOrigin = { reference: string; head: string; label: string | null; study: string | null; run: string | null; purpose: string | null; has_artifact: boolean; dataset: string | null; factor: string | null; strategy: string | null };

export function Evidence({ reference, output, publication, workRefs, onClose, onNavigate }: { reference: string; output?: string; publication?: string; workRefs?: ReadonlySet<string>; onClose(): void; onNavigate?(): void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [activeRef, setActiveRef] = useState(reference);
  const routeUrl = urlOf(useRoute());
  const openedAtRoute = useRef(routeUrl);
  useEffect(() => { setActiveRef(reference); }, [reference]);
  useEffect(() => { dialog.current?.showModal(); }, []);
  // Close cleanly whenever in-app navigation moves to another route or run (including ReadingCanvas capture clicks).
  useEffect(() => {
    if (routeUrl !== openedAtRoute.current && dialog.current?.open) {
      dialog.current.close();
      onNavigate?.();
    }
  }, [routeUrl, onNavigate]);
  const resource = parseResourceReference(activeRef);
  const asset = parseAssetVersionReference(activeRef);
  const workRef = Boolean(parseWorkResultRef(activeRef) || parseWorkFileRef(activeRef));
  const closeAndNavigate = () => { dialog.current?.close(); onNavigate?.(); };
  return <dialog ref={dialog} className="reader-dialog evidence-dialog" aria-labelledby="evidence-title" onClose={onClose}>
    <div className="row between"><h2 id="evidence-title" className="card-title">{copy.title}</h2><button className="button quiet small" onClick={() => dialog.current?.close()}>{common.actions.close}</button></div>
    {workRef
      ? <WorkEvidence key={`${output ?? ""}:${publication ?? ""}:${activeRef}`} {...(output ? { output } : {})} {...(publication ? { publication } : {})} {...(workRefs ? { workRefs } : {})} reference={activeRef} onSelectRef={setActiveRef} onOpen={closeAndNavigate} />
      : resource
        ? <ResourceEvidence key={activeRef} reference={activeRef} address={resource} onOpen={closeAndNavigate} />
        : asset
          ? <AssetEvidence key={activeRef} address={asset} onOpen={closeAndNavigate} />
          : <ArtifactEvidence key={activeRef} reference={activeRef} onOpen={closeAndNavigate} />}
  </dialog>;
}

type WorkEvidencePage = {
  evidence_ref: string;
  unit: string;
  unit_title?: string | null;
  status: string;
  text: string;
  offset: number;
  total: number;
  next_offset: number | null;
  file_path?: string;
  file_name?: string;
  sha256?: string;
  current_path_exists?: boolean;
  files?: { index: number; path: string; name: string; ref: string }[];
};

/** Immutable published Work original or returned file. Uses the output's strict manifest endpoint when recorded there,
 *  and the human-UI read-only Work result reader otherwise (never substituting a newer mutable answer). */
function WorkEvidence({ output, publication, workRefs, reference, onSelectRef, onOpen }: { output?: string; publication?: string; workRefs?: ReadonlySet<string>; reference: string; onSelectRef(next: string): void; onOpen(): void }) {
  const fileRef = parseWorkFileRef(reference);
  const useOutputEndpoint = Boolean(output && (!workRefs || workRefs.has(reference)));
  const [view, setView] = useViewState(`output-evidence:${useOutputEndpoint ? output : "work"}:${useOutputEndpoint ? (publication ?? "") : ""}:${reference}`, () => ({ offset: 0, previous: [] as number[] }));
  const params = new URLSearchParams({ reference, offset: String(view.offset), limit: "12000", ...(useOutputEndpoint && publication ? { publication } : {}) });
  const endpoint = useOutputEndpoint ? `/api/outputs/${encodeURIComponent(output!)}/evidence?${params}` : `/api/work-results?${params}`;
  const read = useLoad(get<WorkEvidencePage>(endpoint), [endpoint]);
  const page = read.value?.evidence_ref === reference && read.value.offset === view.offset ? read.value : undefined;
  const noteLink = page?.file_path && page.current_path_exists ? pageLink({ page: "note", params: { path: page.file_path } }) : undefined;
  return <div className="stack">
    <div className="row between wrap" style={{ gap: 8 }}>
      <p className="faint" style={{ margin: 0 }}>
        {fileRef
          ? copy.workFile(`${page?.file_name ? ` · ${page.file_name}` : ""}${page?.unit_title ? copy.fromUnit(page.unit_title) : page ? ` · ${page.unit}` : ""}`)
          : copy.workOriginal(`${page?.unit_title ? ` · ${page.unit_title}` : page ? ` · ${page.unit}` : ""}${page ? ` · ${page.status.replaceAll("_", " ")}` : ""}`)}
      </p>
      {noteLink ? <a className="link-button" {...noteLink} onClick={(event) => { noteLink.onClick(event); if (event.defaultPrevented) onOpen(); }}>{copy.openCurrentFile} <Icon name="open" size={12} /></a> : null}
    </div>
    <details className="more"><summary>{copy.exactReference}</summary><p className="mono">{reference}</p></details>
    {read.error ? <div className="stack"><p className="faint">{page ? copy.originalNotRefreshed : copy.originalUnreadable}</p><ErrorNote error={read.error} /><button className="button secondary small" disabled={read.loading} onClick={read.reload}>{copy.retryOriginal}</button></div> : null}
    {read.loading ? <span className="row faint" role="status"><Spinner />{copy.readingOriginal}</span> : null}
    {page?.files?.length ? <div className="row wrap" style={{ gap: 6 }}>
      <span className="faint" style={{ fontSize: "0.75rem" }}>{copy.returnedFiles}</span>
      {page.files.map((item) => (
        <button key={item.ref} type="button" className="button quiet small" onClick={() => onSelectRef(item.ref)}>
          <Icon name="file" size={12} /> {item.name}
        </button>
      ))}
    </div> : null}
    {page ? <section role="region" aria-label={fileRef ? copy.workFileLabel : copy.workOriginalLabel} tabIndex={0}>{page.offset > 0 ? <p className="faint">{copy.continues}</p> : null}<FileContent path={page.file_path ?? "work.md"} text={page.text} source={false} showSource compactBar /></section> : null}
    <div className="row between wrap">
      <span className="faint">{page ? page.total ? copy.characters(page.offset + 1, page.offset + page.text.length, page.total) : copy.emptyOriginal : ""}</span>
      <div className="row"><button className="button secondary small" disabled={read.loading || !view.previous.length} onClick={() => setView(old => ({ offset: old.previous.at(-1) ?? 0, previous: old.previous.slice(0, -1) }))}>{copy.previousPassage}</button><button className="button secondary small" disabled={read.loading || Boolean(read.error) || page?.next_offset == null} onClick={() => { if (page?.next_offset != null) setView(old => ({ offset: page.next_offset!, previous: [...old.previous, old.offset] })); }}>{copy.nextPassage}</button></div>
    </div>
  </div>;
}

/** Read the version the answer actually cites, through the existing asset history owner. */
function AssetEvidence({ address, onOpen }: { address: AssetVersionReference; onOpen(): void }) {
  const read = useLoad(get<Lineage>(`/api/assets/${encodeURIComponent(address.id)}/lineage`), [address.id, address.version]);
  const value = read.value?.id === address.id ? read.value : undefined;
  const saved = value?.versions.find(version => version.version === address.version);
  const asset = saved?.asset;
  const known = value && (SKILL.has(value.kind) || value.kind === "custom_method");
  const target = SKILL.has(value?.kind ?? "") ? { page: "agents" as const, params: { tab: "skills", skill: address.id } } : undefined;
  return <div className="stack asset-version-evidence" data-cited-asset={address.id} data-cited-version={address.version}>
    <details className="more"><summary>{copy.exactReference}</summary><p className="mono">{address.id}@{address.version}</p></details>
    {read.error ? <div className="stack"><ErrorNote error={read.error}/><p className="faint">{saved ? copy.versionNotRefreshed : copy.citedUnreadable}</p><button className="button secondary small" disabled={read.loading} onClick={read.reload}>{copy.retryCited}</button></div> : null}
    {!saved && read.loading ? <span className="row faint" role="status"><Spinner/>{copy.readingCited}</span> : null}
    {read.value && !read.loading && !read.error && (!value || !saved || !asset || !known) ? <div className="stack"><p role="status">{copy.citedNotShown}</p><button className="button secondary small" onClick={read.reload}>{copy.retryCited}</button></div> : null}
    {saved && asset && known ? <>
      <div><h3>{asset.name}</h3><p className="faint">{copy.recordedVersion(value!.versions.indexOf(saved) + 1, when(saved.created, true))}</p></div>
      {SKILL.has(value!.kind) ? <SkillFiles identity={`${address.id}@${address.version}`} content={asset.content} title={asset.name}/> : <MethodContent identity={`${address.id}@${address.version}`} method={{ name: asset.name, layer: String(asset.content.layer ?? ""), description: String(asset.content.description ?? ""), code: String(asset.content.code ?? ""), ...(asset.content.parameters && typeof asset.content.parameters === "object" ? { parameters: asset.content.parameters as Record<string, unknown> } : {}) }}/>}
    </> : null}
    {target ? <a className="link-button" {...pageLink(target)} onClick={event => { pageLink(target).onClick(event); if (event.defaultPrevented) onOpen(); }}>{copy.openSkill} <Icon name="open" size={12}/></a> : null}
  </div>;
}

export function ArtifactEvidence({ reference, onOpen }: { reference: string; onOpen?(): void }) {
  const parsed = parseEngineEvidenceRef(reference);
  const head = parsed?.head ?? reference;
  const [view, setView] = useViewState(`artifact-evidence:${reference}`, () => ({ section: parsed?.section ?? "overview", offset: parsed?.start ?? 0, previous: [] as number[] }));
  const { section, offset } = view;
  const limit = Math.min(100, Math.max(1, parsed?.end !== undefined && parsed.start !== undefined ? parsed.end - parsed.start : 20));
  const origin = useLoad<EvidenceOrigin | undefined>(parsed && (parsed.kind === "art" || parsed.kind === "run") ? get<EvidenceOrigin>(`/api/evidence/origin?reference=${encodeURIComponent(head)}`, 60_000) : async () => undefined, [head, parsed?.kind]);
  const noArtifact = Boolean(origin.value && parsed?.kind === "run" && !origin.value.has_artifact);
  const overview = useLoad(noArtifact ? async () => undefined : call<EvidencePage>("artifact.read", { artifact_id: head, section: "overview", offset: 0, limit }), [reference, noArtifact]);
  const result = useLoad(noArtifact ? async () => undefined : call<EvidencePage>("artifact.read", { artifact_id: head, section, offset, limit }), [reference, section, offset, noArtifact]);
  const value = result.value;
  const sections = evidenceSections([...new Set([...(overview.value?.available_sections ?? []), ...(value?.available_sections ?? [])])], overview.value?.nested_sections, section);
  const retry = () => { result.reload(); if (section === "overview") overview.reload(); };
  const reportLink = origin.value?.study
    ? pageLink({ page: "study", params: { id: origin.value.study, ...(origin.value.run ? { run: origin.value.run } : {}) } })
    : undefined;
  return <>
    {origin.value?.label || reportLink ? <div className="row between wrap" style={{ gap: 8, marginBottom: 8 }}>
      {origin.value?.label ? <span className="faint">{origin.value.label}</span> : <span />}
      {reportLink ? <a className="button secondary small" {...reportLink} onClick={(event) => { reportLink.onClick(event); if (event.defaultPrevented) onOpen?.(); }}>{copy.openReport} <Icon name="open" size={12} /></a> : null}
    </div> : null}
    <details className="more"><summary>{copy.exactReference}</summary><p className="mono">{value?.evidence_ref ?? reference}</p></details>
    {noArtifact ? (
      <p className="faint">{copy.noArtifact}{reportLink ? copy.openReportAbove : ""}</p>
    ) : <>
      <label className="row wrap">{copy.section} <select className="inspector-select" value={section} onChange={(event) => setView({ section: event.target.value, offset: 0, previous: [] })}>
        {sections.map((item) => <option key={item.value} value={item.value}>{item.label}</option>)}
      </select></label>
      {section !== "overview" && overview.error ? <div className="row wrap"><span className="faint">{overview.value ? copy.sectionsNotRefreshed : copy.sectionsUnreadable}</span><button className="button secondary small" disabled={overview.loading} onClick={overview.reload}>{overview.loading ? copy.readingSections : copy.retrySections}</button></div> : null}
      {result.error ? <div className="stack"><p className="faint">{value ? copy.sectionNotRefreshed : copy.sectionUnreadable}</p><details className="more"><summary>{copy.readErrorDetails}</summary><ErrorNote error={result.error} /></details><div><button className="button secondary small" disabled={result.loading} onClick={retry}>{result.loading ? common.actions.retrying : copy.retryEvidence}</button></div></div> : null}
      {value ? <pre className="code-block" role="region" aria-label={copy.content} tabIndex={0}>{JSON.stringify(value.content === undefined ? value : value.content, null, 2)}</pre> : null}
      {result.loading ? <span className="row faint" role="status"><Spinner />{value ? copy.refreshing : copy.reading}</span> : null}
      {value?.total != null || offset > 0 ? <div className="row between">
        <span className="faint">{value?.total != null ? value.total === 0 ? copy.noRows : copy.rows(offset + 1, offset + (value.returned_items ?? 0), value.total) : result.error ? copy.rowsUnreadable(offset + 1) : copy.readingRows(offset + 1)}</span>
        <div className="row"><button className="button secondary small" disabled={!offset} onClick={() => setView((old) => ({ ...old, offset: old.previous.at(-1) ?? Math.max(0, old.offset - limit), previous: old.previous.slice(0, -1) }))}>{copy.previous}</button><button className="button secondary small" disabled={value?.next_offset == null || result.loading || Boolean(result.error)} onClick={() => setView((old) => ({ ...old, offset: value!.next_offset!, previous: [...old.previous, old.offset] }))}>{copy.next}</button></div>
      </div> : null}
    </>}
  </>;
}

type ResourceOutline = { resource: ResourceSnapshot & { outline: { pages: number } } };

function ResourceEvidence({ reference, address, onOpen }: { reference: string; address: ResourceReference; onOpen(): void }) {
  const [revision, setRevision] = useState(address.revision);
  const outline = useLoad(call<ResourceOutline>("resource.outline", { resource_id: address.id, ...(revision ? { revision } : {}), limit: 1 }), [address.id, revision]);
  // An unversioned citation resolves once on opening. Context reads stay on that same immutable version.
  useEffect(() => {
    if (revision || !outline.value?.resource.revision) return;
    const pinned = outline.value.resource.revision;
    keep(call<ResourceOutline>("resource.outline", { resource_id: address.id, revision: pinned, limit: 1 }), outline.value);
    setRevision(pinned);
  }, [address.id, revision, outline.value]);
  const [selected, setSelected] = useState(0);
  const [context, setContext] = useState(false);
  const spans = address.spans.length ? address.spans : Array.from({ length: Math.max(1, outline.value?.resource.outline.pages ?? 1) }, (_, index): ResourceSpan => ({ page: index + 1 }));
  const span = spans[selected] ?? spans[0]!;
  const web = outline.value?.resource.metadata?.source_kind === "web";
  const target = revision ? sourceTarget(`${address.id}@${revision}:${address.section ?? `p${span.page}`}`) : undefined;
  const link = target ? pageLink(target) : undefined;
  return <>
    <p className="faint">{copy.extracted(outline.value?.resource.title ?? copy.document, address.revision ? copy.fromCited : revision ? copy.fromResolved : "")}{web ? copy.pageChanged : copy.needsOriginal}</p>
    {outline.value ? <ResourceSource resource={outline.value.resource} showReference={false} showLatest={false} /> : null}
    {link ? <a className="link-button" {...link} onClick={event => { link.onClick(event); if (event.defaultPrevented) onOpen(); }}>{copy.openSaved}</a> : null}
    {/* A cited page of a PDF opens in the original as uploaded (§161). */}
    {revision && !address.section && originalOffer(outline.value?.resource.original) === "page" ? <a className="link-button" href={originalAddress(address.id, revision, span.page)} target="_blank" rel="noreferrer">{copy.openPage(span.page)} <Icon name="open" size={11} /></a> : null}
    <details className="more"><summary>{copy.citedReference}</summary><p className="mono">{reference}</p></details>
    {!address.section ? <div className="row wrap" style={{ margin: "12px 0", gap: 10 }}>
      <label className="row">{address.spans.length ? copy.citedPage : copy.page} <select className="inspector-select" value={selected} onChange={(event) => { setSelected(Number(event.target.value)); setContext(false); }}>
        {spans.map((item, index) => <option key={`${item.page}:${index}`} value={index}>{copy.pageShort(item.page)}{item.start === undefined ? "" : copy.citedPassage(index + 1)}</option>)}
      </select></label>
      {span.start !== undefined ? <button className="button quiet small" onClick={() => setContext(!context)}>{context ? copy.returnToCited : copy.readContext}</button> : null}
    </div> : null}
    <ErrorNote error={outline.error} />
    {outline.error ? <button className="button secondary small" onClick={outline.reload}>{copy.retryMetadata}</button> : null}
    {revision ? <ResourcePassage key={`${reference}:${revision}:${selected}:${context}`} id={address.id} revision={revision} section={address.section ?? `p${span.page}`} span={address.section ? undefined : span} context={context} markdown={web && (context || span.start === undefined)} scope={`${reference}:${selected}:${context}`} /> : !outline.error ? <Spinner /> : null}
  </>;
}

function ResourcePassage({ id, revision, section, span, context, scope, markdown }: { id: string; revision: string; section: string; span?: ResourceSpan; context: boolean; scope: string; markdown: boolean }) {
  const read = useResourceText({ id, revision, section, start: context ? 0 : span?.start ?? 0, ...(context || span?.end === undefined ? {} : { end: span.end }), scope: `evidence:${scope}` });
  return <>
    <div className="row wrap" style={{ gap: 8, marginBottom: 10 }}><span className="badge">{context ? copy.pageContext : !span ? copy.sectionText : span.start === undefined ? copy.pageText : copy.citedText}</span><span className="faint">{span ? copy.pageShort(span.page) : read.first?.title ?? section}</span></div>
    <ErrorNote error={read.error} />
    {span?.end !== undefined && read.first && span.end > read.first.total_chars ? <div className="note warn">{copy.rangeBeyond}</div> : null}
    {read.error ? <button className="button secondary small" onClick={read.reload}>{copy.retryPassage}</button> : null}
    {read.text ? <div className="resource-passage">{markdown ? <FileContent path="source.md" format="markdown" text={read.text} source showSource compactBar /> : <div className="source-text">{read.text}</div>}</div> : null}
    {read.loading ? <span className="row faint" role="status"><Spinner />{copy.readingSource}</span> : null}
    {read.next !== null ? <button className="button secondary small" disabled={read.loading || Boolean(read.error)} onClick={read.more}>{copy.continuePassage}</button> : null}
    {read.last ? <details className="more" style={{ marginTop: 12 }}><summary>{copy.lastPartReference}</summary><p className="mono">{read.last.evidence_ref}</p></details> : null}
  </>;
}
