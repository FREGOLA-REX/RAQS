// What an answer rests on, under it (platform design §166): one folded line naming the kinds and counts, opening on each
// source by name with its page. Names come from the workspace's own catalog; an unknown one keeps its kind's word.
import { call } from "../api.ts";
import { pageLink } from "../router.ts";
import { Icon } from "../ui/icons.tsx";
import { useLoad } from "../ui/kit.tsx";
import { workspaceNames, type WorkspaceNameCatalog } from "../ui/names.ts";
import { sourcesLine, type TurnSource } from "./turnSources.ts";
import { conversation } from "../i18n/conversation.ts";
import "./turn-sources.css";

const copy = conversation.sources;

const host = (url: string) => { try { const parsed = new URL(url); return `${parsed.host}${parsed.pathname.replace(/\/$/, "")}`; } catch { return url; } };

export function TurnSources({ sources }: { sources: readonly TurnSource[] }) {
  const catalog = useLoad(call<WorkspaceNameCatalog>("workspace.overview"), []);
  if (!sources.length) return null;
  const names = workspaceNames(catalog.value ?? {});
  const records = sources.filter((source) => source.kind === "record").length;
  return <details className="turn-sources">
    <summary><Icon name="book" size={13} /> {copy.title} <span>{sourcesLine(sources)}</span></summary>
    <ul>
      {sources.map((source, index) => {
        if (source.kind === "dataset") return <li key={index}><Icon name="database" size={13} /><a {...pageLink({ page: "dataset", params: { id: source.id } })}>{names.get(source.id) ?? copy.dataset}</a></li>;
        if (source.kind === "report") return <li key={index}><Icon name="chart" size={13} /><a {...pageLink({ page: "study", params: { id: source.id } })}>{names.get(source.id) ?? copy.report}</a></li>;
        if (source.kind === "document") return <li key={index}><Icon name="file" size={13} /><a {...pageLink({ page: "resource", params: { id: source.id, ...(source.sections[0] ? { section: source.sections[0] } : {}) } })}>{names.get(source.id) ?? copy.document}</a>{source.sections.length > 1 ? <span className="faint">{copy.sectionsRead(source.sections.length)}</span> : null}</li>;
        if (source.kind === "web") return <li key={index}><Icon name="link" size={13} /><a href={source.url} target="_blank" rel="noreferrer" title={source.url}>{host(source.url)}</a></li>;
        if (source.kind === "search") return <li key={index}><Icon name="search" size={13} /><span>{copy.searched(source.query)}</span></li>;
        return null;
      })}
      {records ? <li><Icon name="layers" size={13} /><span>{copy.records(records)}</span></li> : null}
    </ul>
  </details>;
}
