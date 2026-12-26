/**
 * Android Google Drive OAuth token provider over `MiniPodPlugin.auth.googleSignIn`
 * (`ARCHITECTURE.md §3.2`, `§8.2`).
 */
import { MiniPodError, type EpochMs, type TokenProvider } from '@minipod/core';
import type { MiniPodPlugin } from '../plugin-types';

const DRIVE_APPDATA_SCOPE = 'https://www.googleapis.com/auth/drive.appdata';
const DRIVE_FILE_SCOPE = 'https://www.googleapis.com/auth/drive.file';
const EXPIRY_BUFFER_MS = 60_000;

interface CachedToken {
  readonly accessToken: string;
  readonly expiresAt: EpochMs;
  readonly accountEmail?: string;
}

interface InFlightRefresh {
  readonly promise: Promise<string>;
  readonly forceRefresh: boolean;
}

function extractErrorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (
    typeof err === 'object' &&
    err !== null &&
    'message' in err &&
    typeof (err as { message?: unknown }).message === 'string'
  ) {
    return (err as { message: string }).message;
  }
  return String(err);
}

function extractErrorCode(err: unknown): string | undefined {
  if (typeof err === 'object' && err !== null && 'code' in err) {
    const raw = (err as { code?: unknown }).code;
    if (typeof raw === 'string') {
      const normalized = raw.trim().toLowerCase();
      return normalized.length > 0 ? normalized : undefined;
    }
  }
  return undefined;
}

function classifyDriveAuthError(err: unknown): MiniPodError {
  if (err instanceof MiniPodError) return err;
  const code = extractErrorCode(err);
  const msg = extractErrorMessage(err);

  if (code === 'network' || code === 'busy') {
    return new MiniPodError('network', msg || 'Google Drive token refresh network error', {
      cause: err,
    });
  }
  if (code === 'cancelled' || code === 'canceled') {
    return new MiniPodError('cancelled', msg || 'Google Drive authorization cancelled', {
      cause: err,
    });
  }
  if (code === 'unsupported') {
    return new MiniPodError(
      'unsupported',
      msg || 'Google Play Services Sign-In is not available on this device',
      { cause: err },
    );
  }

  // Preserve transient connectivity / Play Services I/O errors as retryable `network` (SYNC-P1-14).
  if (
    /network|timeout|timed out|offline|unreachable|ioexception|unknownhost|socket|connection|service unavailable|service_not_available|internal_error|50[0-4]|429/i.test(
      msg,
    )
  ) {
    return new MiniPodError('network', msg || 'Google Drive token refresh network error', {
      cause: err,
    });
  }
  return new MiniPodError('sync-auth', msg || 'Google Drive token refresh failed', {
    cause: err,
  });
}

export class AndroidDriveAuthManager {
  private readonly plugin: Pick<MiniPodPlugin, 'auth'>;
  private readonly tokenByScope = new Map<string, CachedToken>();
  private readonly inFlightByKey = new Map<string, InFlightRefresh>();
  private authEpoch = 0;
  private lastSafFallbackUri: string | undefined;
  private lastAuthorizedEmail: string | undefined;

  constructor(plugin: Pick<MiniPodPlugin, 'auth'>) {
    this.plugin = plugin;
  }

  static scopeFor(mode: 'drive-appdata' | 'drive-file'): string {
    return mode === 'drive-appdata' ? DRIVE_APPDATA_SCOPE : DRIVE_FILE_SCOPE;
  }

  getSafFallbackUri(): string | undefined {
    return this.lastSafFallbackUri;
  }

  consumeSafFallbackUri(): string | undefined {
    const uri = this.lastSafFallbackUri;
    this.lastSafFallbackUri = undefined;
    return uri;
  }

  getLastAuthorizedEmail(): string | undefined {
    return this.lastAuthorizedEmail;
  }

  async isAvailable(): Promise<boolean> {
    try {
      const res = await this.plugin.auth.isGoogleSignInAvailable();
      return Boolean(res.available);
    } catch {
      return false;
    }
  }

  async authorizeInteractive(
    mode: 'drive-appdata' | 'drive-file',
    accountHint?: string,
  ): Promise<string | undefined> {
    const scope = AndroidDriveAuthManager.scopeFor(mode);
    let res;
    try {
      res = await this.plugin.auth.googleSignIn({
        scopes: [scope],
        ...(accountHint !== undefined ? { accountHint } : {}),
        forceRefresh: false,
        interactive: true,
      });
    } catch (err) {
      throw classifyDriveAuthError(err);
    }
    if (!res.supported) {
      throw new MiniPodError(
        'unsupported',
        'Google Play Services Sign-In is not available on this device',
      );
    }
    this.authEpoch += 1;
    this.clearInFlightForScope(scope);
    if (res.safUri) {
      this.lastSafFallbackUri = res.safUri;
      return res.displayName ?? res.accountEmail;
    }
    if (!res.accessToken) {
      throw new MiniPodError('sync-auth', 'Google Drive authorization did not return an access token');
    }
    this.lastSafFallbackUri = undefined;
    if (res.accountEmail) {
      this.lastAuthorizedEmail = res.accountEmail;
    }
    this.tokenByScope.set(scope, {
      accessToken: res.accessToken,
      expiresAt: res.expiresAt ?? Date.now() + 50 * 60_000,
      ...(res.accountEmail !== undefined ? { accountEmail: res.accountEmail } : {}),
    });
    return res.accountEmail;
  }

  createTokenProvider(
    mode: 'drive-appdata' | 'drive-file',
    accountHint?: string,
  ): TokenProvider {
    const scope = AndroidDriveAuthManager.scopeFor(mode);
    return async (opts): Promise<string> => {
      const forceRefresh = Boolean(opts?.forceRefresh);
      const cached = this.tokenByScope.get(scope);
      if (
        !forceRefresh &&
        cached &&
        cached.expiresAt - EXPIRY_BUFFER_MS > Date.now()
      ) {
        return cached.accessToken;
      }

      const effectiveHint = accountHint ?? this.lastAuthorizedEmail;
      const inFlightKey = `${scope}\0${effectiveHint ?? ''}`;
      const existing = this.inFlightByKey.get(inFlightKey);
      if (existing) {
        if (!forceRefresh || existing.forceRefresh) {
          return existing.promise;
        }
        // A non-forced refresh is in flight while a 401 forced refresh arrived:
        // await it first; if it already produced a token newer than our cached failed token, reuse it.
        const failedTokenBeforeWait = cached?.accessToken;
        const candidate = await existing.promise;
        if (failedTokenBeforeWait !== undefined && candidate !== failedTokenBeforeWait) {
          return candidate;
        }
      }

      // Re-check coalescing after awaiting a non-forced refresh in case another forceRefresh joined.
      const existingAfterWait = this.inFlightByKey.get(inFlightKey);
      if (existingAfterWait && (!forceRefresh || existingAfterWait.forceRefresh)) {
        return existingAfterWait.promise;
      }

      const failedToken = forceRefresh ? this.tokenByScope.get(scope)?.accessToken : undefined;
      const epochAtStart = this.authEpoch;

      const refreshPromise = (async (): Promise<string> => {
        try {
          const res = await this.plugin.auth.googleSignIn({
            scopes: [scope],
            ...(effectiveHint !== undefined ? { accountHint: effectiveHint } : {}),
            forceRefresh,
            interactive: false,
            ...(failedToken !== undefined ? { previousToken: failedToken } : {}),
          });
          if (!res.supported) {
            throw new MiniPodError(
              'unsupported',
              'Google Play Services Sign-In is not available on this device',
            );
          }
          if (!res.accessToken) {
            throw new MiniPodError('sync-auth', 'Google Drive authorization required');
          }
          if (this.authEpoch === epochAtStart) {
            if (res.accountEmail) {
              this.lastAuthorizedEmail = res.accountEmail;
            }
            this.tokenByScope.set(scope, {
              accessToken: res.accessToken,
              expiresAt: res.expiresAt ?? Date.now() + 50 * 60_000,
              ...(res.accountEmail !== undefined ? { accountEmail: res.accountEmail } : {}),
            });
          }
          return res.accessToken;
        } catch (err) {
          throw classifyDriveAuthError(err);
        }
      })();

      this.inFlightByKey.set(inFlightKey, { promise: refreshPromise, forceRefresh });
      const cleanup = () => {
        if (this.inFlightByKey.get(inFlightKey)?.promise === refreshPromise) {
          this.inFlightByKey.delete(inFlightKey);
        }
      };
      refreshPromise.then(cleanup, cleanup);

      return refreshPromise;
    };
  }

  private clearInFlightForScope(scope: string): void {
    const prefix = `${scope}\0`;
    for (const key of this.inFlightByKey.keys()) {
      if (key.startsWith(prefix)) {
        this.inFlightByKey.delete(key);
      }
    }
  }

  clearCache(): void {
    this.authEpoch += 1;
    this.tokenByScope.clear();
    this.inFlightByKey.clear();
    this.lastSafFallbackUri = undefined;
    this.lastAuthorizedEmail = undefined;
  }
}
