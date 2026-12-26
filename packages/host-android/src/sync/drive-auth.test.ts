import { describe, expect, it, vi } from 'vitest';
import { MiniPodError } from '@minipod/core';
import type { GoogleSignInOptions, GoogleSignInResult, MiniPodPlugin } from '../plugin-types';
import { AndroidDriveAuthManager } from './drive-auth';

function makeAuthPlugin(
  googleSignIn: (opts: GoogleSignInOptions) => Promise<GoogleSignInResult>,
): Pick<MiniPodPlugin, 'auth'> {
  return {
    auth: {
      isGoogleSignInAvailable: vi.fn(async () => ({ available: true })),
      googleSignIn: vi.fn(googleSignIn),
      clearGoogleAccount: vi.fn(async () => undefined),
    },
  };
}

describe('AndroidDriveAuthManager', () => {
  it('passes interactive: true on authorizeInteractive and interactive: false on createTokenProvider', async () => {
    const calls: GoogleSignInOptions[] = [];
    const plugin = makeAuthPlugin(async (opts) => {
      calls.push(opts);
      return {
        supported: true,
        accessToken: calls.length === 1 ? 'tok-old-1' : 'tok-new-2',
        expiresAt: Date.now() + 3_600_000,
        accountEmail: 'alice@example.com',
      };
    });

    const mgr = new AndroidDriveAuthManager(plugin);
    await expect(mgr.authorizeInteractive('drive-appdata')).resolves.toBe('alice@example.com');
    expect(calls[0]).toEqual({
      scopes: ['https://www.googleapis.com/auth/drive.appdata'],
      forceRefresh: false,
      interactive: true,
    });

    const provider = mgr.createTokenProvider('drive-appdata');
    // Cached token is served without hitting native
    await expect(provider()).resolves.toBe('tok-old-1');
    expect(calls).toHaveLength(1);

    // Forced refresh passes interactive: false and previousToken
    await expect(provider({ forceRefresh: true })).resolves.toBe('tok-new-2');
    expect(calls[1]).toEqual({
      scopes: ['https://www.googleapis.com/auth/drive.appdata'],
      accountHint: 'alice@example.com',
      forceRefresh: true,
      interactive: false,
      previousToken: 'tok-old-1',
    });
  });

  it('classifies err.code FIRST (network/busy -> network, cancelled -> cancelled) before message regex', async () => {
    const cases: Array<{ err: unknown; expectedCode: string }> = [
      // Localized non-English message with structured native code 'network'
      { err: Object.assign(new Error('网络连接失败'), { code: 'network' }), expectedCode: 'network' },
      // Plain Capacitor-like error object with code 'busy'
      { err: { code: 'busy', message: 'Consent already in progress' }, expectedCode: 'network' },
      // Structured cancellation preserves SyncEngine cancellation handling
      { err: Object.assign(new Error('Google Sign-In cancelled'), { code: 'cancelled' }), expectedCode: 'cancelled' },
      // Older APK sending code 'sync-auth' with SERVICE_NOT_AVAILABLE / INTERNAL_ERROR still maps to retryable network
      { err: Object.assign(new Error('SERVICE_NOT_AVAILABLE'), { code: 'sync-auth' }), expectedCode: 'network' },
      { err: Object.assign(new Error('Google Play Services INTERNAL_ERROR'), { code: 'sync-auth' }), expectedCode: 'network' },
      // Genuine auth failure maps to sync-auth
      { err: Object.assign(new Error('User consent required'), { code: 'sync-auth' }), expectedCode: 'sync-auth' },
    ];

    for (const c of cases) {
      const plugin = makeAuthPlugin(async () => {
        throw c.err;
      });
      const mgr = new AndroidDriveAuthManager(plugin);
      const provider = mgr.createTokenProvider('drive-appdata', 'alice@example.com');
      await expect(provider()).rejects.toMatchObject({
        name: 'MiniPodError',
        code: c.expectedCode,
      });
    }
  });

  it('coalesces concurrent in-flight token refreshes per scope (normal and 401 forceRefresh)', async () => {
    let resolveFirst!: (res: GoogleSignInResult) => void;
    let resolveForced!: (res: GoogleSignInResult) => void;
    const calls: GoogleSignInOptions[] = [];

    const plugin = makeAuthPlugin(async (opts) => {
      calls.push(opts);
      if (calls.length === 1) {
        return new Promise<GoogleSignInResult>((resolve) => {
          resolveFirst = resolve;
        });
      }
      return new Promise<GoogleSignInResult>((resolve) => {
        resolveForced = resolve;
      });
    });

    const mgr = new AndroidDriveAuthManager(plugin);
    const provider = mgr.createTokenProvider('drive-appdata', 'alice@example.com');

    // 3 concurrent cold silent fetches -> single native call
    const p1 = provider();
    const p2 = provider();
    const p3 = provider();
    expect(calls).toHaveLength(1);
    expect(calls[0]?.interactive).toBe(false);

    resolveFirst({
      supported: true,
      accessToken: 'tok-old-1',
      expiresAt: Date.now() + 3_600_000,
      accountEmail: 'alice@example.com',
    });
    expect(await Promise.all([p1, p2, p3])).toEqual(['tok-old-1', 'tok-old-1', 'tok-old-1']);

    // 3 concurrent 401 forceRefresh calls -> single native forceRefresh call with previousToken
    const f1 = provider({ forceRefresh: true });
    const f2 = provider({ forceRefresh: true });
    const f3 = provider({ forceRefresh: true });
    expect(calls).toHaveLength(2);
    expect(calls[1]).toMatchObject({
      forceRefresh: true,
      interactive: false,
      previousToken: 'tok-old-1',
    });

    resolveForced({
      supported: true,
      accessToken: 'tok-new-2',
      expiresAt: Date.now() + 3_600_000,
      accountEmail: 'alice@example.com',
    });
    expect(await Promise.all([f1, f2, f3])).toEqual(['tok-new-2', 'tok-new-2', 'tok-new-2']);
  });

  it('does not coalesce distinct Drive scopes and ignores stale in-flight cache writes after clearCache()', async () => {
    let resolveAppData!: (res: GoogleSignInResult) => void;
    let resolveFile!: (res: GoogleSignInResult) => void;
    const plugin = makeAuthPlugin(async (opts) => {
      if (opts.scopes[0]?.endsWith('drive.appdata')) {
        return new Promise<GoogleSignInResult>((resolve) => {
          resolveAppData = resolve;
        });
      }
      return new Promise<GoogleSignInResult>((resolve) => {
        resolveFile = resolve;
      });
    });

    const mgr = new AndroidDriveAuthManager(plugin);
    const appDataProvider = mgr.createTokenProvider('drive-appdata', 'alice@example.com');
    const fileProvider = mgr.createTokenProvider('drive-file', 'alice@example.com');

    const pAppData = appDataProvider();
    const pFile = fileProvider();
    expect(plugin.auth.googleSignIn).toHaveBeenCalledTimes(2);

    // Clear cache while pAppData is still in flight (e.g. Disconnect)
    mgr.clearCache();

    resolveAppData({
      supported: true,
      accessToken: 'tok-stale-appdata',
      expiresAt: Date.now() + 3_600_000,
      accountEmail: 'alice@example.com',
    });
    resolveFile({
      supported: true,
      accessToken: 'tok-stale-file',
      expiresAt: Date.now() + 3_600_000,
      accountEmail: 'alice@example.com',
    });

    await Promise.all([pAppData, pFile]);
    // Because clearCache() bumped authEpoch, neither stale result repopulates lastAuthorizedEmail
    expect(mgr.getLastAuthorizedEmail()).toBeUndefined();
  });

  it('reuses a non-forced refresh result when it already rotates past the failed token, otherwise forces refresh', async () => {
    const calls: GoogleSignInOptions[] = [];
    let resolveNonForced!: (res: GoogleSignInResult) => void;

    const plugin = makeAuthPlugin(async (opts) => {
      calls.push(opts);
      if (calls.length === 1) {
        // Initial authorizeInteractive (already expired token)
        return {
          supported: true,
          accessToken: 'tok-old-1',
          expiresAt: Date.now() - 1_000,
          accountEmail: 'alice@example.com',
        };
      }
      if (calls.length === 2) {
        return new Promise<GoogleSignInResult>((resolve) => {
          resolveNonForced = resolve;
        });
      }
      return {
        supported: true,
        accessToken: 'tok-fresh-3',
        expiresAt: Date.now() + 3_600_000,
        accountEmail: 'alice@example.com',
      };
    });

    const mgr = new AndroidDriveAuthManager(plugin);
    await mgr.authorizeInteractive('drive-appdata', 'alice@example.com');
    const provider = mgr.createTokenProvider('drive-appdata', 'alice@example.com');

    // Non-forced refresh starts (token expired)
    const nonForced = provider();
    // Concurrently a 401 forceRefresh arrives
    const forced = provider({ forceRefresh: true });
    expect(calls).toHaveLength(2);

    // Non-forced returns a brand-new token != 'tok-old-1' -> forced reuses it without a 3rd native call!
    resolveNonForced({
      supported: true,
      accessToken: 'tok-new-2',
      expiresAt: Date.now() + 3_600_000,
      accountEmail: 'alice@example.com',
    });
    expect(await Promise.all([nonForced, forced])).toEqual(['tok-new-2', 'tok-new-2']);
    expect(calls).toHaveLength(2);
  });

  it('authorizeInteractive preserves cancelled MiniPodError code when user cancels chooser', async () => {
    const plugin = makeAuthPlugin(async () => {
      throw Object.assign(new Error('Google Sign-In cancelled'), { code: 'cancelled' });
    });
    const mgr = new AndroidDriveAuthManager(plugin);
    await expect(mgr.authorizeInteractive('drive-file')).rejects.toSatisfy(
      (err: unknown) => err instanceof MiniPodError && err.code === 'cancelled',
    );
  });
});
