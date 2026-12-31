// One original file reader shared by the note and its navigation context.
import { get, type Query } from "../api.ts";
import { useLoad } from "./kit.tsx";
import type { FileHolder } from "./outputs.tsx";

export type FileVersion = { sha: string | null; before: string | null; at: number; by: "agent" | "user" | "revert"; from?: string; conversation?: string; tool?: string };
/** With what holds the file (§132): the Artifact whose platform copy it is, or those whose text it is or that carry it. */
type NoteFile = { path: string; text: string | null; versions: FileVersion[]; artifact?: string; held?: FileHolder[] };

export function useNoteFile(path?: string) {
  const read: Query<NoteFile | undefined> | (() => Promise<undefined>) = path
    ? get<NoteFile>(`/api/files/content?path=${encodeURIComponent(path)}`)
    : () => Promise.resolve(undefined);
  return useLoad(read, [path]);
}
