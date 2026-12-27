import { MiniPodError } from '../../errors';
import { DEFAULT_USER_AGENT } from '../../http/userAgent';
import {
  GIST_GZIP_THRESHOLD_BYTES,
  SYNC_FILE_NAME,
  type CloudFileProvider,
  type HttpClient,
  type HttpRequest,
  type HttpResponse,
  type ProbeResult,
  type ReadResult,
  type WriteResult,
} from '../../types';
import { decodeBase64, encodeBase64 } from '../../util/base64';
import { gzipCompress, gzipDecompress, isGzipBase64, isGzipBytes } from '../../util/gzip';

const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder('utf-8');

const GITHUB_API_BASE = 'https://api.github.com';
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const ALLOWED_GIST_RAW_HOSTS = new Set([
  'gist.githubusercontent.com',
  'raw.githubusercontent.com',
  'api.github.com',
]);

/**
 * Validates that a GitHub Gist `raw_url` uses `https:` on an allowed GitHub host
 * (`gist.githubusercontent.com`, `raw.githubusercontent.com`, `api.github.com`) with default
 * HTTPS port and no embedded userInfo credentials before attaching a `Bearer` PAT.
 */
export function isAllowedGitHubRawUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== 'https:') return false;
    if (parsed.username || parsed.password) return false;
    if (parsed.port && parsed.port !== '443') return false;
    return ALLOWED_GIST_RAW_HOSTS.has(parsed.hostname.toLowerCase());
  } catch {
    return false;
  }
}

export interface GitHubGistProviderDeps {
  readonly token: string;
  readonly gistId?: string;
  readonly fileName?: string;
  readonly http: HttpClient;
  readonly onGistCreated?: (gistId: string) => void;
  readonly gzipThresholdBytes?: number;
  readonly apiBaseUrl?: string;
  readonly userAgent?: string;
}

interface GistFileJson {
  readonly filename?: string;
  readonly content?: string;
  readonly truncated?: boolean;
  readonly raw_url?: string;
}

interface GistResponseJson {
  readonly id?: string;
  readonly public?: boolean;
  readonly updated_at?: string;
  readonly history?: ReadonlyArray<{ readonly version?: string }>;
  readonly files?: Readonly<Record<string, GistFileJson | null | undefined>>;
}

function normalizeHttpEtag(raw: string | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  return trimmed.replace(/^W\//i, '');
}

async function isGitHubRateLimit403(resp: HttpResponse): Promise<boolean> {
  if (resp.status !== 403) return false;
  if (resp.headers['x-ratelimit-remaining'] === '0' || resp.headers['retry-after'] !== undefined) {
    return true;
  }
  try {
    const body = await resp.text();
    if (/rate limit|secondary rate limit|abuse detection/i.test(body)) {
      return true;
    }
  } catch {
    // Ignore read error
  }
  return false;
}

/**
 * GitHub Secret Gist `CloudFileProvider` (ARCHITECTURE.md §8.2):
 * - Uses `If-None-Match` / `ETag` (304 responses do not count against GitHub's rate limit)
 *   and consistent `updated_at` (or normalized ETag) conflict tags across `head`/`read`/`write`.
 * - Fetches `raw_url` **with the same `Authorization` header** whenever `truncated === true`.
 * - Stores already-gzipped payloads as Base64 (`H4sI...`) without re-compressing; plain JSON payloads
 *   are stored as raw UTF-8 up to `GIST_GZIP_THRESHOLD_BYTES` (800 KB) and switch to
 *   `CompressionStream('gzip')` + Base64 above it. `read()` always returns decompressed JSON bytes
 *   (bounded by `MAX_DECOMPRESSED_SYNC_BYTES`), which `parseSyncDocumentBytes` parses as plain JSON.
 * - Auto-discovers an existing secret Gist containing `SYNC_FILE_NAME` when `gistId` is omitted,
 *   and clears `gistId` on 404 so the next write can recreate cleanly.
 */
export class GitHubGistProvider implements CloudFileProvider {
  readonly id = 'gist' as const;
  readonly supportsNativeConditionalWrite = false;
  readonly supportsCheapHead = false;

  private gistId: string | undefined;
  private readonly token: string;
  private readonly fileName: string;
  private readonly http: HttpClient;
  private readonly onGistCreated?: (gistId: string) => void;
  private readonly gzipThresholdBytes: number;
  private readonly apiBase: string;
  private readonly userAgent: string;

  private lastHttpEtag: string | null = null;
  private lastReturnedTag: string | null = null;
  private discoveryAttempted = false;

  constructor(deps: GitHubGistProviderDeps) {
    this.token = deps.token.trim();
    this.gistId = deps.gistId?.trim() || undefined;
    this.fileName = deps.fileName?.trim() || SYNC_FILE_NAME;
    this.http = deps.http;
    this.gzipThresholdBytes = deps.gzipThresholdBytes ?? GIST_GZIP_THRESHOLD_BYTES;
    this.apiBase = (deps.apiBaseUrl ?? GITHUB_API_BASE).replace(/\/+$/, '');
    this.userAgent = deps.userAgent ?? DEFAULT_USER_AGENT;
    if (deps.onGistCreated !== undefined) {
      this.onGistCreated = deps.onGistCreated;
    }
  }

  getGistId(): string | undefined {
    return this.gistId;
  }

  private authHeaders(extra?: Record<string, string>): Record<string, string> {
    return {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${this.token}`,
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': this.userAgent,
      ...extra,
    };
  }

  /**
   * Sends a secret-bearing GitHub API/raw request with `maxRedirects: 0` and rejects any redirect
   * status (`301/302/303/307/308`) or followed redirect hops while permitting `304 Not Modified`.
   */
  private async sendNoRedirect(req: HttpRequest): Promise<HttpResponse> {
    const resp = await this.http({
      ...req,
      maxRedirects: 0,
    });
    if (REDIRECT_STATUSES.has(resp.status) || resp.chain.length > 0) {
      throw new MiniPodError(
        'network',
        `GitHub Gist request refused unexpected redirect (HTTP ${resp.status})`,
        { details: { status: resp.status } },
      );
    }
    return resp;
  }

  private extractVersionTag(resp: HttpResponse, parsed: GistResponseJson): string | null {
    // Prefer `history[0].version` (sub-second commit SHA returned on both GET and PATCH),
    // falling back to `updated_at` and normalized HTTP ETag (SYNC-P1-14).
    const commitVersion = parsed.history?.[0]?.version;
    const tag =
      (typeof commitVersion === 'string' && commitVersion.length > 0 ? commitVersion : null) ??
      parsed.updated_at ??
      normalizeHttpEtag(resp.headers['etag']);
    this.lastHttpEtag = resp.headers['etag'] ?? null;
    this.lastReturnedTag = tag;
    return tag;
  }

  private async classifyAuthOrRateLimit(resp: HttpResponse, action: string): Promise<MiniPodError> {
    if (resp.status === 403 && (await isGitHubRateLimit403(resp))) {
      return new MiniPodError('network', `GitHub Gist ${action} rate-limited (HTTP 403)`, {
        details: { status: 403, rateLimited: true },
      });
    }
    return new MiniPodError('sync-auth', `GitHub Gist ${action} unauthorized (HTTP ${resp.status})`, {
      details: { status: resp.status },
    });
  }

  /**
   * When `gistId` is not configured, scans the user's secret gists once to reuse an existing
   * MiniPod sync gist rather than creating a duplicate (SYNC-P2-08).
   * Only marks `discoveryAttempted = true` after a 2xx JSON array parse; 5xx/network errors throw
   * a retryable `network` error so `write()` never creates a duplicate gist.
   */
  private async discoverExistingGist(signal?: AbortSignal): Promise<string | undefined> {
    if (this.gistId || this.discoveryAttempted) return this.gistId;

    const resp = await this.sendNoRedirect({
      url: `${this.apiBase}/gists?per_page=100`,
      method: 'GET',
      headers: this.authHeaders(),
      ...(signal ? { signal } : {}),
    });

    if (resp.status === 401 || resp.status === 403) {
      throw await this.classifyAuthOrRateLimit(resp, 'list');
    }
    if (resp.status === 404) {
      return undefined;
    }
    if (resp.status < 200 || resp.status >= 300) {
      throw new MiniPodError('network', `GitHub Gist list failed (HTTP ${resp.status})`);
    }

    let list: unknown;
    try {
      list = JSON.parse(await resp.text());
    } catch (err) {
      throw new MiniPodError('network', 'GitHub Gist list returned invalid JSON', { cause: err });
    }
    if (!Array.isArray(list)) {
      throw new MiniPodError('network', 'GitHub Gist list returned unexpected payload');
    }

    this.discoveryAttempted = true;

    for (const item of list as GistResponseJson[]) {
      if (item && item.id && item.public === false && item.files && item.files[this.fileName]) {
        this.gistId = item.id;
        this.onGistCreated?.(item.id);
        return item.id;
      }
    }
    return undefined;
  }

  private async decodePayload(rawContent: string): Promise<Uint8Array> {
    const trimmed = rawContent.trimStart();
    if (trimmed.startsWith('{')) {
      return utf8Encoder.encode(rawContent);
    }
    if (isGzipBase64(trimmed)) {
      const compressed = decodeBase64(trimmed);
      if (typeof DecompressionStream === 'undefined') {
        // Hand the raw gzip bytes to `parseSyncDocumentBytes`, which maps the missing runtime support
        // to read-only `sync-schema` (`newerSchemaVersion`) like every other provider, instead of a
        // retryable `unsupported` error thrown from inside `read()`.
        return compressed;
      }
      return gzipDecompress(compressed);
    }
    throw new MiniPodError('sync-schema', 'Unrecognized Gist sync file payload encoding');
  }

  private async encodePayload(bytes: Uint8Array): Promise<string> {
    // Gist `content` is a UTF-8 string: already-gzipped sync payloads (from
    // `serializeSyncDocumentBytes`) are Base64-encoded as-is (`H4sI...`), never double-gzipped.
    if (isGzipBytes(bytes)) {
      return encodeBase64(bytes);
    }
    if (bytes.byteLength <= this.gzipThresholdBytes) {
      return utf8Decoder.decode(bytes);
    }
    const compressed = await gzipCompress(bytes);
    return encodeBase64(compressed);
  }

  async probe(signal?: AbortSignal): Promise<ProbeResult> {
    if (!this.token) {
      return {
        ok: false,
        exists: false,
        etag: null,
        error: new MiniPodError('sync-auth', 'GitHub personal access token is empty').toShape(),
      };
    }

    if (!this.gistId) {
      try {
        // Attempt secret gist discovery first; fall back to `/gists?per_page=1` if endpoint rejects `per_page=100`
        const resp = await this.sendNoRedirect({
          url: `${this.apiBase}/gists?per_page=100`,
          method: 'GET',
          headers: this.authHeaders(),
          ...(signal ? { signal } : {}),
        });
        if (resp.status === 401 || resp.status === 403) {
          const err = await this.classifyAuthOrRateLimit(resp, 'probe');
          return { ok: false, exists: false, etag: null, error: err.toShape() };
        }
        if (resp.status >= 200 && resp.status < 300) {
          let list: unknown;
          try {
            list = JSON.parse(await resp.text());
          } catch (err) {
            return {
              ok: false,
              exists: false,
              etag: null,
              error: new MiniPodError('network', 'GitHub probe returned invalid JSON', { cause: err }).toShape(),
            };
          }
          if (Array.isArray(list)) {
            this.discoveryAttempted = true;
            const found = (list as GistResponseJson[]).find(
              (item) =>
                item && item.id && item.public === false && item.files && item.files[this.fileName],
            );
            if (found?.id) {
              this.gistId = found.id;
              this.onGistCreated?.(found.id);
              const etag = await this.head(signal);
              return { ok: true, exists: etag !== null, etag };
            }
          }
          return { ok: true, exists: false, etag: null };
        }

        if (resp.status !== 404) {
          return {
            ok: false,
            exists: false,
            etag: null,
            error: new MiniPodError('network', `GitHub probe failed (HTTP ${resp.status})`).toShape(),
          };
        }

        // Fallback lightweight token check `/gists?per_page=1`
        const fallbackResp = await this.sendNoRedirect({
          url: `${this.apiBase}/gists?per_page=1`,
          method: 'GET',
          headers: this.authHeaders(),
          ...(signal ? { signal } : {}),
        });
        if (fallbackResp.status === 401 || fallbackResp.status === 403) {
          const err = await this.classifyAuthOrRateLimit(fallbackResp, 'probe');
          return { ok: false, exists: false, etag: null, error: err.toShape() };
        }
        if (fallbackResp.status >= 200 && fallbackResp.status < 300) {
          return { ok: true, exists: false, etag: null };
        }
        return {
          ok: false,
          exists: false,
          etag: null,
          error: new MiniPodError('network', `GitHub probe failed (HTTP ${fallbackResp.status})`).toShape(),
        };
      } catch (err) {
        return {
          ok: false,
          exists: false,
          etag: null,
          error: MiniPodError.wrap(err, 'network').toShape(),
        };
      }
    }

    try {
      const etag = await this.head(signal);
      return { ok: true, exists: etag !== null, etag };
    } catch (err) {
      return {
        ok: false,
        exists: false,
        etag: null,
        error: MiniPodError.wrap(err, 'network').toShape(),
      };
    }
  }

  async head(signal?: AbortSignal): Promise<string | null> {
    if (!this.gistId) {
      await this.discoverExistingGist(signal);
    }
    if (!this.gistId) return null;
    const resp = await this.sendNoRedirect({
      url: `${this.apiBase}/gists/${encodeURIComponent(this.gistId)}`,
      method: 'GET',
      headers: this.authHeaders(),
      ...(signal ? { signal } : {}),
    });

    if (resp.status === 404) {
      // Deleted Gist -> clear stale ID so next write recreates cleanly (SYNC-P1-14)
      this.gistId = undefined;
      this.lastHttpEtag = null;
      this.lastReturnedTag = null;
      return null;
    }
    if (resp.status === 401 || resp.status === 403) {
      throw await this.classifyAuthOrRateLimit(resp, 'head');
    }
    if (resp.status < 200 || resp.status >= 300) {
      throw new MiniPodError('network', `GitHub Gist check failed (HTTP ${resp.status})`);
    }

    const parsed = JSON.parse(await resp.text()) as GistResponseJson;
    const fileEntry = parsed.files?.[this.fileName];
    if (!fileEntry) return null;

    return this.extractVersionTag(resp, parsed);
  }

  async read(ifNoneMatch: string | null, signal?: AbortSignal): Promise<ReadResult> {
    if (!this.gistId) {
      await this.discoverExistingGist(signal);
    }
    if (!this.gistId) {
      return { kind: 'missing' };
    }

    const extra: Record<string, string> = {};
    if (ifNoneMatch !== null) {
      // Prefer the cached HTTP ETag when sending `If-None-Match` so GitHub can return 304
      extra['If-None-Match'] =
        ifNoneMatch === this.lastReturnedTag && this.lastHttpEtag !== null
          ? this.lastHttpEtag
          : ifNoneMatch;
    }

    const resp: HttpResponse = await this.sendNoRedirect({
      url: `${this.apiBase}/gists/${encodeURIComponent(this.gistId)}`,
      method: 'GET',
      headers: this.authHeaders(extra),
      ...(signal ? { signal } : {}),
    });

    if (resp.status === 304) {
      return { kind: 'not-modified' };
    }
    if (resp.status === 404) {
      // Deleted Gist -> clear stale ID so next write recreates cleanly (SYNC-P1-14)
      this.gistId = undefined;
      this.lastHttpEtag = null;
      this.lastReturnedTag = null;
      return { kind: 'missing' };
    }
    if (resp.status === 401 || resp.status === 403) {
      throw await this.classifyAuthOrRateLimit(resp, 'read');
    }
    if (resp.status < 200 || resp.status >= 300) {
      throw new MiniPodError('network', `GitHub Gist read failed (HTTP ${resp.status})`);
    }

    const parsed = JSON.parse(await resp.text()) as GistResponseJson;
    const fileEntry = parsed.files?.[this.fileName];
    if (!fileEntry) {
      return { kind: 'missing' };
    }

    const etag = this.extractVersionTag(resp, parsed);
    if (ifNoneMatch !== null && etag !== null && etag === ifNoneMatch) {
      return { kind: 'not-modified' };
    }

    let rawContent = fileEntry.content ?? '';
    if (fileEntry.truncated === true && fileEntry.raw_url) {
      if (!isAllowedGitHubRawUrl(fileEntry.raw_url)) {
        throw new MiniPodError(
          'network',
          'GitHub Gist raw_url rejected: untrusted host or non-HTTPS scheme',
        );
      }
      const rawResp = await this.sendNoRedirect({
        url: fileEntry.raw_url,
        method: 'GET',
        headers: {
          Authorization: `Bearer ${this.token}`,
          'User-Agent': this.userAgent,
        },
        ...(signal ? { signal } : {}),
      });
      if (rawResp.status === 401 || rawResp.status === 403) {
        throw await this.classifyAuthOrRateLimit(rawResp, 'raw_url');
      }
      if (rawResp.status < 200 || rawResp.status >= 300) {
        throw new MiniPodError('network', `GitHub Gist raw_url failed (HTTP ${rawResp.status})`);
      }
      rawContent = await rawResp.text();
    }

    const bytes = await this.decodePayload(rawContent);
    const updatedMs = parsed.updated_at ? Date.parse(parsed.updated_at) : Number.NaN;

    return {
      kind: 'blob',
      bytes,
      etag,
      ...(Number.isFinite(updatedMs) ? { lastModified: updatedMs } : {}),
    };
  }

  async write(bytes: Uint8Array, ifMatch: string | null, signal?: AbortSignal): Promise<WriteResult> {
    try {
      if (!this.gistId) {
        await this.discoverExistingGist(signal);
      }

      if (this.gistId) {
        const currentEtag = await this.head(signal);
        if (ifMatch === null) {
          if (currentEtag !== null) {
            return { kind: 'conflict' };
          }
        } else if (currentEtag !== ifMatch) {
          return { kind: 'conflict' };
        }
      } else if (ifMatch !== null) {
        return { kind: 'conflict' };
      }

      const content = await this.encodePayload(bytes);

      if (!this.gistId) {
        const createResp = await this.sendNoRedirect({
          url: `${this.apiBase}/gists`,
          method: 'POST',
          headers: this.authHeaders({ 'Content-Type': 'application/json; charset=UTF-8' }),
          body: JSON.stringify({
            description: 'MiniPod Cloud Sync',
            public: false,
            files: {
              [this.fileName]: { content },
            },
          }),
          ...(signal ? { signal } : {}),
        });

        if (createResp.status === 401 || createResp.status === 403) {
          const err = await this.classifyAuthOrRateLimit(createResp, 'create');
          return { kind: 'failed', cause: err, retryable: err.code === 'network' };
        }
        if (createResp.status < 200 || createResp.status >= 300) {
          return {
            kind: 'failed',
            cause: new MiniPodError('network', `GitHub Gist create failed (HTTP ${createResp.status})`),
            retryable: createResp.status >= 500 || createResp.status === 429,
          };
        }

        const created = JSON.parse(await createResp.text()) as GistResponseJson;
        if (created.id) {
          this.gistId = created.id;
          this.onGistCreated?.(created.id);
        }
        return {
          kind: 'ok',
          newEtag: this.extractVersionTag(createResp, created),
        };
      }

      const patchResp = await this.sendNoRedirect({
        url: `${this.apiBase}/gists/${encodeURIComponent(this.gistId)}`,
        method: 'PATCH',
        headers: this.authHeaders({ 'Content-Type': 'application/json; charset=UTF-8' }),
        body: JSON.stringify({
          files: {
            [this.fileName]: { content },
          },
        }),
        ...(signal ? { signal } : {}),
      });

      if (patchResp.status === 404) {
        this.gistId = undefined;
        this.lastHttpEtag = null;
        this.lastReturnedTag = null;
        return { kind: 'conflict' };
      }
      if (patchResp.status === 401 || patchResp.status === 403) {
        const err = await this.classifyAuthOrRateLimit(patchResp, 'update');
        return { kind: 'failed', cause: err, retryable: err.code === 'network' };
      }
      if (patchResp.status < 200 || patchResp.status >= 300) {
        return {
          kind: 'failed',
          cause: new MiniPodError('network', `GitHub Gist update failed (HTTP ${patchResp.status})`),
          retryable: patchResp.status >= 500 || patchResp.status === 429,
        };
      }

      const updated = JSON.parse(await patchResp.text()) as GistResponseJson;
      return {
        kind: 'ok',
        newEtag: this.extractVersionTag(patchResp, updated),
      };
    } catch (err) {
      const wrapped = MiniPodError.wrap(err, 'network');
      return {
        kind: 'failed',
        cause: wrapped,
        retryable: wrapped.code !== 'sync-auth' && wrapped.code !== 'cancelled',
      };
    }
  }

  async deleteRemote(signal?: AbortSignal): Promise<void> {
    if (!this.gistId) return;
    const resp = await this.sendNoRedirect({
      url: `${this.apiBase}/gists/${encodeURIComponent(this.gistId)}`,
      method: 'DELETE',
      headers: this.authHeaders(),
      ...(signal ? { signal } : {}),
    });
    if (resp.status !== 404 && (resp.status < 200 || resp.status >= 300)) {
      if (resp.status === 401 || resp.status === 403) {
        throw await this.classifyAuthOrRateLimit(resp, 'delete');
      }
      throw new MiniPodError('network', `GitHub Gist delete failed (HTTP ${resp.status})`);
    }
    this.gistId = undefined;
    this.lastHttpEtag = null;
    this.lastReturnedTag = null;
  }
}

export function createGitHubGistProvider(deps: GitHubGistProviderDeps): GitHubGistProvider {
  return new GitHubGistProvider(deps);
}
