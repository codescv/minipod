import { FeedUrlNotFoundError, MiniPodError } from '../errors';
import { decodeFeedBytes } from '../feed/decode';
import { discoverFeeds } from '../feed/HtmlFeedDiscoverer';
import { parseFeed } from '../feed/SyndParser';
import { detectFeedType } from '../feed/TypeDetector';
import { fetchWithBasicAuth, parseWwwAuthenticateRealm } from '../http/basicAuth';
import { RedirectRecorder } from '../http/redirectRecorder';
import { DEFAULT_USER_AGENT } from '../http/userAgent';
import type {
  FeedKey,
  FeedPreview,
  HttpBasicCredentials,
  HttpClient,
  PermanentRedirect,
  PodcastSearcherRegistry,
  ResolveResult,
} from '../types';
import { extractUrlCredentials, extractUrlFromSharedText } from '../util/url';
import {
  buildRsshubCandidates,
  buildXiaoyuzhouRsshubUrl,
  extractXiaoyuzhouPodcastId,
  feedKey,
  isRestrictedFeedHost,
  isXiaoyuzhouEpisodeUrl,
  prepareUrl,
} from './UrlNormalizer';

export interface FeedUrlResolverDeps {
  readonly http: HttpClient;
  readonly registry: PodcastSearcherRegistry;
  readonly userAgent?: string;
  readonly isSubscribed?: (key: FeedKey) => boolean | Promise<boolean>;
  readonly createPreviewId?: () => string;
  /** Optional custom RSSHub base URL getter (tried first before built-in public fallbacks). */
  readonly getRsshubBaseUrl?: () => string | undefined | Promise<string | undefined>;
  /** Per-instance timeout when failing over across RSSHub mirrors (default 8000ms). */
  readonly rsshubTimeoutMs?: number;
}

export interface ResolveUrlOptions {
  readonly credentials?: HttpBasicCredentials;
  readonly signal?: AbortSignal;
}

function defaultPreviewId(): string {
  const bytes = new Uint8Array(8);
  crypto.getRandomValues(bytes);
  let hex = 'p_';
  for (let i = 0; i < bytes.length; i++) {
    hex += bytes[i]!.toString(16).padStart(2, '0');
  }
  return hex;
}

function extractDisplayHostname(rawUrl: string): string | undefined {
  try {
    const host = new URL(rawUrl).hostname.trim().toLowerCase().replace(/^www\./, '');
    return host || undefined;
  } catch {
    return undefined;
  }
}

function isCleartextTransportError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /app transport security|cleartext|requires the use of a secure connection/i.test(msg);
}

/**
 * Detects soft-403 / WAF / CDN access-denied HTML landing pages returned with HTTP 200
 * (for example Xiaoyuzhou `feed.xyzfm.space` 302 -> static `403 · 无法访问` HTML page,
 * Cloudflare / Tengine / Akamai block pages) without false-positiving on ordinary websites.
 */
export function isAccessDeniedHtml(html: string, websiteTitle?: string): boolean {
  let title = websiteTitle?.trim();
  if (!title) {
    const match = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html);
    title = match?.[1]?.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
  }
  if (!title) return false;
  if (
    /^(?:error\s+)?403(?:\b|[\s·:：|\-/]|$)/i.test(title) ||
    /\b403\s+forbidden\b/i.test(title) ||
    /^(?:access\s+denied|forbidden|attention\s+required!?)\b/i.test(title) ||
    /^(?:暂时)?(?:无法访问|访问受限|禁止访问|拒绝访问)/.test(title)
  ) {
    return true;
  }
  if (
    /\bjust\s+a\s+moment\b/i.test(title) &&
    /_cf_chl|challenge-platform|cf-browser-verification/i.test(html)
  ) {
    return true;
  }
  return false;
}

/**
 * Implements the full URL resolution pipeline (ARCHITECTURE.md §4.1.2):
 * 1. Extract URL from share text if needed & normalize via `UrlNormalizer.prepare`.
 * 2. Translate Apple Podcasts / iTunes URLs via `registry.lookupUrl`; if Apple omits `feedUrl`
 *    (`FeedUrlNotFoundError`), run AntennaPod's `tryToRetrieveFeedUrlBySearch` exact title+author fallback.
 * 3. Fetch with Basic Auth challenge-response + redirect chain tracking.
 * 4. Run `TypeDetector` -> `SyndParser` (recording 301/308, `http->https`, or `<itunes:new-feed-url>`).
 * 5. On HTML webpages, run `HtmlFeedDiscoverer`: 1 feed -> auto-follow, N feeds -> `choices`, 0 -> `unsupported-feed`.
 */
const DEFAULT_RSSHUB_ATTEMPT_TIMEOUT_MS = 8_000;

function extractRsshubOriginFromUrl(rawUrl: string): string | undefined {
  try {
    const u = new URL(rawUrl);
    if (/\/xiaoyuzhou\/podcast\/[0-9a-f]{24}/i.test(u.pathname)) {
      const idx = u.pathname.toLowerCase().indexOf('/xiaoyuzhou/podcast/');
      const prefix = idx > 0 ? u.pathname.slice(0, idx) : '';
      return `${u.origin}${prefix}`;
    }
    return undefined;
  } catch {
    return undefined;
  }
}

function extractXiaoyuzhouPidFromHtml(html: string): string | undefined {
  const pathMatch = /\/podcast\/([0-9a-f]{24})(?:[/?#"']|$)/i.exec(html);
  if (pathMatch?.[1]) return pathMatch[1].toLowerCase();
  const jsonMatch = /"pid"\s*:\s*"([0-9a-f]{24})"/i.exec(html);
  return jsonMatch?.[1]?.toLowerCase();
}

export class FeedUrlResolver {
  private readonly http: HttpClient;
  private readonly registry: PodcastSearcherRegistry;
  private readonly userAgent: string;
  private readonly isSubscribed?: (key: FeedKey) => boolean | Promise<boolean>;
  private readonly createPreviewId: () => string;
  private readonly getRsshubBaseUrl?: () => string | undefined | Promise<string | undefined>;
  private readonly rsshubTimeoutMs: number;

  constructor(deps: FeedUrlResolverDeps) {
    this.http = deps.http;
    this.registry = deps.registry;
    this.userAgent = deps.userAgent ?? DEFAULT_USER_AGENT;
    if (deps.isSubscribed !== undefined) this.isSubscribed = deps.isSubscribed;
    this.createPreviewId = deps.createPreviewId ?? defaultPreviewId;
    if (deps.getRsshubBaseUrl !== undefined) this.getRsshubBaseUrl = deps.getRsshubBaseUrl;
    this.rsshubTimeoutMs = deps.rsshubTimeoutMs ?? DEFAULT_RSSHUB_ATTEMPT_TIMEOUT_MS;
  }

  async resolve(input: string, options?: ResolveUrlOptions): Promise<ResolveResult> {
    const trimmed = input.trim();
    if (!trimmed) {
      throw new MiniPodError('invalid-url', 'URL must not be empty');
    }

    const candidate = /\s/.test(trimmed) ? (extractUrlFromSharedText(trimmed) ?? trimmed) : trimmed;
    let targetUrl = prepareUrl(candidate);

    if (this.registry.urlNeedsLookup(targetUrl)) {
      targetUrl = await this.lookupWithSearchFallback(targetUrl, options?.signal);
      targetUrl = prepareUrl(targetUrl);
    }

    // Direct Xiaoyuzhou podcast webpage or RSSHub Xiaoyuzhou URL -> resolve via RSSHub failover chain
    const directXyzId = extractXiaoyuzhouPodcastId(targetUrl);
    if (directXyzId) {
      const preferOrigin = extractRsshubOriginFromUrl(targetUrl);
      return this.resolveViaRsshub(directXyzId, options, preferOrigin);
    }

    try {
      return await this.fetchAndInspect(targetUrl, options, true);
    } catch (err) {
      const isAccessDenied =
        err instanceof MiniPodError &&
        (err.details?.['reason'] === 'access-denied' || err.details?.['status'] === 403);
      if (isAccessDenied && isRestrictedFeedHost(targetUrl) && this.registry.lookupWebsiteUrl) {
        const websiteUrl = await this.registry.lookupWebsiteUrl(targetUrl, options?.signal);
        const fallbackXyzId = websiteUrl ? extractXiaoyuzhouPodcastId(websiteUrl) : undefined;
        if (fallbackXyzId) {
          try {
            return await this.resolveViaRsshub(fallbackXyzId, options);
          } catch {
            // Fall through and surface the clear 403 error on the original host
          }
        }
      }
      throw err;
    }
  }

  private async resolveViaRsshub(
    podcastId: string,
    options?: ResolveUrlOptions,
    preferOrigin?: string,
  ): Promise<ResolveResult> {
    const customBase = await this.getRsshubBaseUrl?.();
    const candidates = buildRsshubCandidates(customBase, preferOrigin);
    let lastError: unknown;

    for (const base of candidates) {
      if (options?.signal?.aborted) {
        throw new MiniPodError('cancelled', 'Feed resolution cancelled');
      }
      const rsshubUrl = buildXiaoyuzhouRsshubUrl(podcastId, base);
      const attemptCtrl = new AbortController();
      const onOuterAbort = () => attemptCtrl.abort(options?.signal?.reason);
      if (options?.signal) {
        options.signal.addEventListener('abort', onOuterAbort, { once: true });
      }
      const timer = setTimeout(() => attemptCtrl.abort(), this.rsshubTimeoutMs);
      try {
        return await this.fetchAndInspect(
          rsshubUrl,
          { ...(options ?? {}), signal: attemptCtrl.signal },
          false,
        );
      } catch (err) {
        lastError = err;
        if (options?.signal?.aborted) {
          throw new MiniPodError('cancelled', 'Feed resolution cancelled');
        }
      } finally {
        clearTimeout(timer);
        if (options?.signal) {
          options.signal.removeEventListener('abort', onOuterAbort);
        }
      }
    }

    if (lastError instanceof Error) throw lastError;
    throw new MiniPodError('network', `All RSSHub instances failed for Xiaoyuzhou podcast ${podcastId}`);
  }

  private async lookupWithSearchFallback(url: string, signal?: AbortSignal): Promise<string> {
    try {
      return await this.registry.lookupUrl(url, signal);
    } catch (err) {
      if (!(err instanceof FeedUrlNotFoundError)) {
        throw err;
      }
      // Port of AntennaPod `OnlineFeedViewActivity.tryToRetrieveFeedUrlBySearch`
      const query = `${err.trackName} ${err.artistName}`.trim();
      if (!query) throw err;

      const results = await this.registry.byId('combined').search(query, signal);
      const wantTitle = err.trackName.trim().toLowerCase();
      const wantAuthor = err.artistName.trim().toLowerCase();

      for (const r of results) {
        const gotTitle = r.title.trim().toLowerCase();
        const gotAuthor = (r.author ?? '').trim().toLowerCase();
        if (gotTitle === wantTitle && gotAuthor === wantAuthor && !this.registry.urlNeedsLookup(r.feedUrl)) {
          return r.feedUrl;
        }
      }
      throw err;
    }
  }

  private async fetchAndInspect(
    rawFetchUrl: string,
    options: ResolveUrlOptions | undefined,
    allowHtmlDiscovery: boolean,
  ): Promise<ResolveResult> {
    const { cleanUrl, credentials: inlineCreds } = extractUrlCredentials(rawFetchUrl);
    const effectiveCreds = inlineCreds ?? options?.credentials;

    let resp;
    try {
      resp = await fetchWithBasicAuth(
        this.http,
        {
          url: cleanUrl,
          method: 'GET',
          headers: {
            Accept:
              'application/rss+xml, application/atom+xml, application/rdf+xml, application/xml, text/xml;q=0.9, text/html;q=0.8, */*;q=0.5',
            'User-Agent': this.userAgent,
          },
          ...(options?.signal ? { signal: options.signal } : {}),
        },
        effectiveCreds,
      );
    } catch (err) {
      // Defense-in-depth when an OS policy (e.g., iOS ATS / Android cleartext restriction) blocks
      // plain `http://`: retry once over `https://` before failing.
      if (/^http:\/\//i.test(cleanUrl) && isCleartextTransportError(err)) {
        return this.fetchAndInspect(rawFetchUrl.replace(/^http:\/\//i, 'https://'), options, allowHtmlDiscovery);
      }
      throw err;
    }

    const finalUrl = resp.finalUrl || cleanUrl;

    if (resp.status === 401) {
      const wwwAuth = resp.headers['www-authenticate'];
      const realm = parseWwwAuthenticateRealm(wwwAuth);
      return {
        kind: 'auth-required',
        url: finalUrl,
        ...(realm ? { realm } : {}),
      };
    }

    if (resp.status === 403) {
      const sourceHost = extractDisplayHostname(cleanUrl) ?? extractDisplayHostname(finalUrl) ?? cleanUrl;
      throw new MiniPodError(
        'network',
        `Feed host (${sourceHost}) blocked access (HTTP 403 — IP or access restricted)`,
        {
          details: {
            status: 403,
            reason: 'access-denied',
            host: sourceHost,
            url: finalUrl,
            sourceUrl: cleanUrl,
          },
        },
      );
    }

    if (resp.status === 404 || resp.status === 410) {
      throw new MiniPodError('feed-not-found', `Feed not found at ${finalUrl} (HTTP ${resp.status})`, {
        details: { status: resp.status, url: finalUrl },
      });
    }

    if (resp.status < 200 || resp.status >= 300) {
      throw new MiniPodError('network', `Failed to fetch feed (HTTP ${resp.status})`, {
        details: { status: resp.status, url: finalUrl },
      });
    }

    const contentType = resp.headers['content-type'];
    const text = decodeFeedBytes(await resp.bytes(), contentType);

    try {
      detectFeedType(text);
    } catch (err) {
      const isHtmlLike =
        (err instanceof MiniPodError && err.details?.['isHtml'] === true) ||
        Boolean(contentType && /text\/html|application\/xhtml\+xml/i.test(contentType));

      if (allowHtmlDiscovery && isHtmlLike) {
        if (isXiaoyuzhouEpisodeUrl(finalUrl) || isXiaoyuzhouEpisodeUrl(cleanUrl)) {
          const episodePid = extractXiaoyuzhouPidFromHtml(text);
          if (episodePid) {
            return this.resolveViaRsshub(episodePid, options);
          }
        }
        const discovered = discoverFeeds(text, finalUrl);
        if (discovered.length === 1) {
          return this.fetchAndInspect(prepareUrl(discovered[0]!.url, finalUrl), options, false);
        }
        if (discovered.length > 1) {
          return {
            kind: 'choices',
            pageUrl: finalUrl,
            choices: discovered,
          };
        }
      }

      if (isHtmlLike) {
        const websiteTitle =
          err instanceof MiniPodError && typeof err.details?.['websiteTitle'] === 'string'
            ? err.details['websiteTitle']
            : undefined;
        if (Boolean(resp.headers['x-tengine-error']) || isAccessDeniedHtml(text, websiteTitle)) {
          const sourceHost = extractDisplayHostname(cleanUrl) ?? extractDisplayHostname(finalUrl) ?? cleanUrl;
          throw new MiniPodError(
            'network',
            `Feed host (${sourceHost}) blocked access (HTTP 403 — IP or access restricted)`,
            {
              details: {
                status: 403,
                reason: 'access-denied',
                host: sourceHost,
                url: finalUrl,
                sourceUrl: cleanUrl,
                ...(websiteTitle ? { websiteTitle } : {}),
              },
            },
          );
        }
        if (allowHtmlDiscovery) {
          throw new MiniPodError('unsupported-feed', 'Website does not contain any RSS or Atom feed links', {
            details: {
              url: finalUrl,
              ...(err instanceof MiniPodError && err.details ? err.details : {}),
            },
          });
        }
      }
      throw err;
    }

    const parsed = parseFeed(text, { baseUrl: finalUrl });

    const chainPermRedirect = RedirectRecorder.analyse(resp.chain);
    let permanentRedirect: PermanentRedirect | undefined = chainPermRedirect;
    let canonicalFetchUrl = chainPermRedirect ? chainPermRedirect.to : cleanUrl;

    if (parsed.redirectUrl) {
      const preparedNewUrl = prepareUrl(parsed.redirectUrl, finalUrl);
      if (preparedNewUrl !== canonicalFetchUrl) {
        permanentRedirect = {
          from: cleanUrl,
          to: preparedNewUrl,
          reason: '301',
        };
        canonicalFetchUrl = preparedNewUrl;
      }
    }

    const key = feedKey(canonicalFetchUrl);
    const alreadySubscribed = this.isSubscribed ? await this.isSubscribed(key) : false;

    const preview: FeedPreview = {
      previewId: this.createPreviewId(),
      feedKey: key,
      url: canonicalFetchUrl,
      parsed,
      episodeCount: parsed.episodes.length,
      alreadySubscribed,
      ...(permanentRedirect ? { permanentRedirect } : {}),
    };

    return { kind: 'feed', preview };
  }
}

export function createFeedUrlResolver(deps: FeedUrlResolverDeps): FeedUrlResolver {
  return new FeedUrlResolver(deps);
}
