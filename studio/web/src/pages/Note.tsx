// One note in a project or a conversation, each change a version. A note the user created is theirs (Library): they
// edit it and restore its versions. A document an agent wrote is that agent's output (Artifacts): the user changes it by
// asking the agent, or adds a copy of their own to the Library (platform design §41).

import { useMemo } from "react";
import { request } from "../api.ts";
import { pageLink } from "../router.ts";
import { Card, ErrorNote, Page, Spinner, useLoad, when } from "../ui/kit.tsx";
import type { Project } from "../ui/projects.tsx";
import { FileContent } from "../assets/FileContent.tsx";
import { useViewState } from "../ui/viewState.ts";
import { DraftConflict } from "../ui/TextEditor.tsx";
import { LibraryCopy } from "../ui/LibraryCopy.tsx";
import { FileDownload } from "../ui/Export.tsx";
import { FileHolders } from "../ui/outputs.tsx";
import { ReaderAside, useAsideHosted } from "../ui/ReaderAside.tsx";
import { type FileVersion as Version, useNoteFile } from "../ui/noteFile.ts";
import { formatOf } from "../../../src/shared/formats.ts";
import { isFileVersionPath, isWorkFilePath } from "../../../src/shared/file-version.ts";
import { common } from "../i18n/common.ts";
import { localeTag } from "../i18n/locale.ts";
import { projects } from "../i18n/projects.ts";

const copy = projects.note;
const BY: Record<Version["by"], string> = copy.by;
const sourceOutput = (version: Version | undefined): string | undefined => version?.from && /^output-[0-9a-f]{16}$/.test(version.from) ? version.from : undefined;

/** Where a note lives: its project, its conversation, or the earlier notes kept at the top level. */
function home(path: string): { project?: string; conversation?: string; name: string } {
  const project = /^projects\/([^/]+)\/(.+)$/.exec(path);
  if (project) return { project: project[1]!, name: project[2]! };
  const conversation = /^conversations\/([^/]+)\/(.+)$/.exec(path);
  if (conversation) return { conversation: conversation[1]!, name: conversation[2]! };
  return { name: path };
}

export function Note({ path }: { path: string }) {
  const file = useNoteFile(path);
  const where = home(path);
  const project = useLoad(() => (where.project ? request<Project>("GET", `/api/projects/${where.project}`) : Promise.resolve(undefined)), [where.project]);
  const [view, setView] = useViewState<{ draft?: { text: string; base: string | null }; saving?: boolean; restoring?: { sha: string | null }; error?: unknown; notice?: string; older: boolean }>(`note:${path}`, () => ({ older: false }));
  const lock = useMemo(() => ({ pending: false }), [path]);
  // In a project's canvas the versions sit in the canvas's side panel (§131 addendum), not under the text.
  const hosted = useAsideHosted();
  // Where its saved versions are, said only when it has some.
  const listed = !file.value?.versions.length ? "" : hosted ? copy.listedAside : copy.listedBelow;
  const setError = (error: unknown) => setView((previous) => ({ ...previous, error }));
  const editing = view.draft?.text;
  const conflict = !!view.draft && !!file.value && view.draft.base !== file.value.text;
  const busy = Boolean(view.saving || view.restoring || lock.pending);
  // Who created it decides whose it is: the oldest version comes last. Frozen .raqs-versions snapshots and .raqs-work folders are always read-only.
  const frozen = isFileVersionPath(path);
  const agents = file.value?.versions.at(-1)?.by === "agent" || isWorkFilePath(path);
  const readOnly = agents || frozen;
  const source = sourceOutput(file.value?.versions.at(-1));
  const kind = copy.kinds[formatOf(path) === "markdown" ? "note" : "file"];
  const title = /^\s*#{1,3}[ \t]+([^\r\n]+)/.exec(file.value?.text ?? "")?.[1]?.trim() || where.name.split("/").at(-1)!.replace(/\.md$/i, "");
  const save = async () => {
    if (!view.draft || busy || conflict || file.error || !file.value) return;
    lock.pending = true;
    const submitted = view.draft;
    setView((previous) => ({ ...previous, saving: true, error: undefined, notice: undefined }));
    try {
      await request("POST", "/api/files/save", { path, text: submitted.text });
      setView((previous) => ({ ...previous, draft: previous.draft === submitted ? undefined : previous.draft, notice: copy.saved(kind) }));
      file.reload();
    } catch (failure) {
      setError(failure);
    } finally {
      lock.pending = false;
      setView((previous) => ({ ...previous, saving: false }));
    }
  };
  const restore = async (sha: string | null) => {
    if (busy || view.draft || file.error || !file.value) return;
    lock.pending = true;
    setView((previous) => ({ ...previous, restoring: { sha }, error: undefined, notice: undefined }));
    try {
      await request("POST", "/api/files/restore", { path, sha });
      file.reload();
      setView((previous) => ({ ...previous, notice: sha === null ? copy.restoredAbsent(kind) : copy.restoredSelected }));
    } catch (failure) {
      setView((previous) => ({ ...previous, error: failure }));
    } finally {
      lock.pending = false;
      setView((previous) => ({ ...previous, restoring: undefined }));
    }
  };
  const back = where.project ? (
    <a className="link-button" {...pageLink({ page: "project", params: { id: where.project! } })}>
      {project.value?.name ?? common.pages.project}
    </a>
  ) : where.conversation ? (
    <a className="link-button" {...pageLink({ page: "conversation", params: { id: where.conversation! } })}>
      {copy.fromConversation}
    </a>
  ) : (
    <a className="link-button" {...pageLink({ page: "documents", params: { type: "notes" } })}>{common.pages.documents}</a>
  );
  const versions = file.value?.versions ?? [];
  const versionRows = (entries: Version[], offset: number) => entries.map((version, index) => <div key={`${version.at}-${index}`} className="choice">
    <div className="stack" style={{ gap: 0 }}>
      <span>{sourceOutput(version) ? <a className="link-button" {...pageLink({ page: "artifact", params: { id: sourceOutput(version)! } })}>{copy.copiedArtifact}</a> : version.from ? copy.copiedFile : BY[version.by]}{version.tool ? (version.tool === "write" ? copy.written : copy.edited) : ""}</span>
      <span className="faint"><time dateTime={new Date(version.at).toISOString()} title={new Date(version.at).toLocaleString(localeTag)}>{when(version.at)}</time>{version.sha === null ? copy.fileAbsent : ""}</span>
    </div>
    {offset + index === 0 ? <span className="badge">{copy.current}</span> : readOnly ? null : <button className="button secondary small" disabled={Boolean(busy || view.draft || file.error)} onClick={() => void restore(version.sha)}>{view.restoring?.sha === version.sha ? copy.restoring : version.sha === null ? copy.restoreDeletion : copy.restoreVersion}</button>}
  </div>);
  return (
    <Page
      title={title}
      subtitle={<>{back} · {!file.value ? copy.readingKind(kind) : frozen ? <>{copy.frozenKind(kind)}{file.value.artifact || file.value.held?.length ? <>{copy.separator}<FileHolders held={file.value.held ?? []} artifact={file.value.artifact} /></> : null}</> : agents ? <>{file.value.artifact || file.value.held?.length ? copy.agentsKind(kind) : copy.agentsWorkingFile}{copy.separator}<FileHolders held={file.value.held ?? []} artifact={file.value.artifact} /></> : file.value.held?.length ? <>{copy.yourKind(kind)}{copy.separator}<FileHolders held={file.value.held} />{listed}</> : `${copy.yourKind(kind)}${listed}`}{source ? <> · <a className="link-button" {...pageLink({ page: "artifact", params: { id: source } })}>{copy.sourceArtifact}</a></> : null}</>}
      actions={
        <div className="row wrap">
        {file.value && file.value.text !== null && editing === undefined ? <FileDownload path={path} text={file.value.text} /> : null}
        {readOnly ? (
          <LibraryCopy source={{ file: path }} disabled={!!file.error || file.value?.text === null} />
        ) : file.value && file.value.text !== null && editing === undefined ? (
          <button className="button secondary small" disabled={busy || !!file.error} onClick={() => setView((previous) => ({ ...previous, draft: { text: file.value!.text!, base: file.value!.text! }, error: undefined, notice: undefined }))}>
            {copy.edit}
          </button>
        ) : null}
        </div>
      }
    >
      <ErrorNote error={file.error ?? view.error} />
      {file.error ? <button className="button secondary small" onClick={file.reload}>{copy.retry(kind)}</button> : null}
      {view.restoring || view.notice ? <span className="faint" role="status">{view.restoring ? copy.restoringNote : view.notice}</span> : null}
      {file.loading && file.value ? <div className="faint" role="status">{copy.readingStored(kind)}</div> : null}
      {file.loading && !file.value ? <Spinner /> : null}
      {frozen ? <div className="notice-bar">{copy.frozenNotice}</div> : agents ? <div className="notice-bar">{copy.agentNotice}</div> : null}
      <Card>
        {file.value?.text === null ? <div className="faint">{file.value.versions.length ? copy.absent(kind, hosted ? copy.versionsPlace : copy.versionBelow) : copy.notFound(kind)}</div> : null}
        {editing !== undefined ? (
          <div className="stack" style={{ gap: 8 }}>
            {conflict && !view.saving ? <DraftConflict current={file.value?.text ?? copy.deleted} disabled={busy || !!file.error} onUseCurrent={() => setView((previous) => ({ ...previous, draft: undefined, error: undefined }))} onKeep={() => setView((previous) => ({ ...previous, draft: { ...previous.draft!, base: file.value?.text ?? null }, error: undefined }))} /> : null}
            <textarea className="input note-editor" value={editing} disabled={busy} maxLength={500_000} onChange={(event) => { const text = event.target.value; setView((previous) => ({ ...previous, draft: { ...previous.draft!, text }, error: undefined })); }} aria-label={copy.text} />
            <div className="row" style={{ gap: 8 }}>
              <button className="button small" disabled={busy || conflict || !!file.error || !file.value} onClick={() => void save()}>
                {view.saving ? common.actions.saving : common.actions.save}
              </button>
              <button className="button quiet small" disabled={busy} onClick={() => setView((previous) => ({ ...previous, draft: undefined, error: undefined }))}>
                {common.actions.cancel}
              </button>
            </div>
          </div>
        ) : file.value?.text === "" ? (
          <div className="faint">{copy.empty(kind)}</div>
        ) : file.value?.text ? (
          <FileContent path={path} text={file.value.text} source={false} pageTitle={title} outline />
        ) : null}
      </Card>
      <details className="more"><summary>{copy.details}</summary><code>{path}</code></details>
      {versions.length ? (
        <ReaderAside asideKey="Versions" label={copy.versions} defaultOpen={false}><Card title={hosted ? undefined : copy.versions}>
          {versionRows(versions.slice(0, 5), 0)}
          {versions.length > 5 ? <details className="more" open={view.older} onToggle={(event) => { const older = event.currentTarget.open; setView((previous) => previous.older === older ? previous : { ...previous, older }); }}><summary>{copy.earlier(versions.length - 5)}</summary>{versionRows(versions.slice(5), 5)}</details> : null}
        </Card></ReaderAside>
      ) : null}
    </Page>
  );
}
