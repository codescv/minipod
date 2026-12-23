import { MiniPodError } from '../errors';
import {
  COMBINED_SEARCH_TIMEOUT_MS,
  type FeedKey,
  type PodcastSearcher,
  type SearchResult,
} from '../types';
import {
  buildRsshubCandidates,
  buildXiaoyuzhouRsshubUrl,
  extractXiaoyuzhouPodcastId,
  feedKey,
  isRestrictedFeedHost,
} from './UrlNormalizer';

export interface CombinedSearcherDeps {
  readonly searchers: readonly PodcastSearcher[];
  readonly timeoutMs?: number;
  readonly getRsshubBaseUrl?: () => string | undefined | Promise<string | undefined>;
}

const SHOW_TITLE_SUBTITLE_SPLIT_RE = /[｜|—–:：（(]|\s+-\s+/;
const SHOW_TITLE_BRAND_SPLIT_RE = /[·•・]/;
const ASCII_WORD_CHAR_RE = /^[a-z0-9]$/i;

export function normalizeShowTitleBase(title: string): string {
  const trimmed = title.trim().toLowerCase();
  const base = trimmed.split(SHOW_TITLE_SUBTITLE_SPLIT_RE)[0]?.trim() ?? trimmed;
  return base.replace(/\s+/g, ' ');
}

function normalizeShowAuthor(author?: string): string {
  return (author ?? '').trim().toLowerCase().replace(/\s+/g, ' ');
}

function hasCleanMatchBoundaries(haystack: string, needle: string): boolean {
  if (!needle || needle.length > haystack.length) return false;
  const firstChar = needle[0]!;
  const lastChar = needle[needle.length - 1]!;
  const firstIsAsciiWord = ASCII_WORD_CHAR_RE.test(firstChar);
  const lastIsAsciiWord = ASCII_WORD_CHAR_RE.test(lastChar);

  let fromIndex = 0;
  while (fromIndex <= haystack.length - needle.length) {
    const idx = haystack.indexOf(needle, fromIndex);
    if (idx < 0) return false;
    const before = idx > 0 ? haystack[idx - 1]! : '';
    const after = idx + needle.length < haystack.length ? haystack[idx + needle.length]! : '';
    const leftOk = !firstIsAsciiWord || !before || !ASCII_WORD_CHAR_RE.test(before);
    const rightOk = !lastIsAsciiWord || !after || !ASCII_WORD_CHAR_RE.test(after);
    if (leftOk && rightOk) return true;
    fromIndex = idx + 1;
  }
  return false;
}

function splitTitleSegments(titleBase: string): string[] {
  return titleBase
    .split(SHOW_TITLE_BRAND_SPLIT_RE)
    .map((seg) => seg.trim())
    .filter((seg) => seg.length > 0);
}

/**
 * Determines whether two search results represent the same podcast show (e.g. a restricted
 * `feed.xyzfm.space` entry and an open `ximalaya.com` / `fireside.fm` mirror).
 *
 * Intentionally strict so short or generic titles (`"科技"`, `"AI"`, `"面基"`) never collide
 * with distinct shows (`"科技早知道"`, `"Brain & Philosophy Podcast"`, `"周末和网友面基翻车实录合集"`):
 * 1. Exact normalized base-title match (subtitle delimiters like `｜|—–:：（(` already stripped).
 * 2. Exact brand-delimiter segment match (e.g. `"有知有行·知行小酒馆"` <-> `"知行小酒馆"` when the
 *    matched segment is specific enough, or corroborated by identical non-empty author).
 * 3. Author-corroborated boundary-clean containment when normalized non-empty authors match
 *    (requiring either exact segment match or length >= 3 / ratio >= 0.5 with clean ASCII word boundaries).
 * 4. Uncorroborated containment ONLY when the shorter base title is specific (length >= 4,
 *    shorter/longer length ratio >= 0.6) AND appears on clean ASCII word boundaries.
 */
export function isSameShowMirror(a: SearchResult, b: SearchResult): boolean {
  const baseA = normalizeShowTitleBase(a.title);
  const baseB = normalizeShowTitleBase(b.title);
  if (baseA.length < 2 || baseB.length < 2) return false;
  if (baseA === baseB) return true;

  const shorter = baseA.length <= baseB.length ? baseA : baseB;
  const longer = baseA.length <= baseB.length ? baseB : baseA;

  const authorA = normalizeShowAuthor(a.author);
  const authorB = normalizeShowAuthor(b.author);
  const sameAuthor = authorA.length > 0 && authorA === authorB;

  const longerSegments = splitTitleSegments(longer);
  if (longerSegments.length > 1 && longerSegments.includes(shorter)) {
    // Delimiter-bounded branded prefix/suffix (e.g. "有知有行·知行小酒馆" <-> "知行小酒馆"):
    // always accept with matching author; without author require a specific title segment (>= 4 chars).
    if (sameAuthor || shorter.length >= 4) {
      return true;
    }
  }

  const ratio = shorter.length / longer.length;
  if (sameAuthor) {
    if (shorter.length >= 3 && ratio >= 0.5 && hasCleanMatchBoundaries(longer, shorter)) {
      return true;
    }
    return false;
  }

  return shorter.length >= 4 && ratio >= 0.6 && hasCleanMatchBoundaries(longer, shorter);
}

/**
 * Finds the first matching open/alternative mirror for `target` within `candidates`.
 * Shared by `CombinedSearcher` (for restricted-host dedup) and `AddSearch` (for 403 mirror retry).
 */
export function findOpenMirrorMatch(
  target: SearchResult,
  candidates: readonly SearchResult[],
  options?: {
    readonly excludeSameFeedUrl?: boolean;
    readonly excludeSameHost?: boolean;
  },
): SearchResult | undefined {
  const targetHost = options?.excludeSameHost ? extractComparableHost(target.feedUrl) : undefined;
  for (const cand of candidates) {
    if (options?.excludeSameFeedUrl && cand.feedUrl === target.feedUrl) continue;
    if (options?.excludeSameHost && targetHost) {
      const candHost = extractComparableHost(cand.feedUrl);
      if (candHost && candHost === targetHost) continue;
    }
    if (isSameShowMirror(target, cand)) {
      return cand;
    }
  }
  return undefined;
}

function extractComparableHost(rawUrl: string): string | undefined {
  try {
    const host = new URL(rawUrl).hostname.trim().toLowerCase().replace(/^www\./, '');
    return host || undefined;
  } catch {
    return undefined;
  }
}

function hasOpenMirrorForShow(restricted: SearchResult, openResults: readonly SearchResult[]): boolean {
  return findOpenMirrorMatch(restricted, openResults) !== undefined;
}

/**
 * Post-processes federated search results to hide or transparently heal IP-restricted hosts
 * (e.g. `feed.xyzfm.space`):
 * - Drops a restricted entry when an open mirror (e.g. `ximalaya.com`, `fireside.fm`) for the
 *   same show is already present in the result list.
 * - Otherwise, if directory metadata supplied a Xiaoyuzhou `websiteUrl` with a 24-hex podcast ID,
 *   rewrites the feed URL to the primary RSSHub instance so the show opens directly.
 * - Any remaining restricted entries without an open mirror or Xiaoyuzhou ID are demoted to the end.
 */
export function filterAndHealRestrictedResults(
  results: readonly SearchResult[],
  rsshubBaseUrl?: string,
): SearchResult[] {
  const openResults = results.filter((r) => !isRestrictedFeedHost(r.feedUrl));
  const primaryRsshub = buildRsshubCandidates(rsshubBaseUrl)[0]!;
  const preferred: SearchResult[] = [];
  const demoted: SearchResult[] = [];
  const seenKeys = new Set<FeedKey>();

  for (const r of results) {
    if (!isRestrictedFeedHost(r.feedUrl)) {
      const k = safeDedupeKey(r.feedUrl);
      if (!seenKeys.has(k)) {
        seenKeys.add(k);
        preferred.push(r);
      }
      continue;
    }

    if (hasOpenMirrorForShow(r, openResults)) {
      // Open mirror for the same show already exists — auto-filter out the blocked duplicate.
      continue;
    }

    const xyzId = r.websiteUrl ? extractXiaoyuzhouPodcastId(r.websiteUrl) : undefined;
    if (xyzId) {
      const healedUrl = buildXiaoyuzhouRsshubUrl(xyzId, primaryRsshub);
      const k = safeDedupeKey(healedUrl);
      if (!seenKeys.has(k)) {
        seenKeys.add(k);
        preferred.push({ ...r, feedUrl: healedUrl });
      }
      continue;
    }

    const k = safeDedupeKey(r.feedUrl);
    if (!seenKeys.has(k)) {
      seenKeys.add(k);
      demoted.push(r);
    }
  }

  return [...preferred, ...demoted];
}

function safeDedupeKey(rawFeedUrl: string): FeedKey {
  try {
    return feedKey(rawFeedUrl);
  } catch {
    return rawFeedUrl.trim().toLowerCase();
  }
}

async function runWithTimeout<T>(
  work: (signal: AbortSignal) => Promise<T>,
  timeoutMs: number,
  outerSignal?: AbortSignal,
): Promise<T> {
  const controller = new AbortController();
  const onOuterAbort = () => controller.abort(outerSignal?.reason);
  if (outerSignal) {
    if (outerSignal.aborted) {
      controller.abort(outerSignal.reason);
    } else {
      outerSignal.addEventListener('abort', onOuterAbort, { once: true });
    }
  }

  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new MiniPodError('network', `Search provider timed out after ${timeoutMs}ms`));
    }, timeoutMs);
  });

  try {
    return await Promise.race([work(controller.signal), timeoutPromise]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    if (outerSignal) outerSignal.removeEventListener('abort', onOuterAbort);
  }
}

/**
 * Exact port of AntennaPod's `CombinedSearcher.weightSearchResults`:
 *
 * Fans out in parallel to all providers with `combinedWeight > 0`, tolerates individual
 * provider failures (`Promise.allSettled`), deduplicates by scheme-less `feedKey`, and
 * ranks using `((prev + 1 / (pos + 1)) * weight)`.
 */
export function weightSearchResults(
  providerLists: readonly { readonly weight: number; readonly results: readonly SearchResult[] }[],
): SearchResult[] {
  const ranking = new Map<FeedKey, number>();
  const byKey = new Map<FeedKey, SearchResult>();

  for (const { weight, results } of providerLists) {
    if (weight <= 0.00001) continue;
    for (let pos = 0; pos < results.length; pos++) {
      const r = results[pos]!;
      const k = safeDedupeKey(r.feedUrl);
      const existing = byKey.get(k);
      if (!existing) {
        byKey.set(k, r);
      } else if (
        (!existing.imageUrl && r.imageUrl) ||
        (!existing.author && r.author) ||
        (!existing.websiteUrl && r.websiteUrl)
      ) {
        byKey.set(k, {
          ...existing,
          ...(existing.author ? {} : r.author ? { author: r.author } : {}),
          ...(existing.imageUrl ? {} : r.imageUrl ? { imageUrl: r.imageUrl } : {}),
          ...(existing.websiteUrl ? {} : r.websiteUrl ? { websiteUrl: r.websiteUrl } : {}),
        });
      }

      const prev = ranking.get(k) ?? 0;
      ranking.set(k, (prev + 1 / (pos + 1)) * weight);
    }
  }

  return [...byKey.entries()]
    .sort((a, b) => (ranking.get(b[0]) ?? 0) - (ranking.get(a[0]) ?? 0))
    .map(([, item]) => item);
}

export class CombinedSearcher implements PodcastSearcher {
  readonly id = 'combined' as const;
  readonly displayName = 'All sources';
  readonly combinedWeight = 0.0;

  private readonly searchers: readonly PodcastSearcher[];
  private readonly timeoutMs: number;
  private readonly getRsshubBaseUrl?: () => string | undefined | Promise<string | undefined>;

  constructor(deps: CombinedSearcherDeps) {
    this.searchers = deps.searchers;
    this.timeoutMs = deps.timeoutMs ?? COMBINED_SEARCH_TIMEOUT_MS;
    if (deps.getRsshubBaseUrl) this.getRsshubBaseUrl = deps.getRsshubBaseUrl;
  }

  async search(query: string, signal?: AbortSignal): Promise<SearchResult[]> {
    const trimmed = query.trim();
    if (!trimmed) return [];

    if (signal?.aborted) {
      throw new MiniPodError('cancelled', 'Search cancelled');
    }

    const active = this.searchers.filter(
      (s) => s.id !== 'combined' && s.combinedWeight > 0.00001,
    );
    if (active.length === 0) return [];

    const settled = await Promise.allSettled(
      active.map((provider) =>
        runWithTimeout((sig) => provider.search(trimmed, sig), this.timeoutMs, signal),
      ),
    );

    if (signal?.aborted) {
      throw new MiniPodError('cancelled', 'Search cancelled');
    }

    const fulfilledLists: { weight: number; results: readonly SearchResult[] }[] = [];
    for (let i = 0; i < active.length; i++) {
      const outcome = settled[i]!;
      const provider = active[i]!;
      if (outcome.status === 'fulfilled') {
        fulfilledLists.push({ weight: provider.combinedWeight, results: outcome.value });
      }
    }

    const weighted = weightSearchResults(fulfilledLists);
    const customRsshub = await this.getRsshubBaseUrl?.();
    return filterAndHealRestrictedResults(weighted, customRsshub);
  }
}

export function createCombinedSearcher(deps: CombinedSearcherDeps): PodcastSearcher {
  return new CombinedSearcher(deps);
}
