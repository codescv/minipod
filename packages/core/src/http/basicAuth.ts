import type { HttpBasicCredentials, HttpClient, HttpRequest, HttpResponse, RedirectHop } from '../types';
import { encodeBase64, encodeIso88591 } from '../util/base64';
import { extractUrlCredentials } from '../util/url';

const utf8Encoder = new TextEncoder();

export type BasicAuthCharset = 'ISO-8859-1' | 'UTF-8';

/**
 * Port of AntennaPod's `HttpCredentialEncoder.encode(username, password, charset)`.
 * Returns `"Basic <base64>"`.
 */
export function encodeBasicAuth(
  username: string,
  password: string,
  charset: BasicAuthCharset = 'ISO-8859-1',
): string {
  const raw = `${username}:${password}`;
  const bytes = charset === 'ISO-8859-1' ? encodeIso88591(raw) : utf8Encoder.encode(raw);
  return `Basic ${encodeBase64(bytes)}`;
}

/**
 * Produces the ordered Basic Auth header candidates matching AntennaPod's
 * `BasicAuthorizationInterceptor`: `ISO-8859-1` first, then `UTF-8` if distinct.
 */
export function encodeBasicAuthHeaders(credentials: HttpBasicCredentials): readonly string[] {
  const iso = encodeBasicAuth(credentials.username, credentials.password, 'ISO-8859-1');
  const utf8 = encodeBasicAuth(credentials.username, credentials.password, 'UTF-8');
  return iso === utf8 ? [iso] : [iso, utf8];
}

/**
 * Extracts the `realm="..."` parameter from a `WWW-Authenticate` response header if present.
 */
export function parseWwwAuthenticateRealm(headerValue: string | undefined): string | undefined {
  if (!headerValue) return undefined;
  const quoted = /realm="([^"]*)"/i.exec(headerValue);
  if (quoted) return quoted[1];
  const unquoted = /realm=([^\s,;]+)/i.exec(headerValue);
  return unquoted ? unquoted[1] : undefined;
}

const BASIC_CHALLENGE_RE = /(?:^|,\s*)Basic(?:\s|$)/i;

function parseHttpUrl(raw: string): URL | null {
  try {
    const u = new URL(raw);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    if (!u.hostname) return null;
    return u;
  } catch {
    return null;
  }
}

function effectivePort(url: URL): number {
  if (url.port) {
    const parsed = Number.parseInt(url.port, 10);
    if (Number.isFinite(parsed)) return parsed;
  }
  return url.protocol === 'https:' ? 443 : 80;
}

/**
 * Returns `true` iff `toUrl` has the same host as `fromUrl` AND either:
 * - identical scheme and effective port, OR
 * - a same-host `http:` -> `https:` upgrade (default `80 -> 443` or identical explicit port).
 * Strictly returns `false` on `https:` -> `http:` downgrades and cross-host transitions.
 */
export function isSameOriginOrHttpsUpgrade(fromUrl: string, toUrl: string): boolean {
  const a = parseHttpUrl(fromUrl);
  const b = parseHttpUrl(toUrl);
  if (!a || !b) return false;
  if (a.hostname.toLowerCase() !== b.hostname.toLowerCase()) return false;
  const pa = effectivePort(a);
  const pb = effectivePort(b);
  if (a.protocol === b.protocol) {
    return pa === pb;
  }
  if (a.protocol === 'http:' && b.protocol === 'https:') {
    return (pa === 80 && pb === 443) || pa === pb;
  }
  return false;
}

/**
 * Returns `true` if `fromUrl` is `https:` and `toUrl` is not `https:` (or if `toUrl` is invalid).
 */
export function isHttpsDowngrade(fromUrl: string, toUrl: string): boolean {
  const a = parseHttpUrl(fromUrl);
  const b = parseHttpUrl(toUrl);
  if (!a || !b) return true;
  return a.protocol === 'https:' && b.protocol !== 'https:';
}

/**
 * Returns `true` if any hop in `chain` or `initialUrl -> finalUrl` downgraded `https:` -> `http:`.
 */
export function hasHttpsDowngradeInChain(
  initialUrl: string,
  finalUrl: string,
  chain: readonly RedirectHop[],
): boolean {
  const start = parseHttpUrl(initialUrl);
  const end = parseHttpUrl(finalUrl);
  if (!start || !end) return true;
  if (start.protocol === 'https:' && end.protocol !== 'https:') return true;

  let sawHttps = start.protocol === 'https:';
  for (const hop of chain) {
    const hopFrom = parseHttpUrl(hop.url);
    if (hopFrom?.protocol === 'https:') sawHttps = true;
    const hopTo = parseHttpUrl(hop.location);
    if (!hopTo) return true;
    if (sawHttps && hopTo.protocol !== 'https:') return true;
    if (hopTo.protocol === 'https:') sawHttps = true;
  }
  return sawHttps && end.protocol !== 'https:';
}

/**
 * Returns `true` iff every hop in `chain` and `initialUrl -> finalUrl` stays on the same origin
 * (or performs only same-host `http:` -> `https:` upgrades).
 */
export function staysSameOriginOrHttpsUpgrade(
  initialUrl: string,
  finalUrl: string,
  chain: readonly RedirectHop[],
): boolean {
  if (!isSameOriginOrHttpsUpgrade(initialUrl, finalUrl)) return false;
  let current = initialUrl;
  for (const hop of chain) {
    if (!isSameOriginOrHttpsUpgrade(current, hop.location)) return false;
    current = hop.location;
  }
  return isSameOriginOrHttpsUpgrade(current, finalUrl);
}

/**
 * Returns `true` iff a `WWW-Authenticate` response header advertises an HTTP `Basic` challenge.
 */
export function hasBasicAuthChallenge(headerValue: string | undefined): boolean {
  if (!headerValue) return false;
  return BASIC_CHALLENGE_RE.test(headerValue.trim());
}

/**
 * Executes an `HttpRequest` with AntennaPod's two-stage Basic Auth challenge-response pipeline:
 * 1. Sends unauthenticated request first (stripping URL `userInfo` if present).
 * 2. On HTTP 401, resolves credentials from URL `userInfo` -> `request.auth` -> `fallbackCredentials`.
 * 3. Retries against `response.finalUrl` with `ISO-8859-1` first, then `UTF-8` if 401 persists.
 *    - Never sends credentials after an `https -> http` downgrade.
 *    - Never re-attaches caller-supplied `Authorization` (`Bearer`/PAT/WebDAV) across origins or
 *      after an `https -> http` downgrade.
 *    - Allows cross-origin paid-feed Basic Auth retries only when no downgrade occurred and the
 *      destination challenges with `WWW-Authenticate: Basic`.
 */
export async function fetchWithBasicAuth(
  http: HttpClient,
  request: HttpRequest,
  fallbackCredentials?: HttpBasicCredentials,
): Promise<HttpResponse> {
  const { cleanUrl, credentials: urlCredentials } = extractUrlCredentials(request.url);
  const effectiveCreds = urlCredentials ?? request.auth ?? fallbackCredentials;

  // Strip `auth` on the initial probe if we are driving the retry loop here, OR pass cleanUrl
  // while letting hosts that don't handle `auth` rely on our explicit `Authorization` retry.
  const { auth: _ignoredAuth, ...restReq } = request;
  const initialReq: HttpRequest = { ...restReq, url: cleanUrl };

  const firstResp = await http(initialReq);
  if (firstResp.status !== 401) {
    return firstResp;
  }

  const targetUrl = firstResp.finalUrl || cleanUrl;
  const downgraded = hasHttpsDowngradeInChain(cleanUrl, targetUrl, firstResp.chain);
  const sameOriginChain = staysSameOriginOrHttpsUpgrade(cleanUrl, targetUrl, firstResp.chain);

  // If caller already supplied an explicit Authorization header (e.g. Bearer/PAT/WebDAV),
  // NEVER re-attach it across origins or after an HTTPS -> HTTP downgrade.
  const existingAuth =
    request.headers?.['Authorization'] ?? request.headers?.['authorization'];
  if (existingAuth) {
    if (!downgraded && sameOriginChain && firstResp.finalUrl && firstResp.finalUrl !== cleanUrl) {
      const redirectedResp = await http({
        ...initialReq,
        url: firstResp.finalUrl,
        headers: { ...request.headers, Authorization: existingAuth },
      });
      return mergeRedirectChains(firstResp.chain, redirectedResp);
    }
    return firstResp;
  }

  if (!effectiveCreds) {
    return firstResp;
  }

  // Never retry Basic Auth after an HTTPS -> HTTP downgrade.
  if (downgraded) {
    return firstResp;
  }

  // Cross-origin paid-feed Basic Auth retry requires an explicit `WWW-Authenticate: Basic` challenge.
  if (!sameOriginChain && !hasBasicAuthChallenge(firstResp.headers['www-authenticate'])) {
    return firstResp;
  }

  const candidates = encodeBasicAuthHeaders(effectiveCreds);
  let lastResp = firstResp;
  let accumulatedChain: readonly RedirectHop[] = firstResp.chain;
  let currentTarget = targetUrl;

  for (let i = 0; i < candidates.length; i++) {
    const authHeader = candidates[i]!;
    const retryResp = await http({
      ...initialReq,
      url: currentTarget,
      headers: {
        ...request.headers,
        Authorization: authHeader,
      },
    });
    lastResp = mergeRedirectChains(accumulatedChain, retryResp);
    accumulatedChain = lastResp.chain;
    if (lastResp.status !== 401) {
      return lastResp;
    }

    // Before sending the next charset candidate, re-validate if the previous attempt redirected.
    if (i + 1 < candidates.length) {
      const nextTarget = retryResp.finalUrl || currentTarget;
      const attemptRedirected = retryResp.chain.length > 0 || nextTarget !== currentTarget;
      if (attemptRedirected) {
        if (hasHttpsDowngradeInChain(cleanUrl, nextTarget, accumulatedChain)) {
          return lastResp;
        }
        const stillSameOrigin = staysSameOriginOrHttpsUpgrade(cleanUrl, nextTarget, accumulatedChain);
        if (!stillSameOrigin && !hasBasicAuthChallenge(lastResp.headers['www-authenticate'])) {
          return lastResp;
        }
      }
      currentTarget = nextTarget;
    }
  }

  return lastResp;
}

function mergeRedirectChains(prefix: readonly RedirectHop[], resp: HttpResponse): HttpResponse {
  if (prefix.length === 0) return resp;
  return {
    status: resp.status,
    headers: resp.headers,
    finalUrl: resp.finalUrl,
    chain: [...prefix, ...resp.chain],
    bytes: () => resp.bytes(),
    text: () => resp.text(),
  };
}

export const BasicAuth = {
  encode: encodeBasicAuth,
  encodeHeaders: encodeBasicAuthHeaders,
  parseRealm: parseWwwAuthenticateRealm,
  fetchWithRetry: fetchWithBasicAuth,
} as const;
