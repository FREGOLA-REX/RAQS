/** The qualification saved with one memory version, never a calibrated truth score (§87). */
export type MemoryQualification = {
  valid_from?: string | null;
  valid_until?: string | null;
  confidence?: number | null;
  confidence_basis?: string | null;
  validity?: "current" | "not_yet_valid" | "expired";
};

/** The words of a qualification, in English; the web passes its viewer's language (§239). */
export const QUALIFICATION_WORDS = {
  expired: "Expired: historical entry, not current guidance",
  notYetValid: "Not yet in force",
  validFrom: (date: string) => `Valid from ${date}`,
  validUntil: (date: string) => `Valid until ${date} (exclusive)`,
  confidence: (value: number, basis: string) => `Declared confidence ${value}: ${basis}; not calibrated`,
  joiner: " · ",
};
export type QualificationWords = Readonly<typeof QUALIFICATION_WORDS>;

export function memoryQualificationText(entry: MemoryQualification, words: QualificationWords = QUALIFICATION_WORDS): string {
  return [
    entry.validity === "expired" ? words.expired : entry.validity === "not_yet_valid" ? words.notYetValid : "",
    entry.valid_from ? words.validFrom(entry.valid_from) : "",
    entry.valid_until ? words.validUntil(entry.valid_until) : "",
    // A basis the record left out reads as it always has.
    entry.confidence != null ? words.confidence(entry.confidence, String(entry.confidence_basis)) : "",
  ].filter(Boolean).join(words.joiner);
}
