// What needs the user at a scope (platform design §141): the host's §170 list as rows, what asks for an action first and
// the quieter new results after it. Home reads it for everything, a project's overview and a conversation for theirs.
import { useId } from "react";
import type { NeedsYou as NeedsYouList } from "../../../src/shared/needs-you.ts";
import { get } from "../api.ts";
import { pageLink } from "../router.ts";
import { Icon } from "./icons.tsx";
import { ErrorNote, useLoad, when } from "./kit.tsx";
import { needsYouGroups, type NeedsYouLine } from "./needsYouReading.ts";
import { MARK } from "./states.ts";
import { useViewState } from "./viewState.ts";
import "./needs-you.css";
import { common } from "../i18n/common.ts";
import { ui } from "../i18n/ui.ts";

export type NeedsYouScope = { project: string } | { conversation: string } | Record<string, never>;

const query = (scope: NeedsYouScope) => ("project" in scope ? `?project=${encodeURIComponent(scope.project)}` : "conversation" in scope ? `?conversation=${encodeURIComponent(scope.conversation)}` : "");

/** The list at a scope, read on arrival and after any change the user makes; never on a timer. */
export function useNeedsYou(scope: NeedsYouScope) {
  return useLoad(get<NeedsYouList>(`/api/needs-you${query(scope)}`, 5_000), [query(scope)]);
}

/** One row: the object's mark, what it asks, its title and place, and the action that opens it. */
function Row({ line }: { line: NeedsYouLine }) {
  return <li>
    <a className={`needs-row needs-${line.kind}`} data-hue={line.hue} {...pageLink(line.target, false, line.fragment)}>
      <span className="needs-icon" aria-hidden="true"><Icon name={line.icon} size={16} /></span>
      <span className="needs-copy">
        <span className="needs-what">{line.what}<span className="needs-when"> · {when(line.at, true)}</span></span>
        <span className="needs-title">{line.title}</span>
        {line.where ? <span className="needs-where">{line.where}</span> : null}
      </span>
      <span className="needs-action">{line.action}<Icon name="chevron" size={12} /></span>
    </a>
  </li>;
}

/** Rows for a list already read (the project overview carries its own copy of the same list). */
export function NeedsYouRows({ list, limit = 5, empty, viewKey }: { list: NeedsYouList; limit?: number; empty?: string; viewKey: string }) {
  const { attention, fresh } = needsYouGroups(list);
  const [all, setAll] = useViewState(`needs-you-all:${viewKey}`, () => false);
  const shown = all ? attention : attention.slice(0, limit);
  return <>
    {attention.length ? <ul className="needs-list">{shown.map((line) => <Row key={line.key} line={line} />)}</ul> : empty ? <p className="faint">{empty}</p> : null}
    {attention.length > limit ? <button className="link-button needs-more" aria-expanded={all} onClick={() => setAll(!all)}>{all ? ui.needsYou.showFewer : ui.needsYou.showAll(attention.length)}</button> : null}
    {fresh.length ? <details className="needs-fresh">
      <summary><Icon name="check" size={13} /> {ui.needsYou.newResults(fresh.length)}<Icon name="chevron" size={12} /></summary>
      <ul className="needs-list quiet">{fresh.map((line) => <Row key={line.key} line={line} />)}</ul>
    </details> : null}
  </>;
}

/** Home's section: hidden when nothing waits; a failed read keeps the last list and says so. */
export function NeedsYou({ scope = {} }: { scope?: NeedsYouScope }) {
  const loaded = useNeedsYou(scope);
  const heading = useId();
  const value = loaded.value;
  if (!value && !loaded.error) return null;
  if (value && !value.items.length && !loaded.error) return null;
  const { count } = value ? needsYouGroups(value) : { count: 0 };
  return <section className="needs-you" aria-labelledby={heading} aria-busy={loaded.loading}>
    <div className="home-section-heading">
      <h2 id={heading}>{MARK.needs_you.label}{count ? <span className="needs-count">{count}</span> : null}</h2>
      {loaded.error ? <button className="button secondary small" disabled={loaded.loading} onClick={loaded.reload}>{loaded.loading ? common.actions.retrying : common.actions.retry}</button> : null}
    </div>
    {loaded.error ? <div className="needs-feedback"><span className="faint">{value ? ui.needsYou.lastList : ui.needsYou.unreadable}</span><ErrorNote error={loaded.error} /></div> : null}
    {value ? <NeedsYouRows list={value} viewKey="home" /> : null}
  </section>;
}
