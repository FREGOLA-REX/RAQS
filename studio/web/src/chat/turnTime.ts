// How long a settled turn worked (review §16.13.2, platform design §157): from the message that opened it (the user's
// words or a work report) to the start of its last message, from the times the conversation recorded. The last
// message's own writing is not counted, so this reads as a rounded figure, never to the second past a minute.

import { work } from "../i18n/work.ts";

type Timed = { at?: number };

export function turnTook(lead: Timed | undefined, assistants: readonly Timed[]): number | undefined {
  const times = assistants.flatMap((item) => (typeof item.at === "number" ? [item.at] : []));
  const start = lead?.at ?? times[0], end = times.at(-1);
  if (start === undefined || end === undefined || end - start < 1000) return undefined;
  return end - start;
}

export function tookText(ms: number): string {
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return work.took.seconds(seconds);
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return work.took.minutes(minutes);
  return work.took.hours(Math.floor(minutes / 60), minutes % 60);
}
