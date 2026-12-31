// What can be done to one project from its row in the sidebar, as a conversation's row offers its own: start a
// conversation in it, rename it, archive it. Each item says what it does; archiving keeps everything and can be undone.
import { useRef, useState } from "react";
import { request } from "../api.ts";
import type { ProjectSummary } from "./projects.tsx";
import { MenuItem, MenuSeparator, RowMenu } from "./menu.tsx";
import { common } from "../i18n/common.ts";
import { ui } from "../i18n/ui.ts";
import { isImeComposing } from "./ime.ts";

export type ProjectActions = {
  onNewConversation(project: ProjectSummary): void;
  onRename(project: ProjectSummary): void;
  onArchive(project: ProjectSummary): Promise<void>;
};

export function ProjectMenu({ project, actions }: { project: ProjectSummary; actions: ProjectActions }) {
  return (
    <RowMenu label={ui.rowMenu.actionsFor(project.name)} title={ui.projectMenu.menuHint}>
      <MenuItem icon="plus" onClick={() => actions.onNewConversation(project)}>{ui.rowMenu.newConversationHere}</MenuItem>
      <MenuItem icon="pencil" onClick={() => actions.onRename(project)}>{common.actions.rename}</MenuItem>
      <MenuSeparator />
      <MenuItem icon="archive" onClick={() => void actions.onArchive(project)}>{ui.projectMenu.archiveProject}</MenuItem>
    </RowMenu>
  );
}

/** A project's name edited in place: Enter keeps it, Escape leaves it as it was. */
export function ProjectNameEditor({ project, onDone }: { project: ProjectSummary; onDone(saved: boolean): void }) {
  const [text, setText] = useState(project.name);
  const [error, setError] = useState<string>();
  const doneRef = useRef(false);
  const finish = (saved: boolean) => {
    if (doneRef.current) return;
    doneRef.current = true;
    onDone(saved);
  };
  const save = async () => {
    if (doneRef.current) return;
    const name = text.trim();
    if (!name || name === project.name) return finish(false);
    doneRef.current = true;
    try {
      await request("PUT", `/api/projects/${project.id}`, { name, description: project.description, dataset: project.dataset, defaults: project.defaults, preferences: project.preferences });
      onDone(true);
    } catch (failure) {
      doneRef.current = false;
      setError(failure instanceof Error ? failure.message : String(failure));
    }
  };
  return (
    <input
      className="input title-editor"
      autoFocus
      value={text}
      aria-label={ui.rowMenu.newNameFor(project.name)}
      aria-invalid={error ? true : undefined}
      title={error}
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

/** A right click on a row opens the row's own menu, as Finder and LangAlpha's sidebar do. */
export function openRowMenu(event: React.MouseEvent<HTMLElement>) {
  const trigger = event.currentTarget.querySelector<HTMLButtonElement>('button[aria-haspopup="menu"]');
  if (!trigger) return;
  event.preventDefault();
  if (trigger.getAttribute("aria-expanded") !== "true") trigger.click();
}
