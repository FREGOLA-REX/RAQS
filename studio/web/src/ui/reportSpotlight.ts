/** Single authoritative predicate for spotlighting an unpromoted top search variant (SD-P1-OBS-04 / PRE-SEAL-RAQS-V11-01/02).
 *
 * When `report.featured_reason` is explicitly supplied by the engine, ONLY `"best_search_unpromoted"` earns the
 * unpromoted-spotlight badge — preventing explicit `?run=<id>` (`featured_reason === "requested"`) from mis-badging
 * an arbitrary baseline or worst variant as the best search variant. Legacy reports lacking `featured_reason` retain
 * the safe multi-strategy fallback.
 */
export function isUnpromotedSpotlight<
  R extends {
    run_id: string;
    purpose?: string;
    nominated?: boolean;
    featured?: boolean;
    metrics?: unknown;
    account?: unknown;
  },
>(
  report: {
    featured_run?: string | null;
    featured_reason?: string | null;
    runs?: readonly R[];
  },
  item: R | undefined,
): boolean {
  if (!item || item.nominated) return false;
  if (report.featured_reason != null) {
    return (
      report.featured_reason === "best_search_unpromoted" &&
      (item.run_id === report.featured_run || Boolean(item.featured ?? item.account))
    );
  }
  const strategies = (report.runs ?? []).filter((r) => r.purpose !== "factor" && r.metrics);
  return !strategies.some((r) => r.nominated) && strategies.length > 1 && Boolean(item.featured ?? item.account);
}
