// A stretch of a strategy's record the reader dragged across, as a passage for the page's assistant (platform design
// §158, a stretch of a curve): its charted first and last days and what the charted lines did between them. The values
// are the record's own charted multiples; the change between two of them is the only arithmetic.
import type { Passage } from "../ui/askAbout.ts";
import { signed } from "../ui/numbers.ts";
import { strategies as copy } from "../i18n/strategies.ts";

type Point = { date: string; strategy: number; benchmark: number };

export function stretchPassage(points: readonly Point[], from: number, to: number, name: string, strategy: string): Passage {
  const last = points.length - 1;
  const a = points[Math.max(0, Math.min(from, to, last))]!, b = points[Math.min(last, Math.max(from, to, 0))]!;
  const line = (start: number, end: number) => copy.stretch.line(start.toFixed(3), end.toFixed(3), signed(end / start - 1));
  return {
    about: copy.stretch.about,
    title: name,
    target: { page: "strategy", params: { id: strategy } },
    quote: copy.stretch.quote(a.date.slice(0, 10), b.date.slice(0, 10), line(a.strategy, b.strategy), line(a.benchmark, b.benchmark)),
  };
}
