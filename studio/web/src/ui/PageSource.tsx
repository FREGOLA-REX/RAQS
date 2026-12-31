// The conversation the page's object came from, offered beside it (platform design §129). The assistant panel keeps
// the conversation the user is in; when a study report or an Artifact came from another one, it says so and offers it.
import type { PageTarget } from "../../../src/shared/pages.ts";
import { type ConversationSummary, get } from "../api.ts";
import { useLoad } from "./kit.tsx";
import "./page-source.css";
import { ui } from "../i18n/ui.ts";

/** The same read the page itself makes, kept a minute, so the offer adds no request once the page has loaded. */
function sourcePath(route: PageTarget): { path: string; noun: string } | undefined {
  const id = route.params.id;
  if (!id) return undefined;
  if (route.page === "study") return { path: `/api/studies/${id}/report${route.params.run ? `?run=${encodeURIComponent(route.params.run)}` : ""}`, noun: ui.pageSource.report };
  if (route.page === "artifact") return { path: `/api/outputs/${id}`, noun: ui.pageSource.artifact };
  return undefined;
}

export function PageSourceOffer({ route, current, conversations, onUse }: { route: PageTarget; current: string | undefined; conversations: readonly ConversationSummary[]; onUse(conversation: string): void }) {
  const source = sourcePath(route);
  const loaded = useLoad(source ? get<{ conversation?: string | null }>(source.path, 60_000) : async () => undefined, [source?.path]);
  const from = loaded.value?.conversation ?? undefined;
  const known = from ? conversations.find((item) => item.id === from) : undefined;
  if (!source || !known || known.id === current) return null;
  return (
    <div className="page-source-offer" role="note">
      <span>{ui.pageSource.cameFrom(source.noun)}<strong>“{known.title}”</strong>{ui.pageSource.end}</span>
      <button className="button quiet small" onClick={() => onUse(known.id)}>{ui.pageSource.continueThere}</button>
    </div>
  );
}
