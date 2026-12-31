// Project identity and shared reading UI; editing stays in the Projects route.
import { type ConversationSummary, get } from "../api.ts";
import { pageLink } from "../router.ts";
import { Icon } from "./icons.tsx";
import type { FileHolder } from "./outputs.tsx";
import { useLoad } from "./kit.tsx";
import { ui } from "../i18n/ui.ts";

/** A workspace file; `by` is who created it: an agent's is its output (Artifacts), the user's a note of theirs. */
export type Note = { path: string; size: number; modified: number; by: "agent" | "user"; artifact?: string; held?: FileHolder[] };
export type ProjectStudy = { study_id: string; title: string | null; objective: string; kind: string; state: string; experiments: number; created: number; verdict: string | null };
export type Project = {
  id: string;
  name: string;
  description: string;
  dataset: string | null;
  defaults: Record<string, unknown>;
  preferences: string;
  state: "active" | "archived";
  created: number;
  updated: number;
  studies: ProjectStudy[];
  sources: { id: string; title: string }[];
  datasets: string[];
  strategies?: { proposal_id: string; strategy: string; name: string; state: string }[];
  experiments: number;
  /** Added by the studio: the project's conversations and the notes in its folder. */
  conversations: ConversationSummary[];
  notes: Note[];
  folder: string;
  /** The user's folders and where members sit (platform design §131); no placement is the project root. */
  folders: string[];
  placements: Placement[];
};
/** A project as the list reads it (platform design §193.9 P6): its own fields with counts, not its conversations and
 * notes, which only its own read carries. */
export type ProjectSummary = Omit<Project, "conversations" | "notes"> & { counts: { conversations: number; notes: number } };
export type PlacedKind = "conversation" | "resource" | "study" | "output" | "file" | "strategy";
export type Placement = { kind: PlacedKind; ref: string; folder: string };

/** A note's name for a reader: its path inside its folder, without the folder. */
/** A note as a reader names it: its file name without folders or extension, words spaced, first letter capital. */
export const noteName = (path: string, folder?: string) => {
  const inside = folder && path.startsWith(`${folder}/`) ? path.slice(folder.length + 1) : path;
  const words = (inside.split("/").at(-1) ?? inside).replace(/\.(md|markdown|txt)$/i, "").replace(/[-_]+/g, " ").trim();
  return words ? words.charAt(0).toUpperCase() + words.slice(1) : inside;
};

/** Project names by id, archived ones included: the global pages link back to where an object is used. */
export function useProjectNames(): Map<string, string> {
  const active = useLoad(get<{ projects: ProjectSummary[] }>("/api/projects"), []);
  const archived = useLoad(get<{ projects: ProjectSummary[] }>("/api/projects?archived=1"), []);
  return new Map([...(active.value?.projects ?? []), ...(archived.value?.projects ?? [])].map((project) => [project.id, project.name]));
}

/** Where an object is used: a link to each project, for lists on the global pages. */
export function UsedIn({ projects, names }: { projects?: string[]; names: Map<string, string> }) {
  const known = (projects ?? []).filter((id) => names.has(id));
  if (!known.length) return null;
  return (
    <span className="used-in">
      {known.map((id) => (
        <a
          key={id}
          className="used-in-link"
          title={ui.projects.usedIn(names.get(id)!)}
          {...pageLink({ page: "project", params: { id } })}
        >
          <Icon name="folder" size={12} />
          {names.get(id)}
        </a>
      ))}
    </span>
  );
}
