/** A cited capability version names a snapshot. Its prefix never determines the asset's actual kind. */
export type AssetVersionReference = { id: string; version: string };
export function parseAssetVersionReference(reference: string): AssetVersionReference | undefined {
  const match = /^([A-Za-z0-9][A-Za-z0-9_-]{0,127})@([0-9a-f]{64})$/.exec(reference);
  return match ? { id: match[1]!, version: match[2]! } : undefined;
}
