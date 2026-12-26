import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DISMISSED_UPDATE_TAG_KEY,
  GITHUB_RELEASE_API_URL,
  type ApkDownloadProgressEvent,
  useUpdateStore,
} from '../features/updater/updater';
import { renderMiniPod } from './test-helpers';

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
  delete (globalThis as { Capacitor?: unknown }).Capacitor;
  vi.restoreAllMocks();
});

function mockGithubLatestRelease(tag = 'v0.1.2', body = '### Added\n- Cross-platform auto-updater') {
  const version = tag.replace(/^v/, '');
  globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (url === GITHUB_RELEASE_API_URL) {
      return new Response(
        JSON.stringify({
          tag_name: tag,
          name: `MiniPod ${tag}`,
          body,
          published_at: '2026-10-30T15:00:00Z',
          html_url: `https://github.com/codescv/minipod/releases/tag/${tag}`,
          assets: [
            {
              name: `minipod-${tag}.apk`,
              browser_download_url: `https://github.com/codescv/minipod/releases/download/${tag}/minipod-${tag}.apk`,
              size: 4 * 1024 * 1024,
            },
            {
              name: `minipod-${tag}-pc.tar.gz`,
              browser_download_url: `https://github.com/codescv/minipod/releases/download/${tag}/minipod-${tag}-pc.tar.gz`,
              size: 900 * 1024,
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    return new Response('Not Found', { status: 404 });
  }) as typeof fetch;
}

describe('In-App Auto-Updater UI (Banner, Android Native APK, PC Self-Update & 9-Row Settings)', () => {
  it('runs startup auto-check, shows UpdateBanner, and supports per-version dismiss', async () => {
    mockGithubLatestRelease('v0.1.2', '### Highlights\nFast cross-platform auto-updater');

    renderMiniPod({
      width: 1024,
      hostOptions: { appVersion: '0.1.0' },
      autoCheckUpdates: true,
    });

    const banner = await screen.findByTestId('update-banner');
    expect(banner).toHaveTextContent('Podcasts v0.1.2 available');

    // Dismiss v0.1.2 and verify localStorage persistence
    fireEvent.click(screen.getByTestId('update-banner-dismiss-btn'));
    expect(screen.queryByTestId('update-banner')).not.toBeInTheDocument();
    expect(localStorage.getItem(DISMISSED_UPDATE_TAG_KEY)).toBe('v0.1.2');

    // A newer release (v0.1.4) still surfaces the banner
    mockGithubLatestRelease('v0.1.4');
    await act(async () => {
      useUpdateStore.setState({ lastCheckedAt: undefined });
      await useUpdateStore.getState().checkForUpdate({
        info: {
          platform: 'desktop',
          os: 'Linux',
          appVersion: '0.1.0',
          deviceId: 'd_test',
          deviceName: 'Test',
          capabilities: {
            nativeAudio: false,
            downloads: true,
            localFolderFeeds: true,
            syncProviders: [],
            filePicker: false,
            folderPicker: false,
            backgroundSync: true,
            openExternal: true,
          },
        },
      } as never);
    });
    expect(await screen.findByTestId('update-banner')).toHaveTextContent('Podcasts v0.1.4 available');
  });

  it('streams Android APK download progress and handles unknown-sources permission + install retry', async () => {
    mockGithubLatestRelease('v0.1.2');

    let progressListener: ((ev: ApkDownloadProgressEvent) => void) | undefined;
    let resolveDownload!: (res: {
      filePath: string;
      installerLaunched: boolean;
      needsPermission?: boolean;
    }) => void;

    const downloadAndInstallApk = vi.fn(
      () =>
        new Promise<{
          filePath: string;
          installerLaunched: boolean;
          needsPermission?: boolean;
        }>((resolve) => {
          resolveDownload = resolve;
        }),
    );
    const installApkFile = vi.fn(async () => ({
      filePath: '/data/user/0/dev.minipod.app/cache/updates/minipod-0.1.2.apk',
      installerLaunched: true,
      needsPermission: false,
    }));

    (globalThis as { Capacitor?: unknown }).Capacitor = {
      isNativePlatform: () => true,
      Plugins: {
        MiniPod: {
          downloadAndInstallApk,
          installApkFile,
          addListener: vi.fn(async (event: string, cb: (ev: ApkDownloadProgressEvent) => void) => {
            if (event === 'apkDownloadProgress') {
              progressListener = cb;
            }
            return { remove: async () => undefined };
          }),
        },
      },
    };

    renderMiniPod({
      width: 390,
      hostOptions: { platform: 'android', appVersion: '0.1.0' },
      autoCheckUpdates: true,
    });

    const banner = await screen.findByTestId('update-banner');
    expect(banner).toHaveTextContent('4.0 MB');

    fireEvent.click(screen.getByTestId('update-banner-action-btn'));
    await waitFor(() => {
      expect(downloadAndInstallApk).toHaveBeenCalledWith({
        url: 'https://github.com/codescv/minipod/releases/download/v0.1.2/minipod-v0.1.2.apk',
        version: '0.1.2',
        expectedSize: 4 * 1024 * 1024,
        apkName: 'minipod-v0.1.2.apk',
      });
    });

    act(() => {
      progressListener?.({
        downloadedBytes: 2 * 1024 * 1024,
        totalBytes: 4 * 1024 * 1024,
        percent: 50,
      });
    });

    expect(await screen.findByTestId('update-banner-progress')).toHaveTextContent('50%');

    await act(async () => {
      resolveDownload({
        filePath: '/data/user/0/dev.minipod.app/cache/updates/minipod-0.1.2.apk',
        installerLaunched: false,
        needsPermission: true,
      });
    });

    const installBtn = await screen.findByTestId('update-banner-install-btn');
    expect(installBtn).toHaveTextContent('Grant & install');

    fireEvent.click(installBtn);
    await waitFor(() => {
      expect(installApkFile).toHaveBeenCalledWith({
        filePath: '/data/user/0/dev.minipod.app/cache/updates/minipod-0.1.2.apk',
      });
    });
  });

  it('Settings update button downloads and directly launches the Android installer in one tap', async () => {
    mockGithubLatestRelease('v0.1.2');
    const apkPath = '/data/user/0/dev.minipod.app/cache/updates/minipod-0.1.2.apk';
    const downloadAndInstallApk = vi.fn(async () => ({
      filePath: apkPath,
      installerLaunched: true,
      needsPermission: false,
    }));
    const installApkFile = vi.fn(async () => ({
      filePath: apkPath,
      installerLaunched: true,
      needsPermission: false,
    }));
    (globalThis as { Capacitor?: unknown }).Capacitor = {
      isNativePlatform: () => true,
      Plugins: {
        MiniPod: {
          downloadAndInstallApk,
          installApkFile,
          addListener: vi.fn(async () => ({ remove: async () => undefined })),
        },
      },
    };

    renderMiniPod({ width: 1024, hostOptions: { platform: 'android', appVersion: '0.1.0' } });
    await screen.findByText('Syntax & Signal');
    fireEvent.click(screen.getByTestId('nav-rail-settings'));
    await screen.findByTestId('settings-screen');

    fireEvent.click(screen.getByTestId('settings-update-btn'));
    await waitFor(() => {
      expect(screen.getByTestId('settings-update-btn')).toHaveTextContent('Update to v0.1.2');
    });

    // ONE tap: download + verify + installer launch, no second "Install" confirmation.
    fireEvent.click(screen.getByTestId('settings-update-btn'));
    await waitFor(() => {
      expect(downloadAndInstallApk).toHaveBeenCalledTimes(1);
    });
    expect(await screen.findByTestId('settings-update-status')).toHaveTextContent(
      'Installer opened for v0.1.2',
    );
    expect(installApkFile).not.toHaveBeenCalled();
    expect(useUpdateStore.getState().installerLaunched).toBe(true);

    // Re-trigger button stays available if the user cancelled the system installer dialog.
    const retrigger = screen.getByTestId('settings-update-btn');
    expect(retrigger).toHaveTextContent('Install APK');
    fireEvent.click(retrigger);
    await waitFor(() => {
      expect(installApkFile).toHaveBeenCalledWith({ filePath: apkPath });
    });
    expect(downloadAndInstallApk).toHaveBeenCalledTimes(1);
  });

  it('auto-resumes the install after unknown-sources permission via apkInstallResumed', async () => {
    mockGithubLatestRelease('v0.1.2');
    const apkPath = '/data/user/0/dev.minipod.app/cache/updates/minipod-0.1.2.apk';
    const listeners = new Map<string, (ev: unknown) => void>();
    const downloadAndInstallApk = vi.fn(async () => ({
      filePath: apkPath,
      installerLaunched: false,
      needsPermission: true,
    }));
    (globalThis as { Capacitor?: unknown }).Capacitor = {
      isNativePlatform: () => true,
      Plugins: {
        MiniPod: {
          downloadAndInstallApk,
          installApkFile: vi.fn(),
          addListener: vi.fn(async (event: string, cb: (ev: unknown) => void) => {
            listeners.set(event, cb);
            return { remove: async () => void listeners.delete(event) };
          }),
        },
      },
    };

    renderMiniPod({
      width: 390,
      hostOptions: { platform: 'android', appVersion: '0.1.0' },
      autoCheckUpdates: true,
    });
    await screen.findByTestId('update-banner');
    fireEvent.click(screen.getByTestId('update-banner-action-btn'));

    const installBtn = await screen.findByTestId('update-banner-install-btn');
    expect(installBtn).toHaveTextContent('Grant & install');
    await waitFor(() => {
      expect(listeners.has('apkInstallResumed')).toBe(true);
    });

    // MainActivity.onResume() -> MiniPodPlugin.resumePendingApkInstall() launched the installer.
    act(() => {
      listeners.get('apkInstallResumed')?.({ filePath: apkPath, installerLaunched: true });
    });
    await waitFor(() => {
      expect(screen.getByTestId('update-banner-install-btn')).toHaveTextContent('Install APK');
    });
    expect(screen.getByTestId('update-banner')).toHaveTextContent('Installer opened for v0.1.2');
    expect(useUpdateStore.getState().needsPermission).toBe(false);
    await waitFor(() => {
      expect(listeners.has('apkInstallResumed')).toBe(false);
    });
  });

  it('keeps apkInstallResumed watcher attached on BAL pendingResume without needsPermission', async () => {
    mockGithubLatestRelease('v0.1.2');
    const apkPath = '/data/user/0/dev.minipod.app/cache/updates/minipod-0.1.2.apk';
    const listeners = new Map<string, (ev: unknown) => void>();
    const downloadAndInstallApk = vi.fn(async () => ({
      filePath: apkPath,
      installerLaunched: false,
      needsPermission: false,
      pendingResume: true,
    }));
    (globalThis as { Capacitor?: unknown }).Capacitor = {
      isNativePlatform: () => true,
      Plugins: {
        MiniPod: {
          downloadAndInstallApk,
          installApkFile: vi.fn(),
          addListener: vi.fn(async (event: string, cb: (ev: unknown) => void) => {
            listeners.set(event, cb);
            return { remove: async () => void listeners.delete(event) };
          }),
        },
      },
    };

    renderMiniPod({
      width: 390,
      hostOptions: { platform: 'android', appVersion: '0.1.0' },
      autoCheckUpdates: true,
    });
    await screen.findByTestId('update-banner');
    fireEvent.click(screen.getByTestId('update-banner-action-btn'));

    await waitFor(() => {
      expect(useUpdateStore.getState().status).toBe('ready-to-install');
    });
    expect(useUpdateStore.getState().needsPermission).toBe(false);
    expect(useUpdateStore.getState().installerLaunched).toBe(false);
    expect(listeners.has('apkInstallResumed')).toBe(true);

    act(() => {
      listeners.get('apkInstallResumed')?.({ filePath: apkPath, installerLaunched: true });
    });
    await waitFor(() => {
      expect(useUpdateStore.getState().installerLaunched).toBe(true);
    });
    await waitFor(() => {
      expect(listeners.has('apkInstallResumed')).toBe(false);
    });
  });

  it('applies PC self-update via host.updater.apply() and preserves the strict 9-row Settings invariant', async () => {
    mockGithubLatestRelease('v0.1.2');

    const applyMock = vi.fn(async () => ({
      ok: true,
      method: 'git-pull' as const,
      previousVersion: '0.1.0',
      targetVersion: '0.1.2',
      restartRequired: true,
      message: 'Updated to v0.1.2 via git pull. Restart MiniPod to load the new build.',
    }));

    const { host } = renderMiniPod({
      width: 1024,
      hostOptions: {
        platform: 'desktop',
        appVersion: '0.1.0',
        updater: {
          check: vi.fn(async () => ({
            currentVersion: '0.1.0',
            updateAvailable: true,
            checkedAt: Date.now(),
          })),
          apply: applyMock,
        },
      },
    });

    await screen.findByText('Syntax & Signal');
    fireEvent.click(screen.getByTestId('nav-rail-settings'));

    const settingsScreen = await screen.findByTestId('settings-screen');
    expect(settingsScreen.querySelectorAll('[data-settings-row]')).toHaveLength(9);
    expect(screen.getByTestId('settings-version-badge')).toHaveTextContent('v0.1.0');

    // Click inline "Check for updates" button inside Row 9 without opening About dialog
    const updateBtn = screen.getByTestId('settings-update-btn');
    expect(updateBtn).toHaveTextContent('Check for updates');
    fireEvent.click(updateBtn);
    expect(screen.queryByTestId('settings-about-dialog')).not.toBeInTheDocument();

    expect(await screen.findByTestId('settings-update-status')).toHaveTextContent(
      'Update available: v0.1.2',
    );
    expect(screen.getByTestId('settings-update-btn')).toHaveTextContent('Update to v0.1.2');
    // Still strictly 9 rows!
    expect(settingsScreen.querySelectorAll('[data-settings-row]')).toHaveLength(9);

    // Trigger 1-click PC self-update
    fireEvent.click(screen.getByTestId('settings-update-btn'));
    await waitFor(() => {
      expect(applyMock).toHaveBeenCalledTimes(1);
    });
    expect(await screen.findByTestId('settings-update-status')).toHaveTextContent(
      'Updated to v0.1.2 via git pull.',
    );

    // Clicking Row 9 itself opens the About dialog and points Source code to codescv/minipod
    fireEvent.click(screen.getByTestId('settings-row-about'));
    expect(await screen.findByTestId('settings-about-dialog')).toBeInTheDocument();
    fireEvent.click(screen.getByText('Source code'));
    await waitFor(() => {
      expect(host.openedExternalUrls).toContain('https://github.com/codescv/minipod');
    });
  });

  it('disables update checks and hides UpdateBanner and Settings update controls on iOS Capacitor runtime', async () => {
    const fetchSpy = vi.fn(async () => new Response('Should not be called', { status: 500 }));
    globalThis.fetch = fetchSpy as unknown as typeof fetch;

    (globalThis as { Capacitor?: unknown }).Capacitor = {
      isNativePlatform: () => true,
      getPlatform: () => 'ios',
    };

    const { host } = renderMiniPod({
      width: 390,
      hostOptions: { platform: 'android', appVersion: '0.1.39' },
      autoCheckUpdates: true,
    });

    await screen.findByText('Syntax & Signal');

    // Wait past the 50ms startup timer and confirm no GitHub Releases check was triggered
    await new Promise((r) => setTimeout(r, 80));
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(useUpdateStore.getState().status).toBe('idle');

    // Direct checkForUpdate call also short-circuits cleanly on iOS
    const directResult = await useUpdateStore.getState().checkForUpdate(host, { silent: false });
    expect(directResult).toBeUndefined();
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(useUpdateStore.getState().status).toBe('idle');

    // Even if update state is populated, UpdateBanner returns null on iOS
    act(() => {
      useUpdateStore.setState({
        status: 'available',
        release: {
          tagName: 'v0.1.40',
          version: '0.1.40',
          title: 'MiniPod v0.1.40',
          notes: 'New release',
          publishedAt: '2026-11-28T00:00:00Z',
          htmlUrl: 'https://github.com/codescv/minipod/releases/tag/v0.1.40',
        },
      });
    });
    expect(screen.queryByTestId('update-banner')).not.toBeInTheDocument();

    // Open Settings on mobile and verify 9-row invariant + About/Version/Feedback intact, updater hidden
    fireEvent.click(screen.getByTestId('subs-settings-btn'));
    const settingsScreen = await screen.findByTestId('settings-screen');
    expect(settingsScreen.querySelectorAll('[data-settings-row]')).toHaveLength(9);
    expect(screen.getByTestId('settings-row-about')).toBeInTheDocument();
    expect(screen.getByTestId('settings-version-badge')).toHaveTextContent('v0.1.39');
    expect(screen.getByTestId('settings-feedback-btn')).toBeInTheDocument();
    expect(screen.queryByTestId('settings-update-btn')).not.toBeInTheDocument();
    expect(screen.queryByTestId('settings-update-status')).not.toBeInTheDocument();

    // Progress bar is also hidden on iOS even if status is downloading
    act(() => {
      useUpdateStore.setState({ status: 'downloading', progressPercent: 42 });
    });
    expect(screen.queryByTestId('settings-update-progress')).not.toBeInTheDocument();
    expect(screen.queryByTestId('settings-update-status')).not.toBeInTheDocument();
    expect(screen.queryByTestId('settings-update-btn')).not.toBeInTheDocument();
  });
});
