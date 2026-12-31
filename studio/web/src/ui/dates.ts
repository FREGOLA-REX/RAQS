// How a market day reads. Dates are the market's calendar days (YYYY-MM-DD), shown as written, never shifted by time zone.

import { localeTag } from "../i18n/locale.ts";

export const day = (value: string) => new Date(`${value.slice(0, 10)}T00:00:00`).toLocaleDateString(localeTag, { month: "short", day: "numeric", year: "numeric" });

/** With its weekday, as a chart's tooltip and a day's detail name it. */
export const longDay = (value: string) => new Date(`${value.slice(0, 10)}T00:00:00`).toLocaleDateString(localeTag, { weekday: "short", month: "short", day: "numeric", year: "numeric" });
