// A data connector's key (platform design §190): a plugin's sensitive setting, kept by Studio with the plugin's other
// settings (§56) and sent to the engine with each call that downloads from that connector. The engine holds it for that
// call alone and never stores, logs or returns it.
import type { PluginSettings } from "./mcp.ts";

/** The data connectors that need a key, and the plugin setting that holds it. */
export const DATA_KEYS: Record<string, { plugin: string; setting: string }> = {
  "ths-market": { plugin: "plugin-tonghuashun-financial-data", setting: "api_key" },
};

/** The engine tools that download market data: they take a source, and a keyed source's key goes with them. */
export const DATA_TOOLS = new Set(["data.fetch", "data.refresh"]);

/** The keys set for these connectors (every keyed one when `mounted` is not given: the user's own act). */
export function dataSecrets(settings: PluginSettings, mounted?: readonly string[]): Record<string, string> {
  const found: Record<string, string> = {};
  for (const [connector, { plugin, setting }] of Object.entries(DATA_KEYS)) {
    if (mounted && !mounted.includes(connector)) continue;
    const key = settings.of(plugin)[setting]?.trim();
    if (key) found[connector] = key;
  }
  return found;
}
