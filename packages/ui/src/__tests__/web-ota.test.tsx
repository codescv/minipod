import { createHash, createPublicKey, generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GITHUB_RELEASE_API_URL, useUpdateStore } from '../features/updater/updater';
import {
  getOtaStatus,
  initWebOta,
  notifyOtaAppReady,
  OTA_BOOT_SYNC_DELAY_MS,
  OTA_ERROR_RETRY_BACKOFF_MS,
  OTA_FOREGROUND_SYNC_COOLDOWN_MS,
  resetOtaClientState,
  resetOtaToBundled,
  syncOtaInBackground,
  type OtaSyncResult,
} from '../lib/web-ota';
import { renderMiniPod } from './test-helpers';
// @ts-expect-error -- untyped ESM release script
import { buildZipBuffer, packageOtaBundle, verifyOtaManifest } from '../../../../scripts/release-ota.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '../../../..');
const originalFetch = globalThis.fetch;

beforeEach(() => {
  resetOtaClientState();
  delete (globalThis as { Capacitor?: unknown }).Capacitor;
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  delete (globalThis as { Capacitor?: unknown }).Capacitor;
  resetOtaClientState();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('MiniPodOta silent next-launch Web OTA bridge', () => {
  it('is a silent no-op on non-native Web/Desktop runtimes', async () => {
    expect(await notifyOtaAppReady()).toBeNull();
    expect(await syncOtaInBackground({ force: true })).toBeNull();
    expect(await getOtaStatus()).toBeNull();
    expect(await resetOtaToBundled()).toBe(false);
    const cleanup = initWebOta();
    cleanup();
  });

  it('notifies native readiness once and throttles foreground syncs', async () => {
    const notifyAppReady = vi.fn().mockResolvedValue({
      confirmed: true,
      bundledVersion: '0.1.56',
      activeVersion: '0.1.57',
      isOtaActive: true,
      pendingVersion: null,
      nativeBridgeVersion: 1,
    });
    const sync = vi.fn().mockResolvedValue({
      status: 'staged',
      bundledVersion: '0.1.56',
      activeVersion: '0.1.56',
      pendingVersion: '0.1.57',
      nativeBridgeVersion: 1,
    });
    (globalThis as { Capacitor?: unknown }).Capacitor = {
      getPlatform: () => 'ios',
      isNativePlatform: () => true,
      Plugins: {
        MiniPodOta: { notifyAppReady, sync },
      },
    };

    const r1 = await notifyOtaAppReady();
    const r2 = await notifyOtaAppReady();
    expect(r1?.confirmed).toBe(true);
    expect(r2).toBeNull();
    expect(notifyAppReady).toHaveBeenCalledTimes(1);

    const s1 = await syncOtaInBackground({ force: true, now: 1_000_000 });
    expect(s1?.status).toBe('staged');
    const s2 = await syncOtaInBackground({ now: 1_000_000 + 60_000 });
    expect(s2).toBeNull();
    const s3 = await syncOtaInBackground({ now: 1_000_000 + OTA_FOREGROUND_SYNC_COOLDOWN_MS + 1 });
    expect(s3?.status).toBe('staged');
    expect(sync).toHaveBeenCalledTimes(2);
  });

  it('swallows native rejections and applies short retry backoff on transient sync errors', async () => {
    const notifyAppReady = vi
      .fn()
      .mockRejectedValueOnce(new Error('transient'))
      .mockResolvedValueOnce({
        confirmed: true,
        bundledVersion: '0.1.56',
        activeVersion: '0.1.56',
        isOtaActive: false,
      });
    const sync = vi
      .fn()
      .mockResolvedValueOnce({
        status: 'error',
        bundledVersion: '0.1.56',
        activeVersion: '0.1.56',
        nativeBridgeVersion: 1,
        error: 'offline',
      })
      .mockResolvedValueOnce({
        status: 'staged',
        bundledVersion: '0.1.56',
        activeVersion: '0.1.56',
        pendingVersion: '0.1.57',
        nativeBridgeVersion: 1,
      });
    const getStatus = vi.fn().mockRejectedValue(new Error('unimplemented'));
    const resetToBundled = vi.fn().mockRejectedValue(new Error('unimplemented'));

    (globalThis as { Capacitor?: unknown }).Capacitor = {
      getPlatform: () => 'android',
      isNativePlatform: () => true,
      Plugins: {
        MiniPodOta: { notifyAppReady, sync, getStatus, resetToBundled },
      },
    };

    expect(await notifyOtaAppReady()).toBeNull();
    expect((await notifyOtaAppReady())?.confirmed).toBe(true);

    expect((await syncOtaInBackground({ force: true, now: 2_000_000 }))?.status).toBe('error');
    expect(await syncOtaInBackground({ now: 2_000_000 + 5_000 })).toBeNull();
    expect((await syncOtaInBackground({ now: 2_000_000 + OTA_ERROR_RETRY_BACKOFF_MS + 1 }))?.status).toBe(
      'staged',
    );
    expect(await getOtaStatus()).toBeNull();
    expect(await resetOtaToBundled()).toBe(false);
  });

  it('initWebOta confirms boot immediately and fires silent background sync after delay', async () => {
    vi.useFakeTimers();
    const notifyAppReady = vi.fn().mockResolvedValue({
      confirmed: true,
      bundledVersion: '0.1.56',
      activeVersion: '0.1.56',
      isOtaActive: false,
    });
    const sync = vi.fn().mockResolvedValue({
      status: 'up_to_date',
      bundledVersion: '0.1.56',
      activeVersion: '0.1.56',
      nativeBridgeVersion: 1,
    });
    const removeListener = vi.fn();
    (globalThis as { Capacitor?: unknown }).Capacitor = {
      getPlatform: () => 'ios',
      isNativePlatform: () => true,
      Plugins: {
        MiniPodOta: { notifyAppReady, sync },
        App: {
          addListener: vi.fn().mockResolvedValue({ remove: removeListener }),
        },
      },
    };

    const cleanup = initWebOta();
    expect(notifyAppReady).toHaveBeenCalledTimes(1);
    expect(sync).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(OTA_BOOT_SYNC_DELAY_MS + 10);
    expect(sync).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(OTA_FOREGROUND_SYNC_COOLDOWN_MS + 1_000);
    window.dispatchEvent(new Event('online'));
    expect(sync).toHaveBeenCalledTimes(2);

    cleanup();
    expect(removeListener).toHaveBeenCalledTimes(1);
  });

  it('shows live OTA updating status and progress in About row and dialog on iOS while keeping 9 rows', async () => {
    const listeners = new Set<(status: unknown) => void>();
    const removeOtaListener = vi.fn();
    let resolveSync!: (res: OtaSyncResult) => void;
    (globalThis as { Capacitor?: unknown }).Capacitor = {
      getPlatform: () => 'ios',
      isNativePlatform: () => true,
      Plugins: {
        MiniPodOta: {
          notifyAppReady: vi.fn().mockResolvedValue({ confirmed: true }),
          sync: vi.fn(
            () =>
              new Promise<OtaSyncResult>((resolve) => {
                resolveSync = resolve;
              }),
          ),
          getStatus: vi.fn().mockResolvedValue({
            bundledVersion: '0.1.56',
            activeVersion: '0.1.62',
            isOtaActive: true,
            pendingVersion: null,
            nativeBridgeVersion: 2,
          }),
          addListener: vi.fn(async (_event: string, cb: (status: unknown) => void) => {
            listeners.add(cb);
            return {
              remove: () => {
                listeners.delete(cb);
                removeOtaListener();
              },
            };
          }),
        },
      },
    };

    const view = renderMiniPod({
      width: 390,
      hostOptions: {
        platform: 'android',
        appVersion: '0.1.56',
        initialSettings: { uiLanguage: 'zh-CN' },
      },
    });

    await screen.findByText('Syntax & Signal');
    fireEvent.click(screen.getByTestId('subs-settings-btn'));
    const settingsScreen = await screen.findByTestId('settings-screen');
    await waitFor(() => {
      expect(listeners.size).toBe(1);
    });

    const syncPromise = syncOtaInBackground({ force: true, now: 5_000 });
    await waitFor(() => {
      expect(screen.getByTestId('ota-updating-note')).toHaveTextContent('正在更新…');
    });

    act(() => {
      for (const cb of listeners) {
        cb({
          bundledVersion: '0.1.56',
          activeVersion: '0.1.62',
          isOtaActive: true,
          pendingVersion: null,
          nativeBridgeVersion: 2,
          isSyncing: true,
          syncPhase: 'downloading',
          syncTargetVersion: '0.1.63',
          syncDownloadedBytes: 750,
          syncTotalBytes: 1000,
        });
      }
    });
    expect(screen.getByTestId('ota-updating-note')).toHaveTextContent('正在更新 v0.1.63… 75%');
    expect(settingsScreen.querySelectorAll('[data-settings-row]')).toHaveLength(9);

    fireEvent.click(screen.getByTestId('settings-row-about'));
    expect(await screen.findByTestId('about-dialog-ota-note')).toHaveTextContent('正在更新 v0.1.63… 75%');

    await act(async () => {
      resolveSync({
        status: 'staged',
        bundledVersion: '0.1.56',
        activeVersion: '0.1.62',
        pendingVersion: '0.1.63',
        nativeBridgeVersion: 2,
      });
      await syncPromise;
    });
    expect(screen.queryByTestId('ota-updating-note')).not.toBeInTheDocument();
    expect(screen.getByTestId('ota-pending-note')).toHaveTextContent('v0.1.63 已就绪，下次启动生效');
    expect(screen.getByTestId('about-dialog-ota-note')).toHaveTextContent('v0.1.63 已就绪，下次启动生效');

    view.unmount();
    await waitFor(() => {
      expect(removeOtaListener).toHaveBeenCalledTimes(1);
    });
  });
});

describe('SettingsPage silent OTA note & Android APK bundledVersion comparison', () => {
  it('shows quiet ota-pending-note on iOS without any Check for Updates button and keeps strict 9 rows', async () => {
    const getStatus = vi.fn().mockResolvedValue({
      bundledVersion: '0.1.56',
      activeVersion: '0.1.56',
      isOtaActive: false,
      pendingVersion: '0.1.57',
      nativeBridgeVersion: 1,
    });
    (globalThis as { Capacitor?: unknown }).Capacitor = {
      getPlatform: () => 'ios',
      isNativePlatform: () => true,
      Plugins: {
        MiniPodOta: {
          notifyAppReady: vi.fn().mockResolvedValue({ confirmed: true }),
          sync: vi.fn().mockResolvedValue({ status: 'already_staged', nativeBridgeVersion: 1 }),
          getStatus,
        },
      },
    };

    renderMiniPod({
      width: 390,
      hostOptions: {
        platform: 'android',
        appVersion: '0.1.56',
        initialSettings: { uiLanguage: 'zh-CN' },
      },
    });

    await screen.findByText('Syntax & Signal');
    fireEvent.click(screen.getByTestId('subs-settings-btn'));
    const settingsScreen = await screen.findByTestId('settings-screen');

    await waitFor(() => {
      expect(screen.getByTestId('ota-pending-note')).toHaveTextContent('v0.1.57 已就绪，下次启动生效');
    });
    expect(settingsScreen.querySelectorAll('[data-settings-row]')).toHaveLength(9);
    expect(screen.queryByTestId('settings-update-btn')).not.toBeInTheDocument();
  });

  it('compares Android GitHub APK releases against bundledVersion (NOT OTA activeVersion)', async () => {
    const getStatus = vi.fn().mockResolvedValue({
      bundledVersion: '0.1.56',
      activeVersion: '0.1.57',
      isOtaActive: true,
      pendingVersion: null,
      nativeBridgeVersion: 1,
    });
    (globalThis as { Capacitor?: unknown }).Capacitor = {
      getPlatform: () => 'android',
      isNativePlatform: () => true,
      Plugins: {
        MiniPodOta: {
          notifyAppReady: vi.fn().mockResolvedValue({ confirmed: true }),
          sync: vi.fn().mockResolvedValue({ status: 'up_to_date', nativeBridgeVersion: 1 }),
          getStatus,
        },
      },
    };

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url === GITHUB_RELEASE_API_URL) {
        return new Response(
          JSON.stringify({
            tag_name: 'v0.1.57',
            name: 'MiniPod v0.1.57',
            body: 'Native bridge update',
            published_at: '2026-12-25T00:00:00Z',
            html_url: 'https://github.com/codescv/minipod/releases/tag/v0.1.57',
            assets: [
              {
                name: 'minipod-v0.1.57.apk',
                browser_download_url:
                  'https://github.com/codescv/minipod/releases/download/v0.1.57/minipod-v0.1.57.apk',
                size: 5 * 1024 * 1024,
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response('Not Found', { status: 404 });
    }) as typeof fetch;

    const { host } = renderMiniPod({
      width: 390,
      hostOptions: {
        platform: 'android',
        appVersion: '0.1.57', // OTA activeVersion displayed to user
      },
    });

    await screen.findByText('Syntax & Signal');
    fireEvent.click(screen.getByTestId('subs-settings-btn'));
    await screen.findByTestId('settings-screen');

    // Badge displays active OTA version v0.1.57, and no pending note is shown.
    await waitFor(() => {
      expect(screen.getByTestId('settings-version-badge')).toHaveTextContent('v0.1.57');
    });
    expect(screen.queryByTestId('ota-pending-note')).not.toBeInTheDocument();

    // Checking GitHub APK release compares against bundledVersion (0.1.56), so v0.1.57 APK IS available!
    await useUpdateStore.getState().checkForUpdate(host, { silent: true });
    expect(useUpdateStore.getState().status).toBe('available');
    expect(useUpdateStore.getState().currentVersion).toBe('0.1.56');
    expect(useUpdateStore.getState().release?.version).toBe('0.1.57');
  });
});

describe('OTA config parity and scripts/release-ota.mjs packaging', () => {
  it('keeps packages/host-android/ota-config.json aligned with MiniPodOtaConfig.java and valid P-256 key', () => {
    const cfg = JSON.parse(
      readFileSync(resolve(repoRoot, 'packages/host-android/ota-config.json'), 'utf8'),
    ) as {
      schema: number;
      appId: string;
      nativeBridgeVersion: number;
      manifestUrl: string;
      allowedBundleHosts: string[];
      publicKeySpkiBase64: string;
    };

    expect(cfg.schema).toBe(1);
    expect(cfg.appId).toBe('dev.minipod.app');
    expect(cfg.nativeBridgeVersion).toBeGreaterThanOrEqual(1);
    expect(cfg.manifestUrl).toBe(
      'https://github.com/codescv/minipod/releases/download/ota-latest/ota-manifest.json',
    );

    const pub = createPublicKey({
      key: Buffer.from(cfg.publicKeySpkiBase64, 'base64'),
      format: 'der',
      type: 'spki',
    });
    expect(pub.asymmetricKeyType).toBe('ec');
    expect(pub.asymmetricKeyDetails?.namedCurve).toBe('prime256v1');

    const javaSrc = readFileSync(
      resolve(repoRoot, 'packages/host-android/android/app/src/main/java/dev/minipod/app/MiniPodOtaConfig.java'),
      'utf8',
    );
    expect(javaSrc).toContain(`APP_ID = "${cfg.appId}"`);
    expect(javaSrc).toContain(`NATIVE_BRIDGE_VERSION = ${cfg.nativeBridgeVersion};`);
    expect(javaSrc).toContain(`"${cfg.manifestUrl}"`);
    expect(javaSrc).toContain(`"${cfg.publicKeySpkiBase64}"`);
    for (const host of cfg.allowedBundleHosts) {
      expect(javaSrc).toContain(`"${host}"`);
    }
  });

  it('packages dist into deterministic minipod-web-<ver>.zip, strips native-bridge.js, refuses symlinks, and signs/verifies P-256 manifest', () => {
    const work = mkdtempSync(resolve(tmpdir(), 'minipod-ota-pack-'));
    try {
      const distDir = resolve(work, 'dist');
      const outDir = resolve(work, 'out');
      mkdirSync(resolve(distDir, 'assets'), { recursive: true });
      writeFileSync(resolve(distDir, 'index.html'), '<!doctype html><title>MiniPod 0.1.57</title>');
      writeFileSync(resolve(distDir, 'native-bridge.js'), '/* must be stripped */');
      writeFileSync(resolve(distDir, 'assets/index-abc.js'), 'console.log("minipod");');

      const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
      const pubB64 = publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
      const privPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();

      const res = packageOtaBundle({
        distDir,
        outDir,
        otaConfig: {
          appId: 'dev.minipod.app',
          allowedBundleHosts: ['github.com', 'objects.githubusercontent.com', 'release-assets.githubusercontent.com'],
          publicKeySpkiBase64: pubB64,
        },
        webVersion: '0.1.57',
        minNativeBridgeVersion: 1,
        bundleUrl: 'https://github.com/codescv/minipod/releases/download/ota-latest/minipod-web-0.1.57.zip',
        privateKeyPem: privPem,
        publishedAt: '2026-12-25T00:00:00Z',
      });

      expect(res.zipName).toBe('minipod-web-0.1.57.zip');
      expect(res.entryCount).toBe(2);
      const zipBytes = readFileSync(res.zipPath);
      expect(zipBytes.subarray(0, 4)).toEqual(Buffer.from([0x50, 0x4b, 0x03, 0x04]));
      expect(createHash('sha256').update(zipBytes).digest('hex')).toBe(res.manifest.sha256);
      expect(zipBytes.toString('latin1')).not.toContain('native-bridge.js');

      expect(verifyOtaManifest(res.manifest, pubB64)).toBe(true);
      expect(verifyOtaManifest({ ...res.manifest, webVersion: '0.1.99' }, pubB64)).toBe(false);

      // Deterministic ZIP output regardless of input entry order.
      const z1 = buildZipBuffer([
        { path: 'b.txt', data: Buffer.from('bbb') },
        { path: 'a.txt', data: Buffer.from('aaa') },
      ]);
      const z2 = buildZipBuffer([
        { path: 'a.txt', data: Buffer.from('aaa') },
        { path: 'b.txt', data: Buffer.from('bbb') },
      ]);
      expect(z1.equals(z2)).toBe(true);

      // Symlink inside distDir must be rejected.
      symlinkSync('/etc/hosts', resolve(distDir, 'evil-link'));
      expect(() =>
        packageOtaBundle({
          distDir,
          outDir,
          otaConfig: { appId: 'dev.minipod.app', publicKeySpkiBase64: pubB64 },
          webVersion: '0.1.57',
          minNativeBridgeVersion: 1,
          bundleUrl: 'https://github.com/codescv/minipod/releases/download/ota-latest/minipod-web-0.1.57.zip',
          privateKeyPem: privPem,
        }),
      ).toThrow(/symbolic link/i);
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  });
});
