// What can be done to one item of a project's contents, or to one of its folders, from its row in the Contents or the
// sidebar (platform design §194.4): the same menu in both places. Each item says what it does; what cannot be done to
// a kind says why in the menu instead of hiding it (an Artifact goes with its conversation; an agent's file is its).
import { useRef } from "react";
import { request } from "../api.ts";
import { navigate } from "../router.ts";
import { urlOf, type PageTarget } from "../../../src/shared/pages.ts";
import { announce, failed } from "./changes.ts";
import { Icon } from "./icons.tsx";
import { followRow } from "./memberDrag.ts";
import { MenuItem, MenuSection, MenuSeparator, RowMenu, SubMenu } from "./menu.tsx";
import { deleteNote, moveTo, type Placed, where } from "../pages/projectOps.ts";
import { common } from "../i18n/common.ts";
import { ui } from "../i18n/ui.ts";

const copy = ui.memberMenu;

/** The folders an item can move to, as a submenu's items: the project root first, nested folders indented, the one it
 *  is in checked and not choosable. */
export function FolderChoices({ folders, current, onPick }: { folders: readonly string[]; current: string | null; onPick(folder: string | null): void }) {
  return <>
    {[null, ...folders].map((folder) => (
      <MenuItem key={folder ?? ""} className="menu-folder" disabled={folder === current} onClick={() => onPick(folder)}>
        <span className="menu-folder-indent" style={{ width: ((folder?.split("/").length ?? 1) - 1) * 14 }} aria-hidden="true" />
        <Icon name={folder ? "folder" : "home"} size={13} /> <span>{folder ? folder.split("/").at(-1) : copy.projectRoot}</span>{folder === current ? <span className="menu-item-end"><Icon name="check" size={13} /></span> : null}
      </MenuItem>
    ))}
  </>;
}

export type MemberFacts = {
  /** Where the item sits now; null is the project root. */
  folder: string | null;
  target: PageTarget;
  /** An Artifact's conversation, which it goes with. */
  conversation?: { id: string; title?: string } | undefined;
  /** Who wrote a file: the user's notes can be deleted, an agent's file is its output. */
  by?: "agent" | "user" | undefined;
};

export function MemberMenu({ project, folders, member, facts }: { project: string; folders: readonly string[]; member: Placed; facts: MemberFacts }) {
  const trigger = useRef<HTMLButtonElement>(null);
  const act = async (what: string, run: () => Promise<unknown>) => {
    try { await run(); } catch (failure) { failed(what, failure); }
  };
  const copyLink = () => act(copy.couldNotCopyLink, async () => {
    await navigator.clipboard.writeText(new URL(urlOf(facts.target), location.origin).href);
    announce(copy.copiedLink(member.title));
  });
  return (
    <RowMenu label={ui.rowMenu.actionsFor(member.title)} title={copy.menuHint} triggerRef={trigger}>
      <SubMenu icon="folder" label={copy.moveTo}>
        <FolderChoices folders={folders} current={facts.folder} onPick={(folder) => { followRow(trigger.current, member); void act(copy.couldNotMove, () => moveTo(project, member, facts.folder, folder)); }} />
      </SubMenu>
      <MenuItem icon="link" onClick={() => void copyLink()}>{copy.copyLink}</MenuItem>
      {member.kind === "output" ? <>
        <MenuSeparator />
        <MenuSection label={copy.goesWithConversation}>
          {facts.conversation ? <MenuItem icon="chat" onClick={() => navigate({ page: "project", params: { id: project, read: `/c/${facts.conversation!.id}` } })}>
            {facts.conversation.title ? copy.openTitled(facts.conversation.title) : copy.openItsConversation}
          </MenuItem> : null}
        </MenuSection>
      </> : null}
      {member.kind === "file" && facts.by === "agent" ? <>
        <MenuSeparator />
        <MenuSection label={copy.agentWrote}>
          <MenuItem icon="copy" onClick={() => void act(copy.couldNotCopy, async () => {
            await request("POST", "/api/files/library", { path: member.ref });
            announce(copy.copiedToLibrary(member.title));
          })}>{copy.copyToLibrary}</MenuItem>
        </MenuSection>
      </> : null}
      {member.kind === "file" && facts.by === "user" ? <>
        <MenuSeparator />
        <MenuItem icon="trash" danger onClick={() => void act(copy.couldNotDelete, async () => {
          await deleteNote(member.ref, member.title);
          // What is deleted leaves the reading canvas with it; Undo brings it back to the Contents.
          if (new URLSearchParams(location.search).get("read") === urlOf(facts.target)) navigate({ page: "project", params: { id: project } });
        })}>{common.actions.delete}</MenuItem>
      </> : null}
    </RowMenu>
  );
}

export type FolderActions = {
  onNewConversation(folder: string): void;
  onNewNote(folder: string): void;
  onNewFolder(parent: string): void;
  onRename(folder: string): void;
  onDelete(folder: string): void;
};

/** Folders nest at most this deep (§131). */
export const FOLDER_DEPTH = 3;

export function FolderMenu({ path, actions, busy }: { path: string; actions: FolderActions; busy?: boolean }) {
  const run = (action: (folder: string) => void) => () => action(path);
  // The folder's row is a <summary>: a click on its menu must not also open or close the folder.
  return (
    <div className="row-menu" onClick={(event) => event.preventDefault()}>
      <RowMenu label={ui.rowMenu.folderActions(where(path))} title={copy.folderHint}>
        <MenuItem icon="chat" disabled={busy} onClick={run(actions.onNewConversation)}>{ui.rowMenu.newConversationHere}</MenuItem>
        <MenuItem icon="file" disabled={busy} onClick={run(actions.onNewNote)}>{copy.newNoteHere}</MenuItem>
        {path.split("/").length < FOLDER_DEPTH ? <MenuItem icon="folder" disabled={busy} onClick={run(actions.onNewFolder)}>{copy.newFolderInside}</MenuItem> : null}
        <MenuSeparator />
        <MenuItem icon="pencil" disabled={busy} onClick={run(actions.onRename)}>{common.actions.rename}</MenuItem>
        <MenuItem icon="trash" danger disabled={busy} onClick={run(actions.onDelete)}>{copy.deleteFolder}</MenuItem>
      </RowMenu>
    </div>
  );
}
