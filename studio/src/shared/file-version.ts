/** Content identity and observed production facts; handing a file on never changes its producer. */
export type FileProducer = {
  by: "agent" | "user" | "revert" | "unknown";
  conversation?: string;
  request?: string;
  node?: string;
  call?: string;
  tool?: string;
  at?: number;
  /** The Work that made it: its starter's conversation and the unit name there. */
  work?: { parent: string; unit: string };
};

export type FileSnapshot = {
  path: string;
  name: string;
  sha256: string;
  bytes: number;
  producer: FileProducer;
  exported?: { artifact: string; records: string; rows: number; columns: string[] };
};

export type WorkFile = FileSnapshot & { role: "main" | "attachment"; from?: string };

export const WORK_FILES_DIRECTORY = ".raqs-work";
export const FILE_VERSIONS_DIRECTORY = ".raqs-versions";
export const workFolder = (conversation: string): string => `${WORK_FILES_DIRECTORY}/${conversation}`;
export const isWorkFolder = (path: string): boolean => /^\.raqs-work\/[1-9][0-9]*$/.test(path);
export const isWorkFilePath = (path: string): boolean => path === WORK_FILES_DIRECTORY || path.startsWith(`${WORK_FILES_DIRECTORY}/`);
export const isFileVersionPath = (path: string): boolean => path === FILE_VERSIONS_DIRECTORY || path.startsWith(`${FILE_VERSIONS_DIRECTORY}/`);

/** Where output bodies live: one folder per conversation at the workspace root, so a project move does not move them. */
export const BODY_FOLDER = "outputs";

/** Where an output's body is kept. */
export function bodyPath(conversation: string, output: string): string {
  return `${BODY_FOLDER}/${conversation}/${output}.md`;
}

/** The output whose body a workspace path is, if it is one: the platform wrote it, and it is read as that Artifact. */
export function bodyOf(path: string): string | undefined {
  return new RegExp(`^${BODY_FOLDER}/[^/]+/(output-[0-9a-f]{16})\\.md$`).exec(path)?.[1];
}

/** A readonly view names both its original path identity and exact content, independent of a mutable working path. */
export function fileVersionHash(path: string): string | undefined {
  const parts = path.split("/");
  return parts.length === 4 && parts[0] === FILE_VERSIONS_DIRECTORY && /^[a-f0-9]{64}$/.test(parts[1]!) && /^[a-f0-9]{64}$/.test(parts[2]!) && Boolean(parts[3]) && ![".", ".."].includes(parts[3]!) ? parts[2] : undefined;
}
