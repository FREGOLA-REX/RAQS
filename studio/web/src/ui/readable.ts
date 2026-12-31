import { locale, type Locale } from "../i18n/locale.ts";
import { ui } from "../i18n/ui.ts";
// Text an agent wrote for another agent (a work unit's brief, what it handed back), shown to the user: the engine's ids
// become the names the user knows them by, and version hashes, which say nothing to a reader, are left out. The text
// the agents exchanged is kept as written; only its display changes.

/** What an id names, when the workspace has no name for it. */
const KIND: Record<string, string> = ui.names.ids;

/** Ids rendered markdown turns into links (chat/format.ts): a study's report, a dataset, a Library document, an agent,
 * and exact recorded evidence. */
const LINKED = new Set(["res", "study", "data", "art", "agent"]);

/** The text with ids named and version hashes left out. For text shown as markdown (`linked`), an id with no name that
 * the markdown links stays as written, so it becomes a link to what it names instead of "a record". */
export function readable(text: string, names: Map<string, string> = new Map(), linked = false): string {
  return text
    .replace(/,?\s*(?:revision|version)\s+[0-9a-f]{64}\b/gi, "")
    .replace(/@[0-9a-f]{64}\b/g, "")
    .replace(/\b[0-9a-f]{64}\b/g, "")
    .replace(/\b(res|strategy|study|data|art|run|proposal|skill|method|memory|agent)-[0-9a-z-]{6,}\b/g, (id, kind: string) => {
      const name = names.get(id);
      if (name) return `"${name}"`;
      return linked && LINKED.has(kind) ? id : (KIND[kind] ?? id);
    });
}

const RUNTIME_NOTE_ZH_RULES: readonly [RegExp, (match: RegExpMatchArray) => string][] = [
  [/simulated data has nothing newer/i, () => "模拟示例数据没有可拉取的更新；如需更新样本，请重新生成示例数据集。"],
  [/only market data downloaded here can be brought up to date/i, () => "仅支持更新通过本工作区下载的行情数据集。"],
  [/connector is no longer authorized/i, () => "该定时任务依赖的数据连接器授权已失效，请重新确认数据源授权后再运行。"],
  [/no recorded authorization|not authorized for this schedule/i, () => "该刷新任务缺少有效授权记录，请重新确认数据源授权后再运行。"],
  [/previous run was still going|missed occurrences.*coalesced/i, () => "上次运行尚未结束，期间错过的定时触发已自动合并。"],
  [/^(.+?):\s*forward tracking fell below historical range/i, (m) => `${m[1]!.trim()}：前瞻跟踪表现已低于历史区间`],
  [/forward tracking fell below historical range/i, () => "策略前瞻跟踪表现已低于历史区间"],
  [/live forward performance.*dropped below its historical range/i, () => "策略前瞻跟踪表现已跌破历史表现区间"],
  [/engine restarted|engine_instance_mismatch/i, () => "本地引擎已重启，请先刷新最新状态后再重新提交。"],
  [/conversation is currently running|conversation_busy/i, () => "当前对话正在执行中，请等待本轮结束后再试。"],
  [/incompatible_sqlite_schema|newer than supported version/i, () => "数据库版本高于当前 RAQS 支持的版本，已只读拦截保护且未修改任何文件。"],
  [/provider_cache_corrupt|feature_cache_corrupt/i, () => "本地计算缓存校验未通过，系统已阻断读取，请重试以自动重建缓存。"],
  [/failed to fetch|fetch failed|networkerror|econnrefused|socket hang up|timed out|timeout/i, () => "网络连接中断或本地服务请求超时，请检查服务状态后重试。"],
];

const ENGINE_CODE_FALLBACK_ZH: Readonly<Record<string, string>> = {
  data_refresh: "数据刷新未完成：当前数据源暂不支持此次刷新，请检查数据源配置后重试。",
  data_source: "数据源读取失败，请检查数据源配置与授权状态。",
  schedule_auth: "定时任务授权校验未通过，请重新确认数据源授权。",
  stale_source: "来源对话或证据自提案生成后已发生变化，请刷新查看最新状态。",
  revision_conflict: "已有更新推进了版本号，请先刷新最新状态以免覆盖。",
  plugin_conflict: "工作区已存在同名插件组件，请先确认处理方式后再安装。",
  process_failed: "后台计算任务未能正常完成，请查看运行记录或重试。",
};

/**
 * Single frontend localization exit for raw Engine / Schedule / Decay runtime notes (W1-DEFECT-03).
 * Guarantees that Chinese UI cards (NeedsYou, Schedules, ErrorNote) never leak raw English engine
 * refusal codes or exception prose while keeping English locale verbatim.
 */
export function localizeRuntimeNote(text: string, currentLocale: Locale = locale): string {
  const trimmed = text.trim();
  if (!trimmed || currentLocale !== "zh") return text;
  const codeMatch = trimmed.match(/^([a-z][a-z0-9_]{2,}):\s*(.+)$/i);
  const code = codeMatch?.[1]?.toLowerCase();
  for (const [pattern, format] of RUNTIME_NOTE_ZH_RULES) {
    const matched = trimmed.match(pattern);
    if (matched) return format(matched);
  }
  if (code && ENGINE_CODE_FALLBACK_ZH[code]) return ENGINE_CODE_FALLBACK_ZH[code]!;
  // If raw string has zero CJK characters and reads like an English engine error sentence/prefix, fail closed to localized copy.
  if (!/[\u4e00-\u9fff]/.test(trimmed)) {
    const latinWords = trimmed.match(/[A-Za-z]{2,}/g) ?? [];
    if (code || /\b(?:error|refusal|failed|invalid|unauthorized|forbidden|missing|cannot|unable)\b/i.test(trimmed) || latinWords.length >= 4) {
      return "运行未能完成，请打开任务详情检查配置或稍后重试。";
    }
  }
  return text;
}
