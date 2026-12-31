// What can be done to one conversation, from its row in the sidebar or a project's Contents: rename, pin, move to a
// folder of its project, to another project or out of one, archive and delete. Each item says what it does; moving and
// renaming can be undone (§194.5); deleting asks first and says what stays.

import { useRef, useState } from "react";
import { type ConversationSummary, request } from "../api.ts";
import type { ProjectSummary } from "./projects.tsx";
import { Icon } from "./icons.tsx";
import { MenuItem, MenuSection, MenuSeparator, RowMenu, SubMenu } from "./menu.tsx";
import { FolderChoices } from "./MemberMenu.tsx";
import { moveConversation, moveTo, renameConversation } from "../pages/projectOps.ts";
import { followRow } from "./memberDrag.ts";
import { common } from "../i18n/common.ts";
import { ui } from "../i18n/ui.ts";
import { confirmDialog } from "./ConfirmDialog.tsx";
import { isImeComposing } from "./ime.ts";

const copy = ui.conversationMenu;

export type ConversationActions = {
  onRename(): void;
  onArchive(conversation: ConversationSummary): Promise<void>;
  onChanged(message?: string): void;
  onDeleted(conversation: ConversationSummary): void;
  onError(message: string): void;
};

/** Where the conversation sits in its project's folders, when its row is one of the project's. */
export type Placing = { project: string; folders: readonly string[]; folder: string | null };

export function ConversationMenu({ conversation, projects, actions, placing }: { conversation: ConversationSummary; projects: ProjectSummary[]; actions: ConversationActions; placing?: Placing }) {
  const trigger = useRef<HTMLButtonElement>(null);
  const act = async (run: () => Promise<unknown>, done?: string) => {
    try {
      await run();
      actions.onChanged(done);
    } catch (failure) {
      actions.onError(failure instanceof Error ? failure.message : String(failure));
    }
  };
  const patch = (body: Record<string, unknown>) => request("PATCH", `/api/conversations/${conversation.id}`, body);
  const here = projects.find((project) => project.id === conversation.project);
  const elsewhere = projects.filter((project) => project.id !== conversation.project && project.state === "active");
  const remove = async () => {
    const sure = await confirmDialog(copy.deleteConfirm(conversation.title));
    if (!sure) return;
    try {
      await request("DELETE", `/api/conversations/${conversation.id}`);
      actions.onDeleted(conversation);
    } catch (failure) {
      actions.onError(failure instanceof Error ? failure.message : String(failure));
    }
  };
  return (
    <div className="row-menu">
      {/* Pinning is one click on the row, as Codex's sidebar offers it; the rest are in the menu. */}
      <button type="button" className={`icon-button small nav-row-action nav-row-pin${conversation.pinned ? " on" : ""}`} aria-pressed={Boolean(conversation.pinned)} title={conversation.pinned ? copy.unpin : copy.pinToTop} aria-label={conversation.pinned ? copy.unpinItem(conversation.title) : copy.pinItem(conversation.title)} onClick={() => void act(() => patch({ pinned: !conversation.pinned }))}>
        <Icon name="pin" size={15} />
      </button>
      <RowMenu label={ui.rowMenu.actionsFor(conversation.title)} title={copy.menuHint} triggerRef={trigger}>
        <MenuItem icon="pencil" onClick={() => actions.onRename()}>{common.actions.rename}</MenuItem>
        <MenuItem icon="pin" onClick={() => void act(() => patch({ pinned: !conversation.pinned }))}>{conversation.pinned ? copy.unpin : copy.pin}</MenuItem>
        {conversation.agent !== "forge" ? (
          <>
            <MenuSeparator />
            <MenuSection label={here ? here.name : copy.noProject}>
              {placing ? (
                <SubMenu icon="folder" label={copy.moveToFolder}>
                  <FolderChoices folders={placing.folders} current={placing.folder} onPick={(folder) => { followRow(trigger.current, { kind: "conversation", ref: conversation.id }); void act(() => moveTo(placing.project, { kind: "conversation", ref: conversation.id, title: conversation.title }, placing.folder, folder)); }} />
                </SubMenu>
              ) : null}
              {elsewhere.length ? (
                <SubMenu icon="layers" label={copy.moveToProject}>
                  {elsewhere.map((project) => (
                    <MenuItem key={project.id} onClick={() => void act(() => moveConversation(conversation, project, here?.name))}>{project.name}</MenuItem>
                  ))}
                </SubMenu>
              ) : null}
              {here ? (
                <MenuItem icon="close" title={copy.removeHint} onClick={() => void act(() => moveConversation(conversation, null, here.name))}>{copy.removeFromProject}</MenuItem>
              ) : null}
            </MenuSection>
          </>
        ) : null}
        <MenuSeparator />
        <MenuItem icon={conversation.archived ? "restore" : "archive"} onClick={() => void actions.onArchive(conversation)}>{conversation.archived ? common.actions.restore : common.actions.archive}</MenuItem>
        <MenuItem icon="trash" danger onClick={() => void remove()}>{common.actions.delete}</MenuItem>
      </RowMenu>
    </div>
  );
}

/** A conversation's title edited in place: Enter keeps it, Escape leaves it as it was. */
export function TitleEditor({ conversation, onDone }: { conversation: ConversationSummary; onDone(saved: boolean): void }) {
  const [text, setText] = useState(conversation.title);
  const doneRef = useRef(false);
  const finish = (saved: boolean) => {
    if (doneRef.current) return;
    doneRef.current = true;
    onDone(saved);
  };
  const save = async () => {
    if (doneRef.current) return;
    const title = text.trim();
    if (!title || title === conversation.title) return finish(false);
    doneRef.current = true;
    await renameConversation(conversation, title);
    onDone(true);
  };
  return (
    <input
      className="input title-editor"
      autoFocus
      value={text}
      maxLength={200}
      aria-label={copy.titleLabel}
      onChange={(event) => setText(event.target.value)}
      onBlur={() => void save()}
      onKeyDown={(event) => {
        if (isImeComposing(event)) return;
        if (event.key === "Enter") { event.preventDefault(); void save(); }
        if (event.key === "Escape") { event.preventDefault(); finish(false); }
      }}
    />
  );
}
