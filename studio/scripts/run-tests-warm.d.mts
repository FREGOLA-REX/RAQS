export interface StudioHostProfile {
  os: string;
  arch: string;
  cpu_count: number;
  runtime_ver: string;
}

export interface StudioTrust {
  candidate_fp: string;
  git_head: string;
  diff_sha256: string;
  lockfile_sha256: string;
  config_sha256: string;
  collection_ids_sha256: string;
  host_profile: StudioHostProfile;
}

export interface ResolveDynamicOrderOptions {
  manifestDir?: string;
  expectedTrust?: StudioTrust | null;
  nowMs?: number;
  maxTtlSeconds?: number;
}

export interface ResolveDynamicOrderResult {
  files: string[];
  fallbackReason: string | null;
}

export function computeStudioTrust(collectionIds: readonly string[]): StudioTrust;

export function resolveDynamicOrderWithReason(
  allFiles: readonly string[],
  options?: ResolveDynamicOrderOptions,
): ResolveDynamicOrderResult;

export function resolveDynamicOrder(allFiles: readonly string[]): string[];
