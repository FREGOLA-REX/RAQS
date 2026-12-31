// Documents (platform design §131, §132): one place to find what is kept as a document — materials in the Library, what
// agents delivered (Artifacts), the user's notes and the files agents wrote — across every project, one project, or
// none. Shows tab counts and lands on Artifacts/Notes automatically when Materials is empty so outputs are never hidden.
import { useEffect, useRef } from "react";
import { call, get } from "../api.ts";
import { navigate } from "../router.ts";
import { Icon } from "../ui/icons.tsx";
import { Page, Segmented, useLoad } from "../ui/kit.tsx";
import { type Note, useProjectNames } from "../ui/projects.tsx";
import { useViewState } from "../ui/viewState.ts";
import { ArtifactList } from "./Artifacts.tsx";
import { MaterialList, NoteList } from "./Library.tsx";
import { common } from "../i18n/common.ts";
import { projects } from "../i18n/projects.ts";

const copy = projects.library;

export type DocumentType = "materials" | "artifacts" | "notes";
const SEARCH: Record<DocumentType, string> = {
  materials: copy.searchMaterials,
  artifacts: copy.searchArtifacts,
  notes: copy.searchNotes,
};

/** `scope` is "" for every project, "none" for documents in no project, else a project id. */
export function Documents({ type, scope = "" }: { type: DocumentType; scope?: string }) {
  const [query, setQuery] = useViewState("documents:query", () => "");
  const names = useProjectNames();
  const autoSwitched = useRef(false);

  const project = scope && scope !== "none" ? scope : undefined;
  const outputParams = new URLSearchParams({
    limit: "1",
    ...(scope === "none" ? { unfiled: "true" } : project ? { project } : {}),
  });
  const overview = useLoad(call<{ resources?: { projects?: string[] }[] }>("workspace.overview"), []);
  const outputsCount = useLoad(get<{ total: number }>(`/api/outputs?${outputParams}`), [scope]);
  const notesCount = useLoad(get<{ files: Note[] }>("/api/files"), []);

  const matTotal = overview.value?.resources
    ? overview.value.resources.filter((r) => (scope === "none" ? !r.projects?.length : project ? r.projects?.includes(project) : true)).length
    : undefined;
  const artTotal = outputsCount.value?.total;
  const noteTotal = notesCount.value?.files
    ? notesCount.value.files.filter((f) => {
        if (f.artifact) return false;
        const match = /^(projects|conversations)\/([^/]+)\//.exec(f.path);
        const key = match ? `${match[1]}/${match[2]}` : "";
        return !(scope === "none" ? match?.[1] === "projects" : scope ? key !== `projects/${scope}` : false);
      }).length
    : undefined;

  const show = (next: { type?: DocumentType; scope?: string }) => {
    const chosen = next.scope ?? scope;
    navigate({ page: "documents", params: { type: next.type ?? type, ...(chosen ? { scope: chosen } : {}) } }, true);
  };

  // When landing on /documents (no explicit tab in URL) and Materials is empty while Artifacts or Notes exist,
  // land on the first populated tab so users immediately see their research deliverables.
  useEffect(() => {
    if (autoSwitched.current) return;
    const explicitTab = /\/documents\/(?:materials|artifacts|notes)\b/.test(location.pathname) || new URLSearchParams(location.search).has("type");
    if (explicitTab || type !== "materials") return;
    if (matTotal === 0 && artTotal !== undefined && artTotal > 0) {
      autoSwitched.current = true;
      show({ type: "artifacts" });
    } else if (matTotal === 0 && artTotal === 0 && noteTotal !== undefined && noteTotal > 0) {
      autoSwitched.current = true;
      show({ type: "notes" });
    }
  }, [type, matTotal, artTotal, noteTotal]);

  const countLabel = (base: string, n: number | undefined) => (n !== undefined ? copy.tab(base, n) : base);
  const options: { value: DocumentType; label: string }[] = [
    { value: "materials", label: countLabel(copy.materials, matTotal) },
    { value: "artifacts", label: countLabel(copy.artifacts, artTotal) },
    { value: "notes", label: countLabel(copy.notes, noteTotal) },
  ];

  return (
    <Page title={common.pages.documents}>
      <div className="artifact-collection" data-guide="documents">
        <div className="artifact-toolbar documents-toolbar">
          <label className="artifact-search"><Icon name="search" size={17} /><input placeholder={SEARCH[type]} value={query} onChange={(event) => setQuery(event.target.value)} aria-label={copy.search} /></label>
          <div className="artifact-filters">
            <Segmented<DocumentType> label={copy.type} value={type} onChange={(value) => { autoSwitched.current = true; show({ type: value }); }} options={options} />
            <select className="input" value={scope} onChange={(event) => show({ scope: event.target.value })} aria-label={copy.scope}>
              <option value="">{copy.everyProject}</option>
              <option value="none">{copy.noProject}</option>
              {scope && scope !== "none" && !names.has(scope) ? <option value={scope}>{copy.thisProject}</option> : null}
              {[...names].map(([id, name]) => <option key={id} value={id}>{name}</option>)}
            </select>
          </div>
        </div>
        {type === "materials" ? <MaterialList scope={scope} query={query} /> : type === "artifacts" ? <ArtifactList scope={scope} query={query} /> : <NoteList scope={scope} query={query} />}
      </div>
    </Page>
  );
}
