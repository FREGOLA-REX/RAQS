// An adopted asset's versions, newest first: return to one, or retire the asset when it can be retired. Work already
// running keeps its version.

import { type ReactNode, useLayoutEffect, useRef } from "react";
import { get, request } from "../api.ts";
import { pageLink } from "../router.ts";
import { Details, ErrorNote, Spinner, useLoad, when } from "../ui/kit.tsx";
import { origin } from "../ui/names.ts";
import { useViewState } from "../ui/viewState.ts";
import { assets } from "../i18n/assets.ts";
import { common } from "../i18n/common.ts";
import { english } from "../i18n/words.ts";
import { confirmDialog } from "../ui/ConfirmDialog.tsx";

const copy = assets.lineage;

export type AssetVersion = { version: string; parent: string | null; created: number; active: boolean; source: string | null; reason?: string | null; asset?: { kind: string; scope: string; content: Record<string, unknown> } };
type History = { id: string; active: string | null; versions: AssetVersion[] };

type Props = { id: string } & ({ readOnly: true; content?(version: AssetVersion): ReactNode } | { readOnly?: false; retireNote?: string; onChange(): void; onError(error: unknown): void });

function VersionContent({ id, version, number, content }: { id: string; version: AssetVersion; number: number; content(version: AssetVersion): ReactNode }) {
  const [open, setOpen] = useViewState(`asset-version-text:${JSON.stringify([id, version.version])}`, () => false);
  return <Details title={copy.readVersion(number)} open={open} onOpenChange={setOpen}>{content(version)}</Details>;
}

export function Versions(props: Props) {
  const { id } = props;
  const retireNote = props.readOnly ? undefined : props.retireNote;
  const history = useLoad(get<History>(`/api/assets/${id}`), [id]);
  const region = useRef<HTMLDivElement>(null);
  const [reading, setReading] = useViewState<{ top: number; version: string | null; offset: number }>(`asset-version-reading:${JSON.stringify([id, props.readOnly === true])}`, () => ({ top: 0, version: null, offset: 0 }));
  useLayoutEffect(() => {
    const box = region.current;
    if (!box) return;
    const anchor = [...box.querySelectorAll<HTMLElement>(":scope > [data-version]")].find((element) => element.dataset.version === reading.version);
    box.scrollTop = anchor ? box.scrollTop + anchor.getBoundingClientRect().top - box.getBoundingClientRect().top + reading.offset : reading.top;
    // Restore on returning to this view, not on each scroll or same-object refresh.
  }, [id, props.readOnly, Boolean(history.value)]);
  const remember = () => {
    const box = region.current;
    if (!box) return;
    const top = box.getBoundingClientRect().top;
    const anchor = [...box.querySelectorAll<HTMLElement>(":scope > [data-version]")].find((element) => element.getBoundingClientRect().bottom > top + 1);
    const next = { top: box.scrollTop, version: anchor?.dataset.version ?? null, offset: anchor ? top - anchor.getBoundingClientRect().top : 0 };
    setReading((previous) => previous.top === next.top && previous.version === next.version && previous.offset === next.offset ? previous : next);
  };
  const act = async (path: string, body: Record<string, unknown>) => {
    if (props.readOnly) return;
    try {
      await request("POST", path, body);
      history.reload();
      props.onChange();
    } catch (failure) {
      props.onError(failure);
    }
  };
  const feedback = history.error ? <div className="stack"><span className="faint">{history.value ? copy.versionsStale : copy.versionsUnreadable}</span><ErrorNote error={history.error} /><button className="button secondary small" disabled={history.loading} onClick={history.reload}>{history.loading ? common.actions.retrying : copy.retryVersions}</button></div> : null;
  if (!history.value) return feedback ?? <div className="row faint" role="status"><Spinner /> {copy.readingVersions}</div>;
  const versions = history.value.versions;
  // The change just made can be taken back in one step: the version before it comes back in use.
  const latest = versions[0];
  const previous = latest?.active && latest.parent ? versions.find((item) => item.version === latest.parent) : undefined;
  return (
    <div className="stack" style={{ gap: 6 }}>
      {feedback}
      {!props.readOnly && previous ? (
        <div className="row">
          <button className="button secondary small" onClick={() => act(`/api/assets/${id}/rollback`, { version: previous.version, reason: english(assets).lineage.undid(latest!.reason ?? english(assets).lineage.lastChange) })}>
            {copy.undo}
          </button>
          {latest!.reason ? <span className="faint">{latest!.reason}</span> : null}
        </div>
      ) : null}
      {versions.length ? <div ref={region} className="version-history" role="region" aria-label={copy.versionHistory} tabIndex={0} onScroll={remember}>{versions.map((item, index) => (
        <div key={item.version} data-version={item.version} className="version-history-item"><div className="row between">
          <span className={item.active ? "" : "faint"}>
            {copy.version(versions.length - index)} · {when(item.created)}
            {item.active ? <> <span className="history-current" style={{ marginLeft: 6 }}>{copy.current}</span></> : null}
            {item.reason ? <> <span style={{ marginLeft: 8 }}>{item.reason}</span></> : null}
            {item.source?.startsWith("study-") ? (
              <> <a className="link-button" style={{ marginLeft: 8 }} {...pageLink({ page: "study", params: { id: item.source } })}>
                {copy.sourceStudy}
              </a></>
            ) : item.source && !item.reason ? (
              <> <span className="faint" style={{ marginLeft: 8 }}>{origin(item.source)}</span></>
            ) : null}
          </span>
          {props.readOnly || item.active ? null : (
            <button className="button quiet small" onClick={() => act(`/api/assets/${id}/rollback`, { version: item.version })}>
              {copy.useThis}
            </button>
          )}
        </div>{props.readOnly && props.content ? <VersionContent id={id} version={item} number={versions.length - index} content={props.content} /> : null}</div>
      ))}</div> : <span className="faint">{copy.noVersions}</span>}
      {!props.readOnly && history.value.active && retireNote ? (
        <div className="row">
          <button className="button quiet small" onClick={() => void confirmDialog(retireNote).then((ok) => { if (ok) void act(`/api/assets/${id}/retire`, {}); })}>
            {copy.retire}
          </button>
        </div>
      ) : null}
    </div>
  );
}
