// Builds the web client into web/dist, which the studio gateway serves. In development the dev server
// forwards /api to a running studio.
import { resolve } from "node:path";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";
import { buildIdentity } from "./buildIdentity.ts";

export default defineConfig({
  root: resolve(import.meta.dirname),
  plugins: [react(), buildIdentity(resolve(import.meta.dirname, "../.."))],
  resolve: {
    dedupe: ["katex"],
    alias: {
      katex: resolve(import.meta.dirname, "../node_modules/katex"),
    },
  },
  build: {
    outDir: resolve(import.meta.dirname, "dist"),
    emptyOutDir: true,
    sourcemap: false,
    modulePreload: {
      resolveDependencies: (_filename, deps) =>
        deps.filter(
          (dep) =>
            !/(Export|FileContent|TabularViewer|JsonTree|Improvement|TaskCard|task-|katex|mermaid|echarts|docx)/i.test(
              dep,
            ),
        ),
    },
  },
  server: {
    port: 5173,
    proxy: { "/api": { target: `http://127.0.0.1:${process.env.RAQS_PORT ?? "8780"}`, changeOrigin: false } },
    fs: { allow: [resolve(import.meta.dirname, "..")] },
  },
});
