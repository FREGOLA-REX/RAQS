// The user's workspace files (notes, drafts, strategy and method specs) and their history. Agents read, write and
// edit them with pi's file tools inside one directory; every change records the content before and after in a
// content-addressed store outside that directory, so any version can be restored and a taken-back turn can undo
// the files it changed. Writes are not replay-safe: a call a crash interrupted is reported as interrupted, never redone.

import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { Context } from "@earendil-works/chord/context";
import { Type } from "@earendil-works/pi-ai";
import { defineDoc, defineExtension, defineTool, section, type Extension, type ToolExecutionApi, type ToolExecutionResult, type Tx, wrapTool } from "@earendil-works/pi-durable";
import { err, ok, ExecutionError, FileError, type Result } from "@earendil-works/pi-durable/env";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { createEditTool, createReadTool, createWriteTool } from "@earendil-works/pi-durable/tools";
import { urlOf } from "../shared/pages.ts";
import { BindingDoc } from "../agent/documents.ts";
import { bodyOf, FILE_VERSIONS_DIRECTORY, fileVersionHash, isFileVersionPath, isWorkFilePath, isWorkFolder, WORK_FILES_DIRECTORY, workFolder, type FileProducer, type FileSnapshot } from "../shared/file-version.ts";

const KEEP_VERSIONS = 50;

export type Version = {
  /** Content after the change; null when the file did not exist (deleted, or restored to absent). */
  sha: string | null;
  /** Content before the change. */
  before: string | null;
  at: number;
  by: "agent" | "user" | "revert";
  /** For a copy the user added to their Library: the output it was copied from. */
  from?: string;
  /** For a file that left with its conversation's move into a project: where it went, so what names it follows it. */
  moved?: string;
  conversation?: string;
  call?: string;
  tool?: string;
  /** For a body the platform derives: the key of the content it renders (§175). A write with the key of the version
   * before it is the same content rendered again, not a new version. */
  content?: string;
  /** Actual writer identity at this version, never the later publisher or current Agent configuration. */
  producer?: FileProducer;
  exported?: FileSnapshot["exported"];
  /** A readonly materialized view keeps its original identity, not the cache file's publisher. */
  snapshot?: FileSnapshot;
};

/** Where a file is now: through the moves recorded on its history. */
export function currentPath(files: Record<string, readonly Pick<Version, "sha" | "moved">[]>, path: string): string {
  let at = path;
  for (let hops = 0; hops < 8; hops++) {
    const last = files[at]?.at(-1);
    if (last?.sha !== null || !last.moved) break;
    at = last.moved;
  }
  return at;
}

export const FileHistoryDoc = defineDoc<{ files: Record<string, Version[]> }>({
  kind: "raqs.files",
  version: 1,
  scope: "session",
  initial: () => ({ files: {} }),
});

/** The full version this conversation last read or produced; retained across compaction and restart. */
export const FileObservationsDoc = defineDoc<{ files: Record<string, string>; reads?: Record<string, string> }>({
  kind: "raqs.file-observations", version: 1, scope: "conversation", history: "latest", fork: "current",
  initial: () => ({ files: {} }),
});

/**
 * A Node environment confined to one directory: paths outside it, or links leading out of it, are refused. Relative
 * paths resolve in the conversation's working folder inside it: its project's folder, or its own.
 */
export class WorkspaceEnv extends NodeExecutionEnv {
  private readonly root: string;

  constructor(root: string, cwd?: string) {
    const real = realpathSync(root);
    const folder = cwd ? resolve(real, cwd) : real;
    if (!inside(real, folder)) throw new FileError("permission_denied", `Outside the workspace: ${cwd}`, cwd ?? "");
    mkdirSync(folder, { recursive: true });
    super({ cwd: folder });
    this.root = real;
  }

  override async absolutePath(path: string, context: Context): Promise<Result<string, FileError>> {
    const resolved = await super.absolutePath(path, context);
    if (!resolved.ok) return resolved;
    return inside(this.root, resolved.value) ? resolved : err(new FileError("permission_denied", `Outside the workspace: ${path}`, path));
  }

  override async exec(_command: string | readonly string[], _options?: unknown, _context?: Context): Promise<Result<never, ExecutionError>> {
    return err(new ExecutionError("shell_unavailable", "The workspace runs no commands"));
  }
}

/** Whether a path stays under the (real) root once links in its existing part are resolved. */
function resolvedPath(path: string): string {
  let probe = resolve(path);
  const rest: string[] = [];
  while (!existsSync(probe) && probe !== dirname(probe)) {
    rest.unshift(probe.slice(dirname(probe).length + 1));
    probe = dirname(probe);
  }
  return join(realpathSync(probe), ...rest);
}

function inside(root: string, path: string): boolean {
  const within = relative(root, resolvedPath(path));
  return within === "" || (!within.startsWith("..") && !isAbsolute(within));
}

export class WorkspaceFiles {
  readonly root: string;
  private readonly objects: string;

  constructor(root: string, history: string) {
    mkdirSync(root, { recursive: true });
    this.objects = join(history, "objects");
    mkdirSync(this.objects, { recursive: true });
    this.root = realpathSync(root);
    this.sweepTrials();
  }

  /** Remove the overlays of trials nothing has written to for a day: a trial's files serve its own run only, and runs
   * end or are aborted without anyone to call back (at start, and whenever a trial starts an overlay). */
  sweepTrials(now = Date.now()): void {
    const base = join(this.root, TRIALS_DIRECTORY);
    if (!existsSync(base)) return;
    for (const name of readdirSync(base)) {
      const folder = join(base, name);
      if (now - newestWrite(folder) > TRIAL_KEEP_MS) rmSync(folder, { recursive: true, force: true });
    }
  }

  /** A workspace-relative path for a tool or API path, refusing anything outside the workspace. */
  path(path: string): string {
    const absolute = resolve(this.root, path);
    if (!inside(this.root, absolute)) throw new FileError("permission_denied", `Outside the workspace: ${path}`, path);
    return relative(this.root, absolute).split(sep).join("/");
  }

  /** Resolve links for authority checks without changing the established history key for ordinary files. */
  realPath(path: string): string {
    const at = this.path(path);
    return relative(this.root, resolvedPath(join(this.root, at))).split(sep).join("/");
  }

  /** Through the generic reader a Work's working folder is its own, and frozen views belong to the result or Output that
   * holds them; host readers keep direct access. */
  readable(path: string, conversation: string): string {
    const at = this.path(path), real = this.realPath(at), own = `${workFolder(conversation)}/`;
    for (const candidate of [at, real]) {
      if (candidate.startsWith(`${TRIALS_DIRECTORY}/`)) throw new FileError("permission_denied", "A trial's overlay is private to its run", at);
      if (isFileVersionPath(candidate)) throw new FileError("permission_denied", "A frozen file version is read through the result or Artifact that holds it", at);
      if (isWorkFilePath(candidate) && !candidate.startsWith(own)) throw new FileError("permission_denied", "Another Work's files are read through the exact file references it returned", at);
    }
    return at;
  }

  /** Reserved working files require their Work's authority; frozen views are never mutable workspace files. */
  mutable(path: string, workRoot?: string): string {
    const at = this.path(path), real = this.realPath(at);
    if (isFileVersionPath(at) || isFileVersionPath(real)) throw new FileError("permission_denied", "This is a frozen file version; create a new working copy to change it", at);
    if (workRoot) {
      if (!isWorkFolder(workRoot) || !at.startsWith(`${workRoot}/`) || !real.startsWith(`${workRoot}/`)) throw new FileError("permission_denied", "Write only within this Work's own folder", at);
    } else if (isWorkFilePath(at) || isWorkFilePath(real)) throw new FileError("permission_denied", "This file belongs to a Work's private working folder", at);
    return at;
  }

  /** Store the file's current content; null when it does not exist. */
  capture(path: string): string | null {
    const bytes = this.bytes(path);
    return bytes === null ? null : this.store(bytes);
  }

  digest(path: string): string | null {
    const bytes = this.bytes(path);
    return bytes === null ? null : createHash("sha256").update(bytes).digest("hex");
  }

  bytes(path: string): Buffer | null {
    const at = this.path(path), absolute = join(this.root, at);
    if (!existsSync(absolute) || !statSync(absolute).isFile()) return null;
    const bytes = readFileSync(absolute);
    this.checkView(at, bytes);
    return bytes;
  }

  store(content: Buffer | string): string {
    const sha = createHash("sha256").update(content).digest("hex");
    const target = join(this.objects, sha);
    if (!existsSync(target)) writeFileSync(target, content);
    return sha;
  }

  read(path: string): string | null {
    return this.bytes(path)?.toString("utf8") ?? null;
  }

  /** Use the SDK's normal file reader on the exact bytes approved for this call. */
  capturedReader(sha: string, context: Context) {
    if (!this.storedBytes(sha)) return Promise.resolve(err(new FileError("not_found", "The captured file version is unavailable", sha)));
    return new NodeExecutionEnv({ cwd: this.objects }).openBinaryReader(sha, { noFollow: true }, context);
  }

  private checkView(path: string, bytes: Buffer): void {
    const real = this.realPath(path);
    if (!isFileVersionPath(path) && !isFileVersionPath(real)) return;
    const sha = fileVersionHash(path) ?? fileVersionHash(real);
    if (!sha || createHash("sha256").update(bytes).digest("hex") !== sha) throw new FileError("invalid", "The frozen file view does not match its recorded version; no different content was returned", path);
  }

  /** A stored version's content, by its digest; null when it is not kept. */
  stored(sha: string): string | null {
    return this.storedBytes(sha)?.toString("utf8") ?? null;
  }

  storedBytes(sha: string): Buffer | null {
    if (!/^[0-9a-f]{64}$/.test(sha)) return null;
    const target = join(this.objects, sha);
    if (!existsSync(target)) return null;
    const bytes = readFileSync(target);
    if (createHash("sha256").update(bytes).digest("hex") !== sha) throw new FileError("invalid", "The stored file version failed its content integrity check", sha);
    return bytes;
  }

  snapshot(path: string, version?: Version): FileSnapshot {
    const at = this.path(path), absolute = join(this.root, at);
    if (!existsSync(absolute) || !lstatSync(absolute).isFile()) throw new FileError("not_found", "Choose a regular existing file", at);
    const bytes = readFileSync(absolute);
    this.checkView(at, bytes);
    const sha256 = this.store(bytes);
    const observed = version?.sha === sha256 ? version : undefined;
    if (observed?.snapshot) {
      if (observed.snapshot.sha256 !== sha256 || observed.snapshot.bytes !== bytes.length) throw new FileError("invalid", "The file snapshot's source and bytes disagree", at);
      this.snapshotBytes(observed.snapshot);
      return structuredClone(observed.snapshot);
    }
    const producer: FileProducer = observed?.producer ?? (observed ? { by: observed.by, ...(observed.conversation ? { conversation: observed.conversation } : {}), ...(observed.call ? { call: observed.call } : {}), ...(observed.tool ? { tool: observed.tool } : {}), at: observed.at } : { by: "unknown" });
    const snapshot = { path: at, name: basename(at), sha256, bytes: bytes.length, producer: structuredClone(producer), ...(observed?.exported ? { exported: structuredClone(observed.exported) } : {}) };
    this.snapshotBytes(snapshot);
    return snapshot;
  }

  snapshotBytes(snapshot: FileSnapshot): Buffer {
    const bytes = this.storedBytes(snapshot.sha256);
    if (!bytes || bytes.length !== snapshot.bytes) throw new FileError("not_found", "The exact stored file version is unavailable; no current file was substituted", snapshot.path);
    return bytes;
  }

  /** An immutable view over the existing content store, for selected inputs and adopted Output files. */
  materialize(snapshot: FileSnapshot): string {
    const bytes = this.snapshotBytes(snapshot);
    const producer = snapshot.producer;
    const origin = createHash("sha256").update(JSON.stringify([snapshot.path, producer.by, producer.conversation ?? null, producer.call ?? null, producer.at ?? null])).digest("hex");
    const name = basename(snapshot.name).replace(/[\\/\x00-\x1f]/g, "_");
    if (!name || name === "." || name === "..") throw new FileError("invalid", "The file version needs a regular name", snapshot.path);
    const at = `${FILE_VERSIONS_DIRECTORY}/${origin}/${snapshot.sha256}/${name}`, absolute = join(this.root, at);
    if (this.realPath(at) !== at) throw new FileError("permission_denied", "A frozen file view cannot follow a path alias", at);
    if (existsSync(absolute)) {
      if (!lstatSync(absolute).isFile() || createHash("sha256").update(readFileSync(absolute)).digest("hex") !== snapshot.sha256) throw new FileError("invalid", "The frozen file view changed; its original content remains in the version store", at);
    } else {
      mkdirSync(dirname(absolute), { recursive: true });
      writeFileSync(absolute, bytes, { flag: "wx" });
    }
    return at;
  }

  /** Put a stored version back (null removes the file); returns the content it replaced. */
  put(path: string, sha: string | null): string | null {
    const relativePath = this.mutable(path);
    const absolute = join(this.root, relativePath);
    const before = this.capture(relativePath);
    if (sha === null) {
      if (existsSync(absolute)) unlinkSync(absolute);
    } else {
      const bytes = this.storedBytes(sha);
      if (!bytes) throw new FileError("not_found", `No stored version ${sha}`, path);
      mkdirSync(dirname(absolute), { recursive: true });
      writeFileSync(absolute, bytes);
    }
    return before;
  }

  /** Final synchronous comparison and mutation, inside the SDK's existing per-file queue. */
  writeObserved(path: string, content: string | Uint8Array, expected: string | null, context: Context, workRoot?: string): Result<void, FileError> {
    try {
      const relativePath = this.mutable(path, workRoot);
      if (context.abortSignal?.aborted) return err(new FileError("aborted", "File write aborted", path));
      if (this.capture(relativePath) !== expected) return err(staleFile(relativePath));
      const absolute = join(this.root, relativePath);
      mkdirSync(dirname(absolute), { recursive: true });
      writeFileSync(absolute, content);
      return ok(undefined);
    } catch (error) {
      return err(error instanceof FileError ? error : new FileError("unknown", "Could not write the workspace file", path, error instanceof Error ? error : undefined));
    }
  }

  /** Files under `folder` (workspace-relative), or all of them. */
  list(folder?: string): { path: string; size: number; modified: number }[] {
    const out: { path: string; size: number; modified: number }[] = [];
    if (folder) {
      const start = join(this.root, this.path(folder));
      if (!existsSync(start)) return out;
    }
    const walk = (directory: string) => {
      for (const name of readdirSync(directory)) {
        if (name.startsWith(".")) continue;
        const absolute = join(directory, name);
        // Enumeration must not follow links outside the workspace or recurse into a link cycle.
        const info = lstatSync(absolute);
        if (info.isSymbolicLink()) continue;
        if (info.isDirectory()) walk(absolute);
        else out.push({ path: relative(this.root, absolute).split(sep).join("/"), size: info.size, modified: info.mtimeMs });
      }
    };
    walk(folder ? join(this.root, this.path(folder)) : this.root);
    return out.sort((a, b) => a.path.localeCompare(b.path));
  }

  /**
   * Move every file under `from` to the same place under `to`; a name already taken there gets a numbered suffix.
   * Returns what moved, for the history.
   */
  moveFolder(from: string, to: string): { from: string; to: string; sha: string }[] {
    this.mutable(from); this.mutable(to);
    const moved: { from: string; to: string; sha: string }[] = [];
    for (const item of this.list(from)) {
      const rest = item.path.slice(this.path(from).length + 1);
      let target = `${this.path(to)}/${rest}`;
      for (let n = 2; existsSync(join(this.root, target)); n += 1) target = `${this.path(to)}/${rest.replace(/(\.[^./]+)?$/, (ext) => ` (${n})${ext}`)}`;
      const sha = this.capture(item.path)!;
      mkdirSync(dirname(join(this.root, target)), { recursive: true });
      renameSync(join(this.root, item.path), join(this.root, target));
      moved.push({ from: item.path, to: target, sha });
    }
    return moved;
  }

  /** Append one version in a commit, keeping the most recent ones and the first, which says who created the file (an
   * agent's file is its output, the user's a note of theirs). */
  static async record(tx: Tx, path: string, version: Version): Promise<void> {
    const doc = await tx.doc(FileHistoryDoc);
    const versions = [...(doc.files[path] ?? []), version];
    doc.files[path] = versions.length > KEEP_VERSIONS ? [versions[0]!, ...versions.slice(-(KEEP_VERSIONS - 1))] : versions;
  }
}

const READ_GUIDE = `Workspace files: the user's notes, drafts and strategy or method specs. Read them with read; relative paths resolve in your working folder (your project's folder, or this conversation's own), and nothing outside the workspace is reachable. File receipts identify the canonical workspace_path for ui_open page=note and the note_url for Markdown links; these stay valid outside the current conversation.`;
const WRITE_GUIDE = `Keep what the user asks you to keep or will work with (notes, drafts, strategy write-ups) as files in your working folder, written for the user, with write and edit; use relative paths such as notes/<name>.md. Every change is versioned and can be restored, so edit files directly instead of pasting long drafts into the chat. Read an existing file before changing it; if its version changed, reread and reconcile the current original before trying again. Use the returned workspace_path when opening the saved note and note_url when linking it; the write argument itself is relative to your working folder. Working material for yourself or other agents does not belong there: it goes in your answer. A file that is what you deliver to the user (a report, a note, a table) you submit with output_submit once it is done: it then appears in their Artifacts. One you do not submit stays in this conversation's files. A backtest's records (its daily account, fills, holdings, trades) go into a file with records_export, which writes them as the platform recorded them; never copy records into a file yourself.`;

export type FileReadVersion = { path: string; realPath: string; sha256: string };
export type FileReadAccess = (api: ToolExecutionApi, versions: readonly FileReadVersion[], context: Context) => Promise<{
  visible: ReadonlySet<string>;
  record(paths: readonly string[]): Promise<void>;
}>;

/** read inside the workspace; another Work's working folder and frozen views stay with their owners' readers. */
export function workspaceReadExtension(files: WorkspaceFiles, access: FileReadAccess): Extension {
  return defineExtension({
    name: "workspace-read", tools: [createReadTool()], sections: [section("workspace_files", () => READ_GUIDE)],
    wraps: [wrapTool(createReadTool(), (tool) => ({ ...tool, execute: async (args, api, context) => {
      const path = await inFolder(files, args.path, api, context);
      const resolved = await api.env!.absolutePath(path, context);
      if (!resolved.ok) throw resolved.error;
      const workspacePath = files.readable(resolved.value, String(api.conversationId));
      const realPath = files.realPath(workspacePath);
      // A trial reads what it wrote, in its overlay, before the real file.
      const trial = await trialOf(api, context);
      const overlay = trial && trialPath(trial, workspacePath);
      const overlaySha = overlay ? files.capture(overlay) : null;
      const sha = overlaySha ?? files.capture(realPath);
      if (sha === null) throw new FileError("not_found", `No workspace file ${workspacePath}`, workspacePath);
      const grant = await access(api, [{ path: workspacePath, realPath, sha256: sha }], context);
      if (!grant.visible.has(workspacePath)) throw unreadableBody(workspacePath);
      const env = new Proxy(api.env!, { get(target, key) {
        if (key === "openBinaryReader") return (_path: string, _options: unknown, ctx: Context) => files.capturedReader(sha, ctx);
        const value = Reflect.get(target, key, target);
        return typeof value === "function" ? value.bind(target) : value;
      } });
      const at = overlaySha !== null && overlay ? overlay : workspacePath;
      const result = await tool.execute({ ...args, path }, { ...api, env }, context);
      if (result.isError) return result;
      if (files.realPath(workspacePath) !== realPath || files.digest(at) !== sha) throw staleFile(at);
      await grant.record([workspacePath]);
      if (at === workspacePath) {
        await api.commit(async (tx) => {
          const observed = await tx.doc(FileObservationsDoc, api.conversationId);
          observed.files[workspacePath] = sha;
          observed.reads = { ...(observed.reads ?? {}), [workspacePath]: sha };
        }, context);
      }
      return located(result, at, sha);
    } }))],
  });
}

function location(path: string) { return { workspace_path: path, note_url: urlOf({ page: "note", params: { path } }) }; }

/** Where a private trial's file work goes (B07b/X1, cf on §305's L2): a replayed turn runs in the folder of the turn it
 * replays, so its writes would land in the user's own files. They go to its overlay instead, read before the real file;
 * the real workspace is never written by a trial. A dot folder: no listing shows it. */
export const TRIALS_DIRECTORY = ".raqs-trials";
const TRIAL_KEEP_MS = 24 * 60 * 60 * 1000;
export const trialPath = (conversation: string, path: string) => `${TRIALS_DIRECTORY}/${conversation}/${path}`;

/** The conversation whose overlay a tool call works in, when it runs in a trial. */
async function trialOf(api: ToolExecutionApi, context: Context): Promise<string | undefined> {
  const binding = await api.snapshot(BindingDoc, api.conversationId, context);
  return binding?.trial ? (binding.overlay ?? String(api.conversationId)) : undefined;
}

function newestWrite(path: string): number {
  const stat = statSync(path);
  if (!stat.isDirectory()) return stat.mtimeMs;
  return readdirSync(path).reduce((latest, name) => Math.max(latest, newestWrite(join(path, name))), stat.mtimeMs);
}

/** A path for the file tools, which read it relative to the working folder: the workspace path the platform hands back
 * for a file in that folder is taken as the relative one it names (finding 110). A Work's reserved folder and an
 * output's body are named from the workspace root, as their receipts and output_read give them, whatever folder the
 * reader works in (§203.1; C03 on B07a: body_path read from a conversation's folder was not found). */
async function inFolder(files: WorkspaceFiles, path: string, api: ToolExecutionApi, context: Context): Promise<string> {
  if (isWorkFilePath(path) || bodyOf(path)) return join(files.root, path);
  const cwd = (await api.agent(context)).cwd;
  if (!cwd || isAbsolute(path)) return path;
  const folder = files.path(cwd);
  return folder && path.startsWith(`${folder}/`) ? path.slice(folder.length + 1) : path;
}

function located<R extends ToolExecutionResult>(result: R, path: string, sha?: string | null): R {
  const existingDetails = result.details && typeof result.details === "object" && !Array.isArray(result.details) ? result.details : {};
  return {
    ...result,
    details: { ...existingDetails, path, ...(sha === undefined ? {} : { file_sha256: sha }) },
    output: [...(result.output ?? []), { type: "text", text: JSON.stringify({ ...location(path), ...(sha === undefined ? {} : { file_sha256: sha }) }) }],
  };
}

function staleFile(path: string): FileError {
  return new FileError("invalid", `${path} changed since the version you read. Reread it and reconcile the current original before writing.`, path);
}

function unreadableBody(path: string): FileError {
  return new FileError("permission_denied", "This Artifact body cannot be used because its Work source is unavailable or no longer valid for this conversation", path);
}

/** Where a file says what a query asks: its workspace path, the line its best passage starts on, and that passage. */
export type FileHit = { path: string; sha256: string | null; line: number; excerpt: string };

/** Discover files already readable in a workspace conversation; frozen studies keep only their explicit readers. Files
 * whose name has every word come first; `contents` adds those whose text is about the query (the engine's retrieval
 * core, §69 step 4), each with the line to read from. */
export function workspaceFindExtension(files: WorkspaceFiles, access: FileReadAccess, contents?: (query: string) => Promise<FileHit[]>): Extension {
  return defineExtension({
    name: "workspace-find",
    tools: [defineTool({
      name: "files_find",
      description: "Find existing notes and drafts across this workspace, including other conversations and projects: by words in their name or path, and by what they say. Results include a path ready for read from your current folder, a stable workspace_path for identifying its source, and for a file found by its contents the line its passage starts on and the passage's opening. Missing a relative path in one conversation does not mean the file is absent elsewhere.",
      parameters: Type.Object({ query: Type.String({ minLength: 1, maxLength: 200 }), offset: Type.Optional(Type.Integer({ minimum: 0 })), limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 40 })) }),
      replay: "safe",
      execute: async (args, api, context) => {
        const terms = args.query.normalize("NFKC").toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
        const listed = files.list();
        const named = terms.length ? listed.filter((file) => terms.every((term) => file.path.normalize("NFKC").toLowerCase().includes(term))) : [];
        // A file the engine cannot read or a search that fails leaves the names: what this tool always found.
        const said = contents ? await contents(args.query).catch((): FileHit[] => []) : [];
        const byPath = new Map(listed.map((file) => [file.path, file] as const));
        const namedPaths = new Set(named.map(file => file.path));
        const hits = new Map(said.map(hit => [hit.path, hit] as const));
        const candidates: { file: (typeof listed)[number]; hit?: FileHit; named?: boolean }[] = [
          ...named.map(file => ({ file, named: true, hit: hits.get(file.path) })),
          ...said.filter(hit => byPath.has(hit.path) && !namedPaths.has(hit.path)).map(hit => ({ file: byPath.get(hit.path)!, hit })),
        ];
        const versions: FileReadVersion[] = [];
        const found = candidates.flatMap(({ file, hit, named }) => {
          try {
            const path = files.readable(file.path, String(api.conversationId));
            const realPath = files.realPath(path);
            const sha256 = files.digest(realPath);
            const excerpt = hit?.sha256 === sha256 ? hit : undefined;
            if (sha256 === null || (!named && !excerpt)) return [];
            versions.push({ path, realPath, sha256 });
            return [{ file, hit: excerpt }];
          } catch (error) {
            if (!(error instanceof FileError)) throw error;
            return [];
          }
        });
        const grant = versions.length ? await access(api, versions, context) : undefined;
        const visible = grant ? found.filter(({ file }) => grant.visible.has(file.path)) : found;
        const offset = args.offset ?? 0;
        const end = Math.min(visible.length, offset + (args.limit ?? 12));
        const cwd = files.path((await api.agent(context)).cwd ?? "");
        const page = visible.slice(offset, end);
        await grant?.record(page.map(({ file }) => file.path));
        const matches = page.map(({ file, hit }) => ({
          path: relative(join(files.root, cwd), join(files.root, file.path)).split(sep).join("/"),
          ...location(file.path),
          size: file.size,
          modified: file.modified,
          ...(hit ? { line: hit.line, excerpt: hit.excerpt } : {}),
        }));
        return { output: [{ type: "text", text: JSON.stringify({ matches, total: visible.length, next_offset: end < visible.length ? end : null }) }], details: { matches: matches.length } };
      },
    })],
  });
}

/** write and edit inside the workspace, each recording the content before and after; for agents the user talks to. */
export function workspaceWriteExtension(files: WorkspaceFiles, access: FileReadAccess): Extension {
  return defineExtension({
    name: "workspace-write",
    tools: [createWriteTool(), createEditTool()],
    wraps: [
      wrapTool(createWriteTool(), (tool) => ({ ...tool, description: `${tool.description} Read an existing file first; if it changed, reread and reconcile it.`, execute: async (args, api, context) => {
        const path = await inFolder(files, args.path, api, context);
        return versioned(files, "write", path, api, context, (at, checked) => tool.execute({ ...args, path: join(files.root, at) }, checked, context), undefined, access);
      } })),
      wrapTool(createEditTool(), (tool) => ({ ...tool, description: `${tool.description} Read an existing file first; if it changed, reread and reconcile it.`, execute: async (args, api, context) => {
        const path = await inFolder(files, args.path, api, context);
        return versioned(files, "edit", path, api, context, (at, checked) => tool.execute({ ...args, path: join(files.root, at) }, checked, context), undefined, access);
      } })),
    ],
    sections: [section("workspace_write", () => WRITE_GUIDE)],
  });
}

const WORK_WRITE_GUIDE = `Files this work delivers: create and revise them with write and edit in your own working folder, ${WORK_FILES_DIRECTORY}/<this work>; relative paths resolve there and nothing else in the workspace can be changed. Read each finished file back with read, using the workspace_path the write returned, then name the files you deliver with work_return. A request for an answer needs no file. These files are not yet the user's: whoever handed you the work decides what to deliver, so in your answer name each file you return rather than linking its working path.`;

/** Bytes as UTF-8 text, or undefined when they are not text (they do not round-trip, or hold a NUL). */
export function asText(bytes: Buffer): string | undefined {
  const text = bytes.toString("utf8");
  return Buffer.from(text, "utf8").equals(bytes) && !text.includes("\u0000") ? text : undefined;
}

/** Where a Work's file tool writes: a relative path resolves in the Work's own folder, which also bounds the write. */
export function workTarget(files: WorkspaceFiles, api: ToolExecutionApi, path: string): { root: string; absolute: string } {
  const root = workFolder(String(api.conversationId));
  const relativePath = isAbsolute(path) ? files.path(path) : path.startsWith(`${WORK_FILES_DIRECTORY}/`) ? path : `${root}/${path}`;
  return { root, absolute: join(files.root, files.mutable(relativePath, root)) };
}

/** Write and edit for a work unit, confined to its own working folder (platform design §203.1 step 1). */
export function workFilesExtension(files: WorkspaceFiles): Extension {
  const target = (api: ToolExecutionApi, path: string) => workTarget(files, api, path);
  const note = " Paths resolve in your own working folder; read a file back before returning it.";
  return defineExtension({
    name: "work-files",
    tools: [createWriteTool(), createEditTool()],
    wraps: [
      wrapTool(createWriteTool(), (tool) => ({ ...tool, description: `${tool.description}${note}`, execute: async (args, api, context) => {
        const { root, absolute } = target(api, args.path);
        return versioned(files, "write", absolute, api, context, (_path, checked) => tool.execute({ ...args, path: absolute }, checked, context), root);
      } })),
      wrapTool(createEditTool(), (tool) => ({ ...tool, description: `${tool.description}${note}`, execute: async (args, api, context) => {
        const { root, absolute } = target(api, args.path);
        return versioned(files, "edit", absolute, api, context, (_path, checked) => tool.execute({ ...args, path: absolute }, checked, context), root);
      } })),
    ],
    sections: [section("work_files", () => WORK_WRITE_GUIDE)],
  });
}

/** Run a tool that changes `target` (relative to the conversation's working folder), recording the content before and
 * after in the file's history under the tool's name; `run` is given the workspace path. A work unit passes its own
 * `workRoot`, which the final mutation boundary enforces. */
export async function versioned<R extends ToolExecutionResult>(files: WorkspaceFiles, tool: string, target: string, api: ToolExecutionApi, context: Context, run: (path: string, checked: ToolExecutionApi) => Promise<R>, workRoot?: string, access?: FileReadAccess): Promise<R> {
  // The tool resolves a relative path in the conversation's working folder; the history keys it by workspace path.
  if (!api.env) throw new FileError("not_supported", "No workspace environment", target);
  const resolved = await api.env.absolutePath(target, context);
  if (!resolved.ok) throw resolved.error;
  const trial = await trialOf(api, context);
  // A trial's own work folder is its own: a sandbox trial makes files there for its judge (§203.1, §208). Anywhere else,
  // such as the user's folder a replayed turn inherits, it writes in its overlay (§226).
  const path = files.path(resolved.value);
  const realPath = files.realPath(path);
  const overlay = trial && !path.startsWith(`${workFolder(trial)}/`) ? trialPath(trial, path) : undefined;
  const overlaySha = overlay ? files.capture(overlay) : null;
  const before = overlaySha ?? files.capture(realPath);
  if (access && before !== null && (tool === "edit" || overlay)) {
    const grant = await access(api, [{ path, realPath, sha256: before }], context);
    if (!grant.visible.has(path)) throw unreadableBody(path);
    if (tool === "edit") await grant.record([path]);
  }
  if (overlay) return inTrial(files, trial!, overlay, overlaySha === null ? before : null, api, run);
  let written: string | undefined;
  const remember = async (sha: string | null) => api.commit(async (tx) => {
    if (sha !== before) await WorkspaceFiles.record(tx, path, { sha, before, at: Date.now(), by: "agent", conversation: String(api.conversationId), call: api.callId, tool });
    if (sha !== null) (await tx.doc(FileObservationsDoc, api.conversationId)).files[path] = sha;
  }, context);
  const observed = (await api.snapshot(FileObservationsDoc, api.conversationId, context))?.files[path];
  if (before !== null && observed === undefined) throw new FileError("invalid", `Read ${path} before replacing an existing file.`, path);
  if (before !== null && observed !== before) throw staleFile(path);
  const env = new Proxy(api.env, { get(target, key) {
    if (key === "readTextFile" && access && tool === "edit" && before !== null) return async () => {
      const text = files.stored(before);
      return text === null ? err(staleFile(path)) : ok(text);
    };
    if (key === "writeFile") return async (targetPath: string, content: string | Uint8Array, ctx: Context) => {
      if (files.path(targetPath) !== path) return err(new FileError("permission_denied", "The write target changed", targetPath));
      const result = files.writeObserved(path, content, before, ctx, workRoot);
      if (result.ok) {
        written = files.store(Buffer.from(content));
        // Commit while the SDK still holds its existing mutation queue: another writer cannot be recorded as ours.
        await remember(written);
      }
      return result;
    };
    const value = Reflect.get(target, key, target);
    return typeof value === "function" ? value.bind(target) : value;
  } });
  const result = await run(path, { ...api, env });
  return located(result, path, written);
}

/** A trial's write or edit, in its overlay: an edit of a real file starts from the real text; nothing enters the
 * workspace's history, and the read-before-write checks of shared files do not apply to a run's private copy. */
async function inTrial<R extends ToolExecutionResult>(files: WorkspaceFiles, trial: string, at: string, seed: string | null, api: ToolExecutionApi, run: (path: string, checked: ToolExecutionApi) => Promise<R>): Promise<R> {
  if (!existsSync(join(files.root, TRIALS_DIRECTORY, trial))) files.sweepTrials();
  if (seed && files.digest(at) === null) files.put(at, seed);
  const env = new Proxy(api.env!, { get(target, key) {
    if (key === "writeFile") return async (targetPath: string, content: string | Uint8Array) => {
      if (files.path(targetPath) !== at) return err(new FileError("permission_denied", "The write target changed", targetPath));
      files.put(at, files.store(Buffer.from(content)));
      return ok(undefined);
    };
    const value = Reflect.get(target, key, target);
    return typeof value === "function" ? value.bind(target) : value;
  } });
  const result = await run(at, { ...api, env });
  return located(result, at, files.capture(at));
}
