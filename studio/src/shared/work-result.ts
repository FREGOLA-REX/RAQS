/** A reference to the actually published handback, rather than the unit's mutable current answer. */
export const workResultRef = (owner: string, unit: string, entry: number): string => `work:${owner}/${unit}@${entry}`;
export function parseWorkResultRef(value: string): { owner: string; unit: string; entry: number } | undefined {
  const match = /^work:([1-9][0-9]*)\/(u[1-9][0-9]*)@([1-9][0-9]*)$/.exec(value);
  const entry = Number(match?.[3]);
  return match && Number.isSafeInteger(entry) ? { owner: match[1]!, unit: match[2]!, entry } : undefined;
}

/** A selector grants one immutable file, not access to other files or the bundle's answer. */
export const workFileRef = (publication: string, file: number): string => `${publication}#file=${file}`;
export function parseWorkFileRef(value: string): { owner: string; unit: string; entry: number; publication: string; file: number } | undefined {
  const match = /^(work:[^#]+)#file=(0|[1-9][0-9]*)$/.exec(value);
  const publication = match?.[1], file = Number(match?.[2]);
  const work = publication ? parseWorkResultRef(publication) : undefined;
  return work && Number.isSafeInteger(file) ? { ...work, publication: publication!, file } : undefined;
}
