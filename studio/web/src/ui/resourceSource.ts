import type { PageTarget } from "../../../src/shared/pages.ts";
import { parseResourceReference } from "../chat/resourceReference.ts";
import { localeTag } from "../i18n/locale.ts";

/** The file a source was made from, as the host keeps it (platform design §161). */
export type Original = { format: "pdf" | "docx" | "pptx" | "markdown" | "text" | "web" | "file"; kept: boolean };

export type ResourceSnapshot = {
  id: string; revision: string; active_revision?: string; title: string;
  metadata?: { source_kind?: string; source_url?: string; final_url?: string; read_at?: string; published?: string | null };
  original?: Original;
};

/** What the reader offers for a source's original (§161): a PDF's page beside its text, a text file opened as it is, an
 * Office file downloaded, or one line when no original was kept. A web snapshot opens its live page instead. */
export function originalOffer(original: Original | undefined): "page" | "open" | "download" | "missing" | undefined {
  if (!original || original.format === "web") return undefined;
  if (!original.kept) return "missing";
  if (original.format === "pdf") return "page";
  return original.format === "markdown" || original.format === "text" ? "open" : "download";
}

/** The original's address for this revision, at a page when the browser's PDF viewer should open there; `inPlace`
 * hides the viewer's page thumbnails and fits the page to the reader's width. */
export const originalAddress = (id: string, revision: string, page?: number, inPlace = false) =>
  `/api/resources/${encodeURIComponent(id)}/original?revision=${encodeURIComponent(revision)}${page ? `#page=${page}${inPlace ? "&navpanes=0&view=FitH" : ""}` : ""}`;

/** Metadata is source data. Only explicit web addresses become an external navigation action. */
export function sourceAddress(metadata: ResourceSnapshot["metadata"]): URL | undefined {
  for (const value of [metadata?.final_url, metadata?.source_url]) {
    if (!value) continue;
    try {
      const url = new URL(value);
      if (["http:", "https:"].includes(url.protocol) && !url.username && !url.password) return url;
    } catch { /* Keep unavailable metadata as unavailable, without guessing an address. */ }
  }
  return undefined;
}

export function sourceDate(value: string): string {
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? date.toLocaleString(localeTag, { year: "numeric", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", timeZoneName: "short" }) : value;
}

/** Open the version the evidence actually names; a passage opens its full saved page. */
export function sourceTarget(reference: string): PageTarget | undefined {
  const address = parseResourceReference(reference);
  if (!address) return undefined;
  const section = address.section ?? (address.spans[0] ? `p${address.spans[0].page}` : undefined);
  return { page: "resource", params: { id: address.id, ...(address.revision ? { revision: address.revision } : {}), ...(section ? { section } : {}) } };
}
