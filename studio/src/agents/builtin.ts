// The platform's built-in agents (the Strategy Researcher, the Planner): agents like any the user builds, their
// definition and their Playbook two assets (platform design §39.1), so the user can change their model and mounts and
// learning can propose better versions of their Playbooks. The platform installs the first version of each and keeps
// its own versions current, but leaves alone any version someone else made.

import { isDeepStrictEqual } from "node:util";
import { EngineError, type EngineClient } from "../engine/client.ts";
import { errorFields, logger } from "../log.ts";
import { type AgentDefinition, playbookAsset, playbookId, toAsset } from "./roster.ts";

const log = logger("builtin");

/** Install a built-in agent if it was never installed, and bring the platform's own versions up to date: its
 * definition, its Playbook and its role. */
export async function ensureBuiltin(engine: EngineClient, id: string, definition: AgentDefinition): Promise<void> {
  const { asset, playbook, role } = toAsset(definition);
  // A Playbook the migration made from the definition's instructions was written by whoever wrote that definition.
  const made = await install(engine, id, asset, "platform");
  await install(engine, playbookId(id), playbookAsset(definition.name, playbook), made);
  // Its role is its node's and follows the platform's as its definition does; the engine keeps one the user or
  // learning set.
  try {
    await engine.setRole(id, role, `The ${definition.name}'s role, as the platform ships it`, "platform");
  } catch (error) {
    log.warn("built-in role not set", { agent: id, ...errorFields(error) });
  }
}

/** Install/update a batch of built-in agents concurrently for independent assets + playbooks, then update
 * organization roles sequentially ONLY where a node's role is missing or differs from the platform definition. */
export async function ensureBuiltins(
  engine: EngineClient,
  entries: readonly { id: string; definition: AgentDefinition }[],
): Promise<void> {
  const prepared = entries.map(({ id, definition }) => ({ id, definition, ...toAsset(definition) }));
  // Asset + Playbook installs touch independent asset rows and can safely run in parallel across agents.
  await Promise.all(
    prepared.map(async ({ id, definition, asset, playbook }) => {
      const made = await install(engine, id, asset, "platform");
      await install(engine, playbookId(id), playbookAsset(definition.name, playbook), made);
    }),
  );
  // Read organization once and skip redundant setRole() SQLite write transactions when the role already matches.
  const org = await engine.organization().catch(() => undefined);
  for (const { id, definition, role } of prepared) {
    const existing = org?.tree.nodes[id]?.role;
    if (existing && isDeepStrictEqual(existing, role)) continue;
    try {
      await engine.setRole(id, role, `The ${definition.name}'s role, as the platform ships it`, "platform");
    } catch (error) {
      log.warn("built-in role not set", { agent: id, ...errorFields(error) });
    }
  }
}

/** Install or update one asset the platform owns; returns who wrote the version in force before ("platform" when it was
 * the platform or nothing was there). */
async function install(engine: EngineClient, id: string, asset: Parameters<EngineClient["installAsset"]>[1], made: string | undefined): Promise<string | undefined> {
  try {
    let parent: string | null = null;
    let author: string | undefined = "platform";
    try {
      const lineage = await engine.assetLineage(id);
      const active = lineage.versions.find((version) => version.active);
      // Retired by the user: theirs stands.
      if (!active) return undefined;
      // A migration's version is its parent's author's; a first version the migration made, its source's.
      let found: (typeof lineage.versions)[number] | undefined = active;
      while (found?.origin.kind === "migration") found = lineage.versions.find((version) => version.version === found!.parent);
      author = found ? found.origin.kind : made;
      // Changed by someone else: theirs stands.
      if (author !== "platform") return author;
      parent = active.version;
    } catch (error) {
      if (!(error instanceof EngineError && error.code === "asset_missing")) throw error;
    }
    const written = await engine.installAsset(id, asset, parent, parent ? "Updated by the platform" : "Installed by the platform");
    if (!written.unchanged) log.info("built-in installed", { asset: id, version: written.version, updated: parent !== null });
    return author;
  } catch (error) {
    log.warn("built-in not installed", { asset: id, ...errorFields(error) });
    return undefined;
  }
}
