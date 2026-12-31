// The user's agent organization, owned by the engine's asset plane (platform design §40): who is in the structure and
// on which line, each member's role, each coordinator's routing, each line's handoff, and what each agent has mounted.
// The Research Assistant is its root and Agent Builder a built-in child; an adopted agent out of the structure keeps its
// node and is handed no work. The user's own edits apply at once.

import { searchTerms } from "../shared/search-terms.ts";

export const ROOT = "research-assistant";
export const BUILDER = "agent-builder";
export const PLANNER = "agent-planner";

/** Direct reports threshold: up to 3 reports render in full in the cached prompt section; beyond 3, the cached section
 * carries a compact 1-line index of ALL direct reports (zero tail drop) and the per-turn request note expands Top-3. */
export const FULL_REPORTS_THRESHOLD = 3;
export const TOP_REPORTS = 3;

/** A reporting line's handoff: what the agent above hands over with the work, and what comes back. */
export type Handoff = { brief: string; returns: string };
/** What a member owns in the organization and what it leaves to others. */
export type Role = { owns: string[]; notOwns: string[] };
export type OrganizationNode = { parent: string | null; role?: Role | null; mounts: string[]; connectors?: string[]; mount_all?: boolean; excluded?: string[]; routing?: string; handoff?: Handoff | null; gate_reports?: boolean };
export type MountCard = { ref: string; id: string; kind: string; name: string; scope: string; sources?: string[]; boundaries?: string[] };

/** An agent that reports to a node: its role and the handoff on that line. */
export type Report = { id: string; name: string; role?: Role | null; handoff: Handoff | null };
/** A node authorized for dispatch from the caller (direct report or ROOT cross-layer descendant). */
export type DispatchTarget = {
  id: string;
  name: string;
  parent: string;
  depth: number;
  direct: boolean;
  path: string[];
  role?: Role | null;
  handoff: Handoff | null;
  hands_work?: boolean;
  gate_reports?: boolean;
};
/** A descendant blocked from direct cross-layer dispatch because an ancestor manager sets `gate_reports = true`. */
export type GatedTarget = { id: string; name: string; parent: string; via: string; via_name: string; path: string[] };
export type NodeView = {
  node: string;
  version: string | null;
  hands_work: boolean;
  gate_reports?: boolean;
  in_structure: boolean;
  role: Role | null;
  routing: string;
  reports: Report[];
  dispatchable?: DispatchTarget[];
  gated?: GatedTarget[];
  mounts: MountCard[];
  connectors: { id: string; name: string; mcp?: boolean }[];
  tools_off: string[];
};
export type SkillPage = { skill: string; name: string; when_to_use: string; part: string; text: string; next_offset: number | null; files: string[] };
export type Organization = {
  max_depth: number;
  version: string | null;
  root: string;
  nodes: { id: string; name: string; built_in: boolean; parent: string | null; children: string[]; in_structure: boolean; role: Role | null; mount_all: boolean; excluded: string[]; mounts: { id: string; name: string; kind: string }[]; plugins?: { id: string; name: string }[]; connectors: { id: string; name: string }[]; hands_work: boolean; routes: boolean; gate_reports?: boolean; handoff: Handoff | null }[];
  skills: { id: string; name: string; kind: string; scope: string; readers?: Record<string, string[]> }[];
  /** Installed plugins and their declared members. An attachment provides the skills. */
  plugins?: { id: string; name: string; skills: string[]; agents?: string[] }[];
  connectors: { id: string; name: string; provides: string; needs: string | null; tools: string[] }[];
  tree: { nodes: Record<string, OrganizationNode> };
};

/** Structural Skill readers, including access through a Plugin or mount_all. */
export function mountedOn(organization: Pick<Organization, "skills">, skill: string): string[] {
  return Object.keys(organization.skills.find((item) => item.id === skill)?.readers ?? {});
}

/** Authorized dispatch targets for `node`, excluding Agent Builder. Uses engine-computed `dispatchable` when present
 * (including ROOT cross-layer descendants), otherwise projects direct `reports`. */
export function dispatchableTargets(node: NodeView): DispatchTarget[] {
  if (node.dispatchable) return node.dispatchable.filter((target) => target.id !== BUILDER);
  return node.reports
    .filter((report) => report.id !== BUILDER)
    .map((report) => ({
      id: report.id,
      name: report.name,
      parent: node.node,
      depth: 1,
      direct: true,
      path: [node.node, report.id],
      role: report.role ?? null,
      handoff: report.handoff,
    }));
}

/** One compact 1-line summary of a direct report: guarantees zero tail truncation regardless of roster size. */
export function reportIndexLine(report: Report): string {
  const summary = report.role?.owns.join("; ").slice(0, 140) ?? "";
  return `- ${report.name} (${report.id})${summary ? ` — ${summary}` : ""}`;
}

/** Full role & handoff contract for a direct report. */
export function reportDetailBlock(report: Report): string {
  return [
    `- ${report.name} (${report.id})`,
    ...(report.role ? [`  Owns: ${report.role.owns.join("; ")}`, `  Leaves to others: ${report.role.notOwns.join("; ")}`] : []),
    ...(report.handoff?.brief ? [`  Hand it: ${report.handoff.brief}`] : []),
    ...(report.handoff?.returns ? [`  It hands back: ${report.handoff.returns}`] : []),
  ].join("\n");
}

const viaLabel = (target: DispatchTarget, names: ReadonlyMap<string, string>): string => {
  const parentName = names.get(target.parent);
  return parentName && parentName !== target.parent ? `${parentName} (${target.parent})` : target.parent;
};

const targetIndexLine = (target: DispatchTarget, names: ReadonlyMap<string, string>): string => {
  if (target.direct) return reportIndexLine(target);
  const summary = target.role?.owns.join("; ").slice(0, 140) ?? "";
  return `- ${target.name} (${target.id}, via ${viaLabel(target, names)})${summary ? ` — ${summary}` : ""}`;
};

const targetDetailBlock = (target: DispatchTarget, names: ReadonlyMap<string, string>): string => {
  if (target.direct) return reportDetailBlock(target);
  return [
    `- ${target.name} (${target.id}, via ${viaLabel(target, names)})`,
    ...(target.role ? [`  Owns: ${target.role.owns.join("; ")}`, `  Leaves to others: ${target.role.notOwns.join("; ")}`] : []),
    ...(target.handoff?.brief ? [`  Hand it: ${target.handoff.brief}`] : []),
    ...(target.handoff?.returns ? [`  It hands back: ${target.handoff.returns}`] : []),
  ].join("\n");
};

/** Okapi BM25 ranking of dispatch targets against a request's words (Latin singularized tokens + CJK bigrams). */
export function rankReports<T extends Report>(query: string, reports: readonly T[], limit = TOP_REPORTS): T[] {
  const direct = reports.filter((item) => item.id !== BUILDER);
  const asked = [...new Set(searchTerms(query))];
  if (!asked.length || !direct.length) return [];
  const docs = direct.map((report, index) => {
    const nameText = `${report.name} ${report.id.replace(/^agent-/, "").replaceAll("-", " ")}`;
    const bodyText = [
      nameText,
      ...(report.role?.owns ?? []),
      ...(report.handoff?.brief ? [report.handoff.brief] : []),
      ...(report.handoff?.returns ? [report.handoff.returns] : []),
    ].join(" ");
    return { report, index, named: new Set(searchTerms(nameText)), terms: searchTerms(bodyText) };
  });
  const average = docs.reduce((sum, doc) => sum + doc.terms.length, 0) / Math.max(1, docs.length);
  return docs
    .map((doc) => {
      let score = 0;
      for (const term of asked) {
        const frequency = doc.terms.filter((value) => value === term).length;
        if (!frequency) continue;
        const containing = docs.filter((other) => other.terms.includes(term)).length;
        const idf = Math.log(1 + (docs.length - containing + 0.5) / (containing + 0.5));
        score += idf * ((frequency * 2.2) / (frequency + 1.2 * (0.25 + (0.75 * doc.terms.length) / Math.max(1, average))));
        if (doc.named.has(term)) score += 1.5 * idf;
      }
      return { report: doc.report, score, index: doc.index };
    })
    .filter((item) => item.score > 0)
    .sort((a, b) => b.score - a.score || a.index - b.index)
    .slice(0, limit)
    .map((item) => item.report);
}

/** Stable cached prompt section (`section("organization")`): full details when dispatchable targets <= 3; compact 1-line
 * index of ALL targets when > 3 so provider prompt caching stays warm and no report is silently truncated. */
export function organizationSection(
  routing: string,
  reports: readonly Report[],
  dispatchable?: readonly DispatchTarget[],
  gated?: readonly GatedTarget[],
): string {
  const parts: string[] = [];
  if (routing) parts.push(`[Your routing in the user's organization: who gets which work, what you hand along with it, when you come back to the user. Set by the user or adopted from learning; follow it unless the user asks otherwise:\n${routing}]`);
  const direct = reports.filter((item) => item.id !== BUILDER);
  const allTargets = dispatchable ? dispatchable.filter((item) => item.id !== BUILDER) : [];
  const indirect = allTargets.filter((item) => !item.direct);
  const total = direct.length + indirect.length;
  const names = new Map<string, string>([
    ...direct.map((item) => [item.id, item.name] as const),
    ...allTargets.map((item) => [item.id, item.name] as const),
  ]);
  if (direct.length > 0 && total <= FULL_REPORTS_THRESHOLD) {
    parts.push(["[Your reports: hand one work it owns with work_start, or start a general work unit when none fits. Put what it needs in the objective, and check what comes back against what it hands back.]", ...direct.map(reportDetailBlock)].join("\n"));
  } else if (direct.length > 0 && total > FULL_REPORTS_THRESHOLD) {
    parts.push([`[Your reports (${direct.length} direct reports; hand one work it owns with work_start, or start a general work unit when none fits. Full role & handoff contracts for the best matches to each request appear below, or inspect others with agents_find):]`, ...direct.map(reportIndexLine)].join("\n"));
  }
  if (indirect.length > 0 && total <= FULL_REPORTS_THRESHOLD) {
    parts.push([
      "[Cross-layer specialists you may dispatch directly with work_start for focused single-leaf work when inputs are ready and no multi-step subdomain orchestration is needed (otherwise assign their manager):]",
      ...indirect.map((target) => targetDetailBlock(target, names)),
    ].join("\n"));
  } else if (indirect.length > 0 && total > FULL_REPORTS_THRESHOLD) {
    parts.push([
      `[Cross-layer specialists (${indirect.length} indirect specialists you may dispatch directly for focused leaf work; full role & handoff contracts for the best matches appear below):]`,
      ...indirect.map((target) => targetIndexLine(target, names)),
    ].join("\n"));
  }
  if (gated?.length) {
    const byManager = new Map<string, GatedTarget[]>();
    for (const item of gated) {
      byManager.set(item.via, [...(byManager.get(item.via) ?? []), item]);
    }
    parts.push([
      "[Gated reporting lines (these managers gate their reports; dispatch through the manager, never directly to their reports):]",
      ...[...byManager.entries()].map(
        ([via, items]) => `- Under ${items[0]!.via_name} (${via}): ${items.map((item) => `${item.name} (${item.id})`).join(", ")} — dispatch through ${via}`,
      ),
    ].join("\n"));
  }
  return parts.join("\n\n");
}

/** Dynamic per-request expansion (`beforeRequest`): expands Top-3 relevant reports/specialists when total targets > 3. */
export function organizationRelevantNote(
  query: string,
  reports: readonly Report[],
  dispatchable?: readonly DispatchTarget[],
): string {
  const direct = reports.filter((item) => item.id !== BUILDER);
  const pool: DispatchTarget[] = dispatchable
    ? dispatchable.filter((item) => item.id !== BUILDER)
    : direct.map((item) => ({ ...item, parent: "", depth: 1, direct: true, path: [item.id] }));
  if (pool.length <= FULL_REPORTS_THRESHOLD || !query.trim()) return "";
  const matched = rankReports(query, pool, TOP_REPORTS);
  if (!matched.length) return "";
  const names = new Map<string, string>([
    ...direct.map((item) => [item.id, item.name] as const),
    ...pool.map((item) => [item.id, item.name] as const),
  ]);
  const hasIndirect = matched.some((item) => !item.direct);
  const header = hasIndirect
    ? "[Direct reports & cross-layer specialists most relevant to this request — full role & handoff contracts:]"
    : "[Direct reports most relevant to this request — full role & handoff contracts:]";
  return [header, ...matched.map((item) => targetDetailBlock(item, names))].join("\n");
}

/** Combined organization view (cached section + optional query-ranked expansion). */
export function organizationNote(
  routing: string,
  reports: readonly Report[],
  query = "",
  dispatchable?: readonly DispatchTarget[],
  gated?: readonly GatedTarget[],
): string {
  return [organizationSection(routing, reports, dispatchable, gated), organizationRelevantNote(query, reports, dispatchable)].filter(Boolean).join("\n\n");
}
