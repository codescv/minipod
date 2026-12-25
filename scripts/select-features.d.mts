export interface FeatureGlobMatcher {
  readonly glob: string;
  readonly re: RegExp;
}

export interface FeatureEntry {
  readonly feature: string;
  readonly file: string;
  readonly watches: readonly string[];
  readonly matchers: readonly FeatureGlobMatcher[];
}

export interface FeatureRegistry {
  readonly fullSweepTriggers: readonly FeatureGlobMatcher[];
  readonly features: readonly FeatureEntry[];
}

export interface SelectFeaturesResult {
  readonly mode: 'none' | 'scoped' | 'full';
  readonly features: readonly string[];
  readonly matchedBy: Readonly<Record<string, readonly string[]>>;
  readonly changedFiles: readonly string[];
}

export function normalizeRepoPath(raw: string, rootDir?: string): string;
export function globToRegExp(glob: string): RegExp;
export function parseFrontmatter(markdown: string): Record<string, string | string[]>;
export function loadFeatureRegistry(rootDir?: string): FeatureRegistry;
export function buildReverseImportGraph(rootDir?: string): Map<string, Set<string>>;
export function getGitChangedFiles(rootDir?: string): string[];
export function selectFeatures(opts?: {
  readonly rootDir?: string;
  readonly files?: readonly string[];
}): SelectFeaturesResult;
