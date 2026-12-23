import { MiniPodError } from '../errors';
import { decodeFeedBytes } from '../feed/decode';
import { parseFeed } from '../feed/SyndParser';
import { detectFeedType } from '../feed/TypeDetector';
import { fetchWithBasicAuth } from '../http/basicAuth';
import { RedirectRecorder } from '../http/redirectRecorder';
import { DEFAULT_USER_AGENT } from '../http/userAgent';
import type { HttpBasicCredentials, HttpClient, ParsedFeed } from '../types';
import { extractUrlCredentials } from '../util/url';
import { isAccessDeniedHtml } from './FeedUrlResolver';
import {
  buildRsshubCandidates,
  buildXiaoyuzhouRsshubUrl,
  extractRsshubBaseFromXiaoyuzhouUrl,
  extractXiaoyuzhouPodcastId,
  prepareUrl,
} from './UrlNormalizer';

export const DEFAULT_RSSHUB_REFRESH_TIMEOUT_MS = 8_000;

export interface FetchFeedForRefreshOptions {
  readonly http: HttpClient;
  /** Stored feed URL (`movedTo || url`). */
  readonly fetchUrl: string;
  readonly userAgent?: string;
  readonly credentials?: HttpBasicCredentials;
  readonly etag?: string | null;
  readonly lastModified?: string | null;
  readonly getRsshubBaseUrl?: () => string | undefined | Promise<string | undefined>;
  readonly rsshubTimeoutMs?: number;
  readonly signal?: AbortSignal;
}

export type FetchFeedForRefreshResult =
  | {
      readonly kind: 'not-modified';
      readonly etag?: string;
      readonly lastModified?: string;
    }
  | {
      readonly kind: 'parsed';
      readonly parsed: ParsedFeed;
      readonly finalUrl: string;
      /**
       * Conditional validators safe to persist on the stored feed record.
       * Omitted when an RSSHub failover mirror (different origin from `fetchUrl`) answered,
       * preventing cross-origin ETag / Last-Modified validator poisoning.
       */
      readonly etag?: string;
      readonly lastModified?: string;
      /**
       * Permanent redirect URL (`301`/`308`/`http->https` or `<itunes:new-feed-url>`).
       * Always `undefined` for RSSHub Xiaoyuzhou mirror refreshes so CRDT `feedKey` and
       * stored `feed.url` / `movedTo` are never mutated or forked during mirror failover.
       */
      readonly permanentRedirectUrl?: string;
      /** True when the winning response came from an RSSHub mirror (same or alternate origin). */
      readonly usedRsshubMirror: boolean;
      /** True when the winning response came from the same origin as the stored `fetchUrl`. */
      readonly sameOriginAsStored: boolean;
    };

const FEED_ACCEPT_HEADER =
  'application/rss+xml, application/atom+xml, application/rdf+xml, application/xml, text/xml;q=0.9, */*;q=0.5';

function getOriginSafe(rawUrl: string): string | undefined {
  try {
    return new URL(rawUrl).origin.toLowerCase();
  } catch {
    return undefined;
  }
}

function isFailoverEligibleStatus(status: number): boolean {
  return status === 403 || status === 429 || status >= 500;
}

function buildBaseHeaders(userAgent: string): Record<string, string> {
  return {
    Accept: FEED_ACCEPT_HEADER,
    'User-Agent': userAgent,
  };
}

/**
 * Fetches and parses an RSS/Atom feed for refresh, shared by both `host-node` (`FeedRefresher`)
 * and `host-android` (`CapacitorPlatformHost` — Android + iOS):
 *
 * - Normal non-Xiaoyuzhou feeds execute a single direct conditional GET (`If-None-Match` /
 *   `If-Modified-Since`) with zero extra overhead and preserve permanent redirect detection.
 * - Xiaoyuzhou RSSHub feeds (`/xiaoyuzhou/podcast/<24-hex>`) transparently fail over across
 *   `[customRsshubBaseUrl, storedFeedOrigin, ...DEFAULT_RSSHUB_INSTANCES]` on network errors,
 *   per-attempt timeouts, HTTP 403/429/5xx, or soft-403/HTML challenge/non-XML responses:
 *   - Conditional headers (`If-None-Match` / `If-Modified-Since`) are ONLY sent when requesting
 *     the SAME origin as the stored `fetchUrl`, and stripped for any other mirror origin.
 *   - Response `etag` / `lastModified` are ONLY returned when the winning response came from
 *     the stored `fetchUrl`'s origin, preventing cross-origin validator poisoning.
 *   - `permanentRedirectUrl` is NEVER returned for RSSHub mirror refreshes so stored `feed.url`,
 *     `movedTo`, and multi-device CRDT `feedKey` remain completely invariant across failovers.
 */
export async function fetchFeedForRefresh(
  options: FetchFeedForRefreshOptions,
): Promise<FetchFeedForRefreshResult> {
  const { cleanUrl, credentials: inlineCreds } = extractUrlCredentials(options.fetchUrl);
  const creds = inlineCreds ?? options.credentials;
  const userAgent = options.userAgent ?? DEFAULT_USER_AGENT;

  const storedRsshubBase = extractRsshubBaseFromXiaoyuzhouUrl(cleanUrl);
  const xyzPodcastId = storedRsshubBase ? extractXiaoyuzhouPodcastId(cleanUrl) : undefined;

  if (!xyzPodcastId || !storedRsshubBase) {
    return fetchStandardFeed({
      http: options.http,
      cleanUrl,
      userAgent,
      ...(creds !== undefined ? { credentials: creds } : {}),
      ...(options.etag ? { etag: options.etag } : {}),
      ...(options.lastModified ? { lastModified: options.lastModified } : {}),
      ...(options.signal ? { signal: options.signal } : {}),
    });
  }

  const customBase = await options.getRsshubBaseUrl?.();
  const candidates = buildRsshubCandidates(customBase, storedRsshubBase);
  const storedOrigin = getOriginSafe(cleanUrl);
  const timeoutMs = options.rsshubTimeoutMs ?? DEFAULT_RSSHUB_REFRESH_TIMEOUT_MS;
  let lastError: unknown;

  for (const base of candidates) {
    if (options.signal?.aborted) {
      throw new MiniPodError('cancelled', 'Feed refresh cancelled');
    }

    const candidateUrl = buildXiaoyuzhouRsshubUrl(xyzPodcastId, base);
    const sameOriginAsStored =
      storedOrigin !== undefined && getOriginSafe(candidateUrl) === storedOrigin;

    const headers = buildBaseHeaders(userAgent);
    if (sameOriginAsStored) {
      if (options.etag) headers['If-None-Match'] = options.etag;
      if (options.lastModified) headers['If-Modified-Since'] = options.lastModified;
    }

    const attemptCtrl = new AbortController();
    let timedOut = false;
    const onOuterAbort = () => attemptCtrl.abort(options.signal?.reason);
    if (options.signal) {
      options.signal.addEventListener('abort', onOuterAbort, { once: true });
    }
    const timer =
      timeoutMs > 0
        ? setTimeout(() => {
            timedOut = true;
            attemptCtrl.abort();
          }, timeoutMs)
        : undefined;

    try {
      const resp = await fetchWithBasicAuth(
        options.http,
        {
          url: candidateUrl,
          method: 'GET',
          headers,
          signal: attemptCtrl.signal,
          ...(timeoutMs > 0 ? { timeoutMs } : {}),
        },
        sameOriginAsStored ? creds : undefined,
      );

      if (resp.status === 304) {
        if (sameOriginAsStored) {
          return {
            kind: 'not-modified',
            ...(resp.headers['etag'] !== undefined ? { etag: resp.headers['etag'] } : {}),
            ...(resp.headers['last-modified'] !== undefined
              ? { lastModified: resp.headers['last-modified'] }
              : {}),
          };
        }
        // Unexpected 304 from a mirror that received no conditional headers -> try next candidate
        lastError = new MiniPodError(
          'network',
          `Unexpected HTTP 304 from RSSHub mirror ${candidateUrl}`,
          { details: { status: 304, url: candidateUrl } },
        );
        continue;
      }

      if (isFailoverEligibleStatus(resp.status)) {
        lastError = new MiniPodError('network', `RSSHub mirror failed with HTTP ${resp.status}`, {
          details: { status: resp.status, url: resp.finalUrl || candidateUrl },
        });
        continue;
      }

      if (resp.status === 401) {
        lastError = new MiniPodError('auth-required', `Authentication required for ${candidateUrl}`, {
          details: { status: 401, url: resp.finalUrl || candidateUrl },
        });
        continue;
      }

      if (resp.status === 404 || resp.status === 410) {
        lastError = new MiniPodError(
          'feed-not-found',
          `Feed returned HTTP ${resp.status} at ${resp.finalUrl || candidateUrl}`,
          { details: { status: resp.status, url: resp.finalUrl || candidateUrl } },
        );
        continue;
      }

      if (resp.status < 200 || resp.status >= 300) {
        lastError = new MiniPodError('network', `Feed refresh failed with HTTP ${resp.status}`, {
          details: { status: resp.status, url: resp.finalUrl || candidateUrl },
        });
        continue;
      }

      const finalUrl = resp.finalUrl || candidateUrl;
      const contentType = resp.headers['content-type'];
      const xmlText = decodeFeedBytes(await resp.bytes(), contentType);

      try {
        detectFeedType(xmlText);
      } catch (err) {
        const websiteTitle =
          err instanceof MiniPodError && typeof err.details?.['websiteTitle'] === 'string'
            ? err.details['websiteTitle']
            : undefined;
        if (Boolean(resp.headers['x-tengine-error']) || isAccessDeniedHtml(xmlText, websiteTitle)) {
          lastError = new MiniPodError(
            'network',
            `RSSHub mirror returned soft-403 access denied page at ${finalUrl}`,
            { details: { status: 403, reason: 'access-denied', url: finalUrl } },
          );
        } else {
          lastError = err;
        }
        continue;
      }

      const parsed = parseFeed(xmlText, { baseUrl: finalUrl });
      return {
        kind: 'parsed',
        parsed,
        finalUrl,
        ...(sameOriginAsStored && resp.headers['etag'] !== undefined
          ? { etag: resp.headers['etag'] }
          : {}),
        ...(sameOriginAsStored && resp.headers['last-modified'] !== undefined
          ? { lastModified: resp.headers['last-modified'] }
          : {}),
        usedRsshubMirror: true,
        sameOriginAsStored,
      };
    } catch (err) {
      if (options.signal?.aborted) {
        throw new MiniPodError('cancelled', 'Feed refresh cancelled');
      }
      if (timedOut) {
        lastError = new MiniPodError(
          'network',
          `RSSHub mirror timed out after ${timeoutMs}ms (${candidateUrl})`,
          { cause: err, details: { timeoutMs, url: candidateUrl } },
        );
      } else {
        lastError = err;
      }
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      if (options.signal) {
        options.signal.removeEventListener('abort', onOuterAbort);
      }
    }
  }

  if (lastError instanceof MiniPodError) throw lastError;
  if (lastError instanceof Error) throw MiniPodError.wrap(lastError, 'network');
  throw new MiniPodError('network', `All RSSHub instances failed while refreshing ${cleanUrl}`);
}

async function fetchStandardFeed(params: {
  readonly http: HttpClient;
  readonly cleanUrl: string;
  readonly userAgent: string;
  readonly credentials?: HttpBasicCredentials;
  readonly etag?: string;
  readonly lastModified?: string;
  readonly signal?: AbortSignal;
}): Promise<FetchFeedForRefreshResult> {
  const headers = buildBaseHeaders(params.userAgent);
  if (params.etag) headers['If-None-Match'] = params.etag;
  if (params.lastModified) headers['If-Modified-Since'] = params.lastModified;

  const resp = await fetchWithBasicAuth(
    params.http,
    {
      url: params.cleanUrl,
      method: 'GET',
      headers,
      ...(params.signal ? { signal: params.signal } : {}),
    },
    params.credentials,
  );

  if (resp.status === 304) {
    return {
      kind: 'not-modified',
      ...(resp.headers['etag'] !== undefined ? { etag: resp.headers['etag'] } : {}),
      ...(resp.headers['last-modified'] !== undefined
        ? { lastModified: resp.headers['last-modified'] }
        : {}),
    };
  }

  if (resp.status === 401) {
    throw new MiniPodError('auth-required', `Authentication required for ${params.cleanUrl}`, {
      details: { url: resp.finalUrl || params.cleanUrl },
    });
  }
  if (resp.status === 404 || resp.status === 410) {
    throw new MiniPodError(
      'feed-not-found',
      `Feed returned HTTP ${resp.status} at ${resp.finalUrl || params.cleanUrl}`,
      { details: { status: resp.status } },
    );
  }
  if (resp.status < 200 || resp.status >= 300) {
    throw new MiniPodError('network', `Feed refresh failed with HTTP ${resp.status}`, {
      details: { status: resp.status },
    });
  }

  const finalUrl = resp.finalUrl || params.cleanUrl;
  const xmlText = decodeFeedBytes(await resp.bytes(), resp.headers['content-type']);
  detectFeedType(xmlText);
  const parsed = parseFeed(xmlText, { baseUrl: finalUrl });

  let permanentRedirectUrl: string | undefined = RedirectRecorder.analyse(resp.chain)?.to;
  if (parsed.redirectUrl) {
    const candidate = prepareUrl(parsed.redirectUrl, finalUrl);
    if (candidate !== params.cleanUrl) {
      permanentRedirectUrl = candidate;
    }
  }

  return {
    kind: 'parsed',
    parsed,
    finalUrl,
    ...(resp.headers['etag'] !== undefined ? { etag: resp.headers['etag'] } : {}),
    ...(resp.headers['last-modified'] !== undefined
      ? { lastModified: resp.headers['last-modified'] }
      : {}),
    ...(permanentRedirectUrl !== undefined ? { permanentRedirectUrl } : {}),
    usedRsshubMirror: false,
    sameOriginAsStored: true,
  };
}
