/** Actual source text supplied for one model read; Unicode code points, matching Library offsets. */
export type SourceCoverage = { offset: number; provided_chars: number; total_chars: number; truncated: boolean; localized?: boolean };
/** Summary input is the section introduction plus child headings, not the full descendant section. */
export type SummaryCoverage = SourceCoverage & { basis: "section_introduction_and_headings" };
