import { pageLink } from "../router.ts";
import { CopyText } from "./CopyText.tsx";
import { Icon } from "./icons.tsx";
import { sourceAddress, sourceDate, type ResourceSnapshot } from "./resourceSource.ts";
import { ui } from "../i18n/ui.ts";

const copy = ui.resourceSource;

/** Context for the saved content, never a claim that it is still the live page. */
export function ResourceSource({ resource, showReference = true, showLatest = true }: { resource: ResourceSnapshot; showReference?: boolean; showLatest?: boolean }) {
  const metadata = resource.metadata, web = metadata?.source_kind === "web";
  const earlier = Boolean(resource.active_revision && resource.active_revision !== resource.revision);
  if (!web && !earlier) return null;
  const address = sourceAddress(metadata), reference = `${resource.id}@${resource.revision}`;
  return <div className="resource-source">
    <div className="row between wrap">
      <span className="row wrap"><Icon name={web ? "link" : "file"} size={15} /><strong>{earlier ? copy.earlierCopy : web ? copy.savedWebPage : copy.savedSource}</strong>{web && address ? <span className="faint source-origin">{address.hostname}</span> : null}</span>
      {web && address ? <a className="link-button row" href={address.href} title={address.href} target="_blank" rel="noreferrer">{copy.openLive} <Icon name="open" size={13} /></a> : null}
    </div>
    {web ? <p className="faint source-origin">{metadata?.read_at ? <>{copy.readAt}<time dateTime={metadata.read_at}>{sourceDate(metadata.read_at)}</time></> : copy.readTimeMissing}{/* The date the site declares, not when its figures changed; the read time is the reliable one for a live page (§176). */}{metadata?.published ? <> · <span title={copy.siteDateHint}>{copy.siteDate}{sourceDate(metadata.published)}</span></> : null}</p> : null}
    {earlier && showLatest ? <a className="link-button" {...pageLink({ page: "resource", params: { id: resource.id } })}>{copy.openLatest}</a> : null}
    {showReference ? <details className="more"><summary>{copy.reference}</summary><div className="row wrap"><code className="source-origin">{reference}</code><CopyText text={reference} label={copy.copyReference} /></div></details> : null}
  </div>;
}
