// A project in the sidebar: its row (open its overview, start a conversation in it, rename or archive it) and, opened,
// its contents exactly as its page's Contents shows them (maintainer 2026-10-30), each opening in the project's reading canvas.
import type { ReactNode } from "react";
import type { ConversationSummary } from "../api.ts";
import type { Placing } from "./ConversationMenu.tsx";
import { useDropTarget } from "./memberDrag.ts";
import { pageLink } from "../router.ts";
import { Icon } from "./icons.tsx";
import { openRowMenu, type ProjectActions, ProjectMenu, ProjectNameEditor } from "./ProjectMenu.tsx";
import { ProjectRows } from "./ProjectRows.tsx";
import type { ProjectSummary } from "./projects.tsx";
import "./sidebar-project.css";
import { ui } from "../i18n/ui.ts";

const copy = ui.sidebarProject;

export function SidebarProject({ project, current, active, expanded, renaming, actions, conversations, conversationMenu, renamingConversation, onConversationRenamed, onToggle, onRenamed }: {
  project: ProjectSummary;
  /** The object shown now, as the tree read's `objectKey` names it (`conversation:12`, `artifact:output-…`). */
  current?: string;
  /** Whether the project's own overview is what is open now. */
  active: boolean;
  expanded: boolean;
  renaming: boolean;
  actions: ProjectActions;
  conversations: ReadonlyMap<string, ConversationSummary>;
  conversationMenu(conversation: ConversationSummary, placing?: Placing): ReactNode;
  /** The conversation being renamed in place, if any. */
  renamingConversation?: string | undefined;
  onConversationRenamed(): void;
  onToggle(): void;
  onRenamed(): void;
}) {
  // The project's own row is its root while one of its items is dragged (§194.6).
  const root = useDropTarget(project.id, null, "sidebar");
  return (
    <div className="nav-project">
      <div className={`nav-row${active ? " active" : ""}`} onContextMenu={openRowMenu} {...root.props}>
        <button className="icon-button small nav-disclosure" aria-expanded={expanded} title={expanded ? copy.hideContents : copy.showContents} onClick={onToggle}>
          <Icon name="chevron" size={12} />
        </button>
        {renaming ? <ProjectNameEditor project={project} onDone={onRenamed} /> : <>
          <a className="nav-item nav-conversation" {...pageLink({ page: "project", params: { id: project.id } })} title={copy.overview(project.name)}>
            <Icon name="folder" size={14} />
            <span className="nav-title">{project.name}</span>
            {root.label ? <span className="drop-label" data-same={root.label === "Already here" || undefined}>{root.label === "Already here" ? copy.alreadyAtRoot : copy.moveToRoot}</span> : null}
          </a>
          <button className="icon-button small nav-row-action" title={copy.newConversationIn(project.name)} aria-label={copy.newConversationIn(project.name)} onClick={() => actions.onNewConversation(project)}>
            <Icon name="plus" size={16} />
          </button>
          <ProjectMenu project={project} actions={actions} />
        </>}
      </div>
      {expanded ? <ProjectRows project={project.id} {...(current ? { current } : {})} conversations={conversations} conversationMenu={conversationMenu} {...(renamingConversation ? { renaming: renamingConversation } : {})} onRenamed={onConversationRenamed} /> : null}
    </div>
  );
}
