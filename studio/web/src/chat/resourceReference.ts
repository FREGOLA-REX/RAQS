// The host's published resource evidence address, not a new resource identity or storage format.
export type ResourceSpan = { page: number; start?: number; end?: number };
export type ResourceReference = { id: string; revision?: string; section?: string; spans: ResourceSpan[] };
export const resourceReference = /^(?<id>res-[A-Za-z0-9_-]{1,100})(?:@(?<revision>[0-9a-f]{64}))?(?::(?<selection>p[1-9][0-9]*\[[0-9]+:[0-9]+\](?:\+p[1-9][0-9]*\[[0-9]+:[0-9]+\])*|[A-Za-z0-9-]+))?$/u;

export function parseResourceReference(value: string): ResourceReference | undefined {
  const match = resourceReference.exec(value)?.groups;
  if (!match) return undefined;
  const selection = match.selection;
  const section = selection && !/^p[0-9]+(?:\[|$)/u.test(selection) ? selection : undefined;
  const spans: ResourceSpan[] = [];
  for (const part of section ? [] : selection?.split("+") ?? []) {
    const parsed = /^p([1-9][0-9]*)(?:\[([0-9]+):([0-9]+)\])?$/u.exec(part);
    if (!parsed) return undefined;
    const page = Number(parsed[1]);
    const start = parsed[2] === undefined ? undefined : Number(parsed[2]);
    const end = parsed[3] === undefined ? undefined : Number(parsed[3]);
    if (!Number.isSafeInteger(page) || (start !== undefined && (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || end! <= start))) return undefined;
    spans.push({ page, ...(start === undefined ? {} : { start, end }) });
  }
  return { id: match.id!, ...(match.revision ? { revision: match.revision } : {}), ...(section ? { section } : {}), spans };
}
