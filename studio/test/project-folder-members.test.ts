// A folder's members are never lost to the newest-outputs cut (review of §131/§193, 2026-10-30): an output placed in a
// folder but older than the newest listed is read by its id, and one that cannot be read is named as such, so neither
// the agent's project context nor project_folder leaves it out silently.
import assert from "node:assert/strict";
import { test } from "node:test";
import { folderMembers, projectOutputCatalog } from "../src/agent/project.ts";
import type { EngineClient, OutputView, ProjectView } from "../src/engine/client.ts";

test("an output placed in a folder beyond the newest listed is still a member, by its own read", async () => {
  const project = {
    id: "project-1", sources: [], studies: [], strategies: [], folders: ["Round 1"],
    placements: [
      { kind: "output", ref: "out-new", folder: "Round 1" },
      { kind: "output", ref: "out-old", folder: "Round 1" },
      { kind: "output", ref: "out-gone", folder: "Round 1" },
    ],
  } as unknown as ProjectView;
  const asked: string[] = [];
  const engine = {
    outputs: async (filter: { ids?: string }) => {
      const ids = (filter.ids ?? "").split(",");
      asked.push(...ids);
      return { outputs: ids.includes("out-old") ? [{ id: "out-old", title: "Round 1 plan, first draft" } as OutputView] : [], total: 1, next_offset: null };
    },
  } as unknown as EngineClient;
  const { titles } = await projectOutputCatalog(engine, project, [{ id: "out-new", title: "Round 1 plan" } as OutputView]);
  assert.deepEqual(asked.sort(), ["out-gone", "out-old"], "only the placed outputs the listing missed are read, by their ids in one read");
  const members = folderMembers(project, titles, new Map(), new Set());
  assert.deepEqual(members.map((member) => [member.ref, member.title]), [["out-new", "Round 1 plan"], ["out-old", "Round 1 plan, first draft"], ["out-gone", "(cannot be read now)"]]);
});

test("a deleted note keeps its placement for Undo and is not a member", () => {
  const project = {
    id: "project-1", sources: [], studies: [], strategies: [], folders: ["Round 1"],
    placements: [
      { kind: "file", ref: "projects/project-1/kept.md", folder: "Round 1" },
      { kind: "file", ref: "projects/project-1/deleted.md", folder: "Round 1" },
    ],
  } as unknown as ProjectView;
  const members = folderMembers(project, new Map(), new Map(), new Set(["projects/project-1/kept.md"]));
  assert.deepEqual(members.map((member) => [member.ref, member.title]), [["projects/project-1/kept.md", "kept.md"]]);
});
