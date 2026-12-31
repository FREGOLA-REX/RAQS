// Build evidence for local acceptance. Never injected into the product's UI or agent context.
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import type { Plugin } from "vite";

export const sha256 = (value: string | Uint8Array): string => createHash("sha256").update(value).digest("hex");

function sources(project: string, directories: string[], fixed: string[], accept: (path: string) => boolean = () => true) {
  const paths: string[] = [];
  const walk = (directory: string) => {
    if (!existsSync(directory)) return;
    for (const item of readdirSync(directory, { withFileTypes: true })) {
      if (item.name.startsWith(".") || item.name === "__pycache__") continue;
      const path = join(directory, item.name);
      if (item.isDirectory()) walk(path);
      else if (item.isFile() && accept(path)) paths.push(path);
    }
  };
  for (const directory of directories) walk(join(project, directory));
  for (const path of fixed) {
    if (existsSync(join(project, path))) paths.push(join(project, path));
  }
  const files = paths.sort().map((path) => ({ path: relative(project, path).replaceAll("\\", "/"), sha256: sha256(readFileSync(path)) }));
  return { digest: sha256(JSON.stringify(files)), files };
}

export const frontendSources = (project: string) => sources(project, ["studio/web/src", "studio/src/shared"], ["studio/src/agent/activity.ts", "studio/web/index.html", "studio/web/vite.config.ts", "studio/web/buildIdentity.ts", "studio/package.json", "studio/package-lock.json"]);
export const backendSources = (project: string) => sources(project, ["raqs", "studio/src"], [], (path) => /\.(py|ts)$/.test(path));

export function buildIdentity(project: string): Plugin {
  let admitted: ReturnType<typeof frontendSources>;
  return {
    name: "raqs-frontend-build-identity",
    enforce: "post",
    apply: "build",
    buildStart() {
      admitted = frontendSources(project);
      for (const file of admitted.files) this.addWatchFile(join(project, file.path));
    },
    writeBundle(options, bundle) {
      if (frontendSources(project).digest !== admitted.digest) this.error("Frontend source changed during this build. Rebuild a coherent source before acceptance.");
      // The bundler can transform a chunk after generateBundle. Hash the bytes that were actually written.
      const directory = options.dir ?? join(project, "studio/web/dist");
      // Retry must stay on the modules this document was built for, even after a later local publication.
      const modules = Object.fromEntries(Object.values(bundle).filter(item => item.type === "chunk" && item.isDynamicEntry).map(item => [item.name, `/${item.fileName}`]));
      const index = join(directory, "index.html");
      writeFileSync(index, readFileSync(index, "utf8").replace("</head>", `<script id="raqs-view-modules" type="application/json">${JSON.stringify(modules).replaceAll("<", "\\u003c")}</script></head>`));
      const assets = Object.values(bundle).filter((item) => item.fileName !== "index.html" && !item.fileName.endsWith(".map")).map((item) => ({ path: `/${item.fileName}`, sha256: sha256(readFileSync(join(directory, item.fileName))) })).sort((a, b) => a.path.localeCompare(b.path));
      let head: string | null = null;
      try { head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: project, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim(); } catch { /* Source digests remain authoritative outside a Git checkout. */ }
      writeFileSync(join(directory, "ui-build.json"), JSON.stringify({ schema: 1, buildId: sha256(JSON.stringify([admitted.digest, assets])), builtAt: new Date().toISOString(), head, sourceDigest: admitted.digest, sources: admitted.files, assets }, null, 2) + "\n");
    },
  };
}
