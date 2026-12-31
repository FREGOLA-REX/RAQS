// The page registry: one definition of the product's pages for the web router and the agent's UI tools.
// The agent names a page and its parameters; it never builds a URL.

import { RequestError } from "./errors.ts";

export type PageParam = { name: string; description: string; required: boolean };
export type PageDefinition = { title: string; description: string; params: readonly PageParam[] };

const param = (name: string, description: string, required = true): PageParam => ({ name, description, required });

export const PAGES = {
  home: { title: "Home", description: "Start from an idea or a document; recent work.", params: [] },
  conversation: {
    title: "Conversation",
    description: "A conversation with an agent; with at, opened at the message that delivered an output.",
    params: [param("id", "Conversation id"), param("at", "The message (entry id) to open at", false)],
  },
  projects: { title: "Projects", description: "Research lines: each keeps its conversations, reports, notes and measurement defaults together.", params: [] },
  project: {
    title: "Project",
    description: "One project: its conversations, reports, notes, sources, instructions and measurement defaults.",
    params: [param("id", "Project id (project-...)"), param("read", "A member to read beside the project's contents, as its page address (/studies/..., /artifacts/..., /resources/..., /notes?path=..., /c/...)", false), param("beside", "A second member read side by side with read, as its page address", false), param("folder", "A folder of the project's contents to show on its overview, as its path (Round 1, or Round 1/References)", false)],
  },
  documents: {
    title: "Documents",
    description: "Every document kept: materials in the Library, Artifacts (what agents delivered), and notes and files (the user's notes and the files agents wrote, each with the Artifacts that hold it), in every project, one project or none.",
    params: [param("type", "materials | artifacts | notes (notes and files); by default materials", false), param("scope", "A project id (project-...), or none for documents in no project; by default every project", false)],
  },
  artifacts: { title: "Documents", description: "Documents on its Artifacts view: what every conversation and project delivered: the results the platform measured, what agents submitted and replies the user saved, each with what goes with it: research reports, rankings and files.", params: [] },
  artifact: {
    title: "Artifact",
    description: "One output: what a piece of work delivered (a work unit's answer, a plan step, a reply, a campaign of automatic research), what it made, how it was reached and what it rests on.",
    params: [param("id", "Output id (output-...)"), param("publication", "Exact formal publication id (pub-...)", false)],
  },
  study: {
    title: "Research report",
    description: "One study's report: conclusion, setup, signal diagnostics, strategies with their full profile and trades, robustness.",
    params: [param("id", "Study id (study-...)"), param("run", "A run of the study to show in full (run-...); by default the selected or only strategy", false)],
  },
  strategies: {
    title: "Strategies",
    description: "Adopted strategies at a glance, and new strategies waiting for the user's decision.",
    params: [param("from", "Study id (study-...) the viewer opened this page from, to preserve a back-link to the report", false)],
  },
  strategy: {
    title: "Strategy",
    description: "One strategy: its figures in research and since, its portfolio over time with each rebalance and each stock's contribution, a new version waiting for the user, its automatic research, and its history with every study on it.",
    params: [param("id", "Strategy id (strategy-...)"), param("view", "overview | portfolio | improvement | history", false)],
  },
  resources: { title: "Documents", description: "Documents on its Materials view: saved sources (uploaded documents and web pages) kept in the Library.", params: [] },
  resource: {
    title: "Source",
    description: "One saved source with its section tree; can open the exact revision named by a citation.",
    params: [param("id", "Resource id (res-...)"), param("section", "Section id to open at", false), param("revision", "Immutable resource revision from its evidence reference; omitted opens the latest saved copy", false)],
  },
  data: { title: "Data", description: "Datasets, coverage and quality.", params: [] },
  market: {
    title: "Market",
    description: "One symbol's daily chart in a dataset, adjusted or traded prices; with a strategy or a run, its holding periods, each buy and sell, and its weight, from the run's own records.",
    params: [param("dataset", "Dataset id (data-...)"), param("symbol", "Symbol as the dataset names it, e.g. SH600000"), param("strategy", "A strategy whose trades to show (strategy-...)", false), param("run", "A specific run whose trades to show (run-...)", false), param("at", "A date to open the chart at (YYYY-MM-DD), such as a rebalance", false)],
  },
  dataset: { title: "Dataset", description: "One dataset's coverage, fields and quality.", params: [param("id", "Dataset id (data-...)")] },
  factors: { title: "Factors", description: "Every signal measured: each factor's definition, its evaluations by data and horizon, the strategies using it and how it held up since.", params: [] },
  factor: { title: "Factor", description: "One factor: its definition or code, every evaluation, how it held up since its evaluation, related factors and where it is used.", params: [param("id", "Factor id (factor-...)")] },
  note: { title: "Note", description: "One note kept in a project or a conversation, with its version history.", params: [param("path", "Canonical workspace_path returned by a file tool or files_find, including its conversation or project folder")] },
  agents: {
    title: "Agents",
    description: "Agents and building new ones; skills agents use; scoped memory and learning changes; plugins and connectors data comes from.",
    params: [param("tab", "agents | skills | memory | plugins | connectors | learning", false), param("skill", "A skill to open on the skills tab", false)],
  },
  agent: {
    title: "Agent",
    description: "One agent's workbench: its skills, connectors, the agents that report to it and its model, with the library to mount from.",
    params: [param("id", "Agent id: research-assistant, agent-builder or agent-...")],
  },
  schedules: { title: "Schedules", description: "Work on a clock: datasets refreshed and requests run by themselves, with their runs.", params: [] },
  settings: { title: "Settings", description: "Models, sign-in and preferences.", params: [] },
} as const satisfies Record<string, PageDefinition>;

export type PageName = keyof typeof PAGES;
export type PageTarget = { page: PageName; params: Record<string, string> };

export class PageError extends RequestError {}

/** Validate a target against the registry; the message is written for the agent that asked. */
export function checkTarget(page: string, params: Record<string, unknown> = {}): PageTarget {
  if (!(page in PAGES)) throw new PageError(`Unknown page ${page}; pages: ${Object.keys(PAGES).join(", ")}`);
  const definition: PageDefinition = PAGES[page as PageName];
  const known = new Set(definition.params.map((item) => item.name));
  const unknown = Object.keys(params).filter((name) => !known.has(name));
  if (unknown.length) throw new PageError(`Page ${page} has no parameter ${unknown.join(", ")}`);
  const checked: Record<string, string> = {};
  for (const item of definition.params) {
    const value = params[item.name];
    if (value === undefined || value === null || value === "") {
      if (item.required) throw new PageError(`Page ${page} needs ${item.name}: ${item.description}`);
      continue;
    }
    if (typeof value !== "string" || value.length > 200) throw new PageError(`${item.name} must be a short string`);
    checked[item.name] = value;
  }
  return { page: page as PageName, params: checked };
}

/** What the user is looking at, as a compact line the agent reads with their message. */
export function describeView(target: PageTarget, selection?: string): string {
  const params = Object.entries(target.params).map(([name, value]) => `${name}=${value}`).join(", ");
  const where = `${PAGES[target.page].title} (${target.page}${params ? `: ${params}` : ""})`;
  return selection ? `${where}; selected: ${selection.slice(0, 300)}` : where;
}

// URL mapping is shared by the browser and file receipts; one target has one address.
const PATHS: Record<PageName, { path: string; query?: string[] }> = {
  home: { path: "/" },
  conversation: { path: "/c/:id", query: ["at"] },
  projects: { path: "/projects" },
  project: { path: "/projects/:id", query: ["read", "beside", "folder"] },
  note: { path: "/notes", query: ["path"] },
  documents: { path: "/documents", query: ["type", "scope"] },
  artifacts: { path: "/artifacts" },
  artifact: { path: "/artifacts/:id", query: ["publication"] },
  study: { path: "/studies/:id", query: ["run"] },
  strategies: { path: "/strategies", query: ["from"] },
  strategy: { path: "/strategies/:id", query: ["view"] },
  resources: { path: "/resources" },
  resource: { path: "/resources/:id", query: ["section", "revision"] },
  data: { path: "/data" },
  dataset: { path: "/data/:id" },
  market: { path: "/market/:dataset/:symbol", query: ["strategy", "run", "at"] },
  factors: { path: "/factors" },
  factor: { path: "/factors/:id" },
  agents: { path: "/agents", query: ["tab", "skill"] },
  agent: { path: "/agents/:id" },
  schedules: { path: "/schedules" },
  settings: { path: "/settings" },
};

export function urlOf(target: PageTarget): string {
  const { path, query = [] } = PATHS[target.page];
  const filled = path.replace(/:([a-z]+)/g, (_, key: string) => encodeURIComponent(target.params[key] ?? ""));
  const search = new URLSearchParams(query.flatMap((key) => (target.params[key] ? [[key, target.params[key]!]] : [])));
  return search.size ? `${filled}?${search}` : filled;
}

export function parseUrl(pathname: string, search: string): PageTarget {
  const query = new URLSearchParams(search);
  for (const [page, { path, query: keys = [] }] of Object.entries(PATHS) as [PageName, { path: string; query?: string[] }][]) {
    const names: string[] = [];
    const pattern = new RegExp(`^${path.replace(/:([a-z]+)/g, (_, key: string) => (names.push(key), "([^/]+)"))}/?$`);
    const match = pattern.exec(pathname);
    if (!match) continue;
    const params: Record<string, string> = {};
    names.forEach((name, index) => (params[name] = decodeURIComponent(match[index + 1]!)));
    for (const key of keys) if (query.get(key)) params[key] = query.get(key)!;
    try {
      return checkTarget(page, params);
    } catch {
      break;
    }
  }
  return { page: "home", params: {} };
}

/** Links to registered pages written in text as Markdown, `[title](/address)` (platform design §134): how a message
 * references an object by its own page address. An address that names no page is not one. */
export function pageLinksIn(text: string): { title: string; target: PageTarget; index: number; length: number }[] {
  return [...text.matchAll(/\[([^\]\n]{1,200})\]\((\/[^)\s]{0,400})\)/g)].flatMap((match) => {
    const [path = "", search = ""] = match[2]!.split("?", 2);
    const target = parseUrl(path, search);
    return target.page === "home" && path !== "/" ? [] : [{ title: match[1]!.trim(), target, index: match.index!, length: match[0].length }];
  });
}

/** The Markdown link a reference is written as: its title in plain words (no brackets or line breaks) and its address. */
export function pageLinkText(title: string, target: PageTarget): string {
  return `[${title.replace(/[[\]\n\r]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 200) || PAGES[target.page].title}](${urlOf(target)})`;
}
