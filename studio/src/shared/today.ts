/** Today's date where the machine is, for every agent: without it a model takes its training's "today", and judgements
 * of latest, as of, future and stale go wrong (S1 on r77, finding 167: a check refused an end date "in the future"). */
export function todayLine(now = Date.now(), zone = Intl.DateTimeFormat().resolvedOptions().timeZone): string {
  const date = new Intl.DateTimeFormat("en-CA", { timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(now));
  return `Today is ${date} (${zone}).`;
}
