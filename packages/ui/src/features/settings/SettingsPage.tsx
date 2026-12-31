/**
 * Minimalist Settings screen (`DESIGN.md` §4.7):
 * Strictly 9 rows — Cloud sync (4), Subscriptions (3), General (1), About (1).
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import type { AppSettings, SyncProviderConfig, SyncStatus } from '@minipod/core';
import {
  AGENT_FEEDBACK_EMAIL_PLACEHOLDER,
  AGENT_FEEDBACK_MAX_IMAGE_BYTES,
  type AgentFeedbackImage,
  buildAgentFeedbackEmail,
  isValidFeedbackEmail,
  loadAgentFeedbackEmail,
  readAgentFeedbackImage,
  saveAgentFeedbackEmail,
} from './agent-feedback';
import { exportRecentWebLogs, recordWebDiag } from './web-diag-log';
import { isGoogleDriveSafUri } from './CloudSyncSetup';
import { dispatchBackNavigation } from '../../app/back';
import { useRouteStore } from '../../app/routes';
import { Button, Dialog, Icon, IconButton, Switch } from '../../components/m3';
import { useIsDesktop } from '../../hooks/useMediaQuery';
import { useHost } from '../../host/HostContext';
import { useHostEvents } from '../../host/useHostEvents';
import { useLocale, useT } from '../../i18n';
import { ERROR_SNACKBAR_DURATION_MS, extractErrorMessage } from '../../lib/errors';
import { formatBytes, formatRelativeMinutes } from '../../lib/format';
import { isIosCapacitorRuntime, isNativeCapacitorRuntime } from '../../lib/platform-runtime';
import {
  getOtaStatus,
  getOtaSyncDisplay,
  subscribeOtaStatus,
  type OtaStatus,
} from '../../lib/web-ota';
import { useSettingsStore } from '../../stores/settings';
import { showSnackbar } from '../../stores/snackbar';
import { getHostViewCache } from '../../stores/view-cache';
import { useUpdateStore } from '../updater/updater';

const REFRESH_OPTIONS: readonly AppSettings['backgroundRefreshHours'][] = [0, 1, 3, 6, 12, 24];
const LANGUAGE_OPTIONS: readonly {
  readonly value: AppSettings['uiLanguage'];
  readonly labelKey:
    | 'settings.languageSystem'
    | 'settings.languageZhCN'
    | 'settings.languageEn'
    | 'settings.languageJa';
}[] = [
  { value: 'system', labelKey: 'settings.languageSystem' },
  { value: 'zh-CN', labelKey: 'settings.languageZhCN' },
  { value: 'en', labelKey: 'settings.languageEn' },
  { value: 'ja', labelKey: 'settings.languageJa' },
];

export function SettingsPage() {
  const host = useHost();
  const t = useT();
  const locale = useLocale();
  const isDesktop = useIsDesktop();
  const hideInAppUpdater = isIosCapacitorRuntime();

  const settings = useSettingsStore((s) => s.settings);
  const updateSettings = useSettingsStore((s) => s.update);

  const openCloudSync = useRouteStore((s) => s.openCloudSync);
  const setOpmlImportOpen = useRouteStore((s) => s.setOpmlImportOpen);

  const [syncStatus, setSyncStatus] = useState<SyncStatus | null>(
    () => getHostViewCache(host).syncStatus,
  );
  const [syncingNow, setSyncingNow] = useState(false);
  const [deviceDialogOpen, setDeviceDialogOpen] = useState(false);
  const [deviceDraft, setDeviceDraft] = useState(settings.sync.deviceName);
  const [savingDeviceName, setSavingDeviceName] = useState(false);
  const [exportingOpml, setExportingOpml] = useState(false);
  const [aboutOpen, setAboutOpen] = useState(false);
  const [feedbackOpen, setFeedbackOpen] = useState(false);
  const [feedbackEmail, setFeedbackEmail] = useState(() => loadAgentFeedbackEmail());
  const [feedbackTitle, setFeedbackTitle] = useState('');
  const [feedbackText, setFeedbackText] = useState('');
  const [feedbackImage, setFeedbackImage] = useState<AgentFeedbackImage | null>(null);
  const [feedbackIncludeLogs, setFeedbackIncludeLogs] = useState(true);
  const [feedbackSending, setFeedbackSending] = useState(false);
  const [otaStatus, setOtaStatus] = useState<OtaStatus | null>(null);
  const feedbackImageInputRef = useRef<HTMLInputElement | null>(null);
  const mountedRef = useRef(true);
  const syncingNowRef = useRef(false);
  const savingDeviceNameRef = useRef(false);
  const exportingOpmlRef = useRef(false);
  const feedbackSendingRef = useRef(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const updateStatus = useUpdateStore((s) => s.status);
  const updateCurrentVersion = useUpdateStore((s) => s.currentVersion);
  const updateRelease = useUpdateStore((s) => s.release);
  const updateProgress = useUpdateStore((s) => s.progressPercent);
  const updateDownloadedBytes = useUpdateStore((s) => s.downloadedBytes);
  const updateTotalBytes = useUpdateStore((s) => s.totalBytes);
  const updateNeedsPermission = useUpdateStore((s) => s.needsPermission);
  const updateInstallerLaunched = useUpdateStore((s) => s.installerLaunched);
  const updateAppliedMessage = useUpdateStore((s) => s.appliedMessage);
  const updateError = useUpdateStore((s) => s.error);
  const checkForUpdate = useUpdateStore((s) => s.checkForUpdate);
  const downloadUpdate = useUpdateStore((s) => s.downloadUpdate);
  const installDownloadedApk = useUpdateStore((s) => s.installDownloadedApk);

  const loadStatus = useCallback(async () => {
    try {
      const st = await host.sync.status();
      getHostViewCache(host).syncStatus = st;
      setSyncStatus(st);
    } catch {
      // ignore
    }
  }, [host]);

  useEffect(() => {
    void loadStatus();
  }, [loadStatus]);

  useEffect(() => {
    if (!isNativeCapacitorRuntime()) return;
    let alive = true;
    const unsubscribe = subscribeOtaStatus((st) => {
      if (alive) setOtaStatus(st);
    });
    void getOtaStatus().then((st) => {
      if (alive && st) setOtaStatus(st);
    });
    return () => {
      alive = false;
      unsubscribe();
    };
  }, []);

  useHostEvents((ev) => {
    if (ev.type === 'sync-status') {
      getHostViewCache(host).syncStatus = ev.status;
      setSyncStatus(ev.status);
    }
  });

  const providerLabel = (provider: SyncProviderConfig | null | undefined): string => {
    if (!provider) return t('settings.providerOff');
    switch (provider.id) {
      case 'local-folder':
        return t('settings.providerCloudFolder');
      case 'saf':
        return isGoogleDriveSafUri(provider.documentUri)
          ? t('settings.providerDrive')
          : t('settings.providerCloudFolder');
      case 'drive-appdata':
      case 'drive-file':
        return t('settings.providerDrive');
      case 'webdav':
        return t('settings.providerWebdav');
      case 'gist':
        return t('settings.providerGist');
    }
  };

  const renderSyncSummary = (): string => {
    if (!syncStatus || !syncStatus.enabled || syncStatus.phase === 'off') {
      return t('settings.syncStatusOff');
    }
    if (syncStatus.phase === 'syncing' || syncingNow) {
      return t('settings.syncStatusSyncing');
    }
    if (syncStatus.phase === 'needs-attention' && syncStatus.lastError) {
      return t('settings.syncStatusAttention', { error: syncStatus.lastError.message });
    }
    const stamp = Math.max(syncStatus.lastPushAt ?? 0, syncStatus.lastPullAt ?? 0);
    if (stamp > 0) {
      return t('settings.syncStatusOk', {
        when: formatRelativeMinutes(stamp, Date.now(), locale),
        rev: syncStatus.remoteRev ?? 0,
      });
    }
    return t('settings.syncStatusIdle');
  };

  const handleSyncNow = async () => {
    if (syncingNowRef.current) return;
    syncingNowRef.current = true;
    setSyncingNow(true);
    try {
      const next = await host.sync.syncNow();
      getHostViewCache(host).syncStatus = next;
      if (mountedRef.current) {
        setSyncStatus(next);
      }
    } catch (err) {
      if (mountedRef.current) {
        showSnackbar(extractErrorMessage(err, t('sync.actionFailed')), {
          tone: 'error',
          durationMs: ERROR_SNACKBAR_DURATION_MS,
        });
      }
    } finally {
      syncingNowRef.current = false;
      if (mountedRef.current) {
        setSyncingNow(false);
      }
    }
  };

  const handleWifiOnlyChange = async (wifiOnly: boolean) => {
    const nextSync = { ...settings.sync, wifiOnly };
    await updateSettings(host, { sync: nextSync });
    if (nextSync.provider) {
      await host.sync.configure(nextSync).catch(() => undefined);
    }
  };

  const handleSaveDeviceName = async () => {
    const trimmed = deviceDraft.trim();
    if (!trimmed || savingDeviceNameRef.current) return;
    savingDeviceNameRef.current = true;
    setSavingDeviceName(true);
    try {
      const nextSync = { ...settings.sync, deviceName: trimmed };
      await updateSettings(host, { sync: nextSync });
      if (nextSync.provider) {
        await host.sync.configure(nextSync).catch(() => undefined);
      }
      if (mountedRef.current) {
        setDeviceDialogOpen(false);
      }
    } catch (err) {
      if (mountedRef.current) {
        showSnackbar(extractErrorMessage(err, t('settings.saveDeviceFailed')), {
          tone: 'error',
          durationMs: ERROR_SNACKBAR_DURATION_MS,
        });
      }
    } finally {
      savingDeviceNameRef.current = false;
      if (mountedRef.current) {
        setSavingDeviceName(false);
      }
    }
  };

  const handleExportOpml = async () => {
    if (exportingOpmlRef.current) return;
    exportingOpmlRef.current = true;
    setExportingOpml(true);
    try {
      const xml = await host.feeds.exportOpml();
      await host.files.saveTextFile('minipod-subscriptions.opml', xml, 'text/x-opml');
      if (mountedRef.current) {
        showSnackbar(t('opml.exportedSnack'));
      }
    } catch (err) {
      if (mountedRef.current) {
        showSnackbar(extractErrorMessage(err, t('opml.exportFailed')), {
          tone: 'error',
          durationMs: ERROR_SNACKBAR_DURATION_MS,
        });
      }
    } finally {
      exportingOpmlRef.current = false;
      if (mountedRef.current) {
        setExportingOpml(false);
      }
    }
  };

  const handleOpenFeedback = useCallback(() => {
    setFeedbackEmail(loadAgentFeedbackEmail());
    setFeedbackOpen(true);
  }, []);

  const handleSaveFeedbackEmail = () => {
    const trimmed = feedbackEmail.trim();
    if (!trimmed) {
      saveAgentFeedbackEmail('');
      setFeedbackEmail('');
      showSnackbar(t('feedback.emailClearedSnack'));
      return;
    }
    if (!isValidFeedbackEmail(trimmed)) {
      showSnackbar(t('feedback.emailInvalidSnack'));
      return;
    }
    const saved = saveAgentFeedbackEmail(trimmed);
    setFeedbackEmail(saved);
    showSnackbar(t('feedback.emailSavedSnack'));
  };

  const handlePickFeedbackImage = async (file: File | undefined) => {
    if (!file) return;
    if (file.size > AGENT_FEEDBACK_MAX_IMAGE_BYTES) {
      showSnackbar(t('feedback.imageTooLargeSnack'));
      return;
    }
    try {
      setFeedbackImage(await readAgentFeedbackImage(file));
    } catch {
      showSnackbar(t('feedback.imageReadErrorSnack'));
    }
  };

  const handleRemoveFeedbackImage = () => {
    setFeedbackImage(null);
    if (feedbackImageInputRef.current) feedbackImageInputRef.current.value = '';
  };

  const resetFeedbackDraft = () => {
    setFeedbackTitle('');
    setFeedbackText('');
    setFeedbackIncludeLogs(true);
    handleRemoveFeedbackImage();
  };

  const handleSendFeedbackEmail = async () => {
    if (feedbackSendingRef.current) return;
    const trimmedEmail = feedbackEmail.trim();
    if (!isValidFeedbackEmail(trimmedEmail)) {
      showSnackbar(t('feedback.emailInvalidSnack'));
      return;
    }
    feedbackSendingRef.current = true;
    setFeedbackSending(true);
    try {
      const savedEmail = saveAgentFeedbackEmail(trimmedEmail);
      setFeedbackEmail(savedEmail);
      const displayVersion = otaStatus?.activeVersion || host.info.appVersion;
      const email = buildAgentFeedbackEmail({
        email: savedEmail,
        appVersion: displayVersion,
        summary: feedbackTitle,
        feedbackText,
        platform: host.info.platform,
        os: host.info.os,
        attachmentName: feedbackImage?.name,
      });
      const isNative = isNativeCapacitorRuntime() || host.info.platform === 'android';
      const shouldUseNative =
        Boolean(host.files.sendFeedbackEmail) &&
        (Boolean(feedbackImage) || (isNative && feedbackIncludeLogs));
      try {
        if (shouldUseNative && host.files.sendFeedbackEmail) {
          const webLogText = feedbackIncludeLogs ? exportRecentWebLogs() : undefined;
          const result = await host.files.sendFeedbackEmail({
            to: email.to,
            subject: email.subject,
            body: email.body,
            mailtoUrl: email.mailtoUrl,
            ...(feedbackImage
              ? {
                  attachment: {
                    name: feedbackImage.name,
                    mimeType: feedbackImage.mimeType,
                    base64: feedbackImage.base64,
                  },
                }
              : {}),
            includeLogs: feedbackIncludeLogs,
            ...(webLogText ? { webLogText } : {}),
          });
          if (mountedRef.current && result?.mode === 'share' && result?.copiedRecipient) {
            showSnackbar(t('feedback.iosShareCopiedSnack'), { durationMs: 5000 });
          }
        } else {
          await host.files.openExternal(email.mailtoUrl);
        }
      } catch (err) {
        recordWebDiag(
          'FEEDBACK',
          `sendFeedbackEmail failed: ${err instanceof Error ? err.message : String(err)}`,
        );
        if (typeof window !== 'undefined' && typeof window.location?.assign === 'function') {
          window.location.assign(email.mailtoUrl);
        }
      }
      if (mountedRef.current) {
        resetFeedbackDraft();
        setFeedbackOpen(false);
      }
    } finally {
      feedbackSendingRef.current = false;
      if (mountedRef.current) {
        setFeedbackSending(false);
      }
    }
  };

  const displayVersion = otaStatus?.activeVersion || host.info.appVersion;
  const apkUpToDateVersion = updateCurrentVersion || otaStatus?.bundledVersion || host.info.appVersion;

  return (
    <div className="m-page" data-testid="settings-screen">
      <header className="m-appbar">
        {!isDesktop && (
          <IconButton
            icon="back"
            label={t('common.back')}
            onClick={() => dispatchBackNavigation()}
          />
        )}
        <h1 className="m-appbar__title">{t('settings.title')}</h1>
      </header>

      {/* Section 1: Cloud sync (Rows 1..4) */}
      <section className="m-settings-section">
        <h2 className="m-settings-heading">{t('settings.sectionSync')}</h2>

        <div className="m-settings-row" data-settings-row="1" data-testid="settings-row-sync-status">
          <div className="m-settings-row__text">
            <span className="m-settings-row__title">{t('settings.syncStatusLabel')}</span>
            <span className="m-settings-row__subtitle" data-testid="settings-sync-status-text">
              {renderSyncSummary()}
            </span>
          </div>
          <Button
            variant="tonal"
            disabled={!settings.sync.provider || syncingNow}
            data-testid="settings-sync-now-btn"
            onClick={() => {
              void handleSyncNow();
            }}
          >
            {t('settings.syncNow')}
          </Button>
        </div>

        <button
          type="button"
          className="m-settings-row m-settings-row--clickable"
          data-settings-row="2"
          data-testid="settings-row-provider"
          onClick={openCloudSync}
        >
          <div className="m-settings-row__text">
            <span className="m-settings-row__title">{t('settings.providerLabel')}</span>
            <span className="m-settings-row__subtitle" data-testid="settings-provider-value">
              {providerLabel(settings.sync.provider)}
            </span>
          </div>
          <Icon name="chevronRight" size={20} className="m-settings-row__chevron" />
        </button>

        <div className="m-settings-row" data-settings-row="3" data-testid="settings-row-wifi-only">
          <div className="m-settings-row__text">
            <span className="m-settings-row__title">{t('settings.wifiOnly')}</span>
          </div>
          <Switch
            checked={settings.sync.wifiOnly}
            label={t('settings.wifiOnly')}
            testId="settings-switch-wifi-only"
            onChange={(next) => {
              void handleWifiOnlyChange(next);
            }}
          />
        </div>

        <button
          type="button"
          className="m-settings-row m-settings-row--clickable"
          data-settings-row="4"
          data-testid="settings-row-device-name"
          onClick={() => {
            setDeviceDraft(settings.sync.deviceName);
            setDeviceDialogOpen(true);
          }}
        >
          <div className="m-settings-row__text">
            <span className="m-settings-row__title">{t('settings.deviceName')}</span>
            <span className="m-settings-row__subtitle">{settings.sync.deviceName}</span>
          </div>
          <Icon name="chevronRight" size={20} className="m-settings-row__chevron" />
        </button>
      </section>

      {/* Section 2: Subscriptions (Rows 5..7) */}
      <section className="m-settings-section">
        <h2 className="m-settings-heading">{t('settings.sectionSubscriptions')}</h2>

        <button
          type="button"
          className="m-settings-row m-settings-row--clickable"
          data-settings-row="5"
          data-testid="settings-row-import-opml"
          onClick={() => setOpmlImportOpen(true)}
        >
          <div className="m-settings-row__text">
            <span className="m-settings-row__title">{t('settings.importOpml')}</span>
          </div>
          <Icon name="chevronRight" size={20} className="m-settings-row__chevron" />
        </button>

        <button
          type="button"
          className="m-settings-row m-settings-row--clickable"
          data-settings-row="6"
          data-testid="settings-row-export-opml"
          disabled={exportingOpml}
          onClick={() => {
            void handleExportOpml();
          }}
        >
          <div className="m-settings-row__text">
            <span className="m-settings-row__title">{t('settings.exportOpml')}</span>
          </div>
          <Icon name="chevronRight" size={20} className="m-settings-row__chevron" />
        </button>

        <div className="m-settings-row" data-settings-row="7" data-testid="settings-row-refresh">
          <div className="m-settings-row__text">
            <span className="m-settings-row__title">{t('settings.refreshInterval')}</span>
          </div>
          <span className="m-select-wrap m-select-wrap--settings">
            <select
              className="m-field__input m-select"
              aria-label={t('settings.refreshInterval')}
              data-testid="settings-refresh-select"
              value={settings.backgroundRefreshHours}
              onChange={(e) => {
                const hours = Number.parseInt(e.target.value, 10) as AppSettings['backgroundRefreshHours'];
                void updateSettings(host, { backgroundRefreshHours: hours });
              }}
            >
              {REFRESH_OPTIONS.map((h) => (
                <option key={h} value={h}>
                  {h === 0 ? t('settings.refreshOff') : t('settings.refreshEveryHours', { hours: h })}
                </option>
              ))}
            </select>
            <Icon name="expandMore" size={18} className="m-select__chevron" />
          </span>
        </div>
      </section>

      {/* Section 3: General (Row 8) */}
      <section className="m-settings-section">
        <h2 className="m-settings-heading">{t('settings.sectionGeneral')}</h2>

        <div className="m-settings-row" data-settings-row="8" data-testid="settings-row-language">
          <div className="m-settings-row__text">
            <span className="m-settings-row__title">{t('settings.language')}</span>
          </div>
          <span className="m-select-wrap m-select-wrap--settings">
            <select
              className="m-field__input m-select"
              aria-label={t('settings.language')}
              data-testid="settings-language-select"
              value={settings.uiLanguage}
              onChange={(e) => {
                const uiLanguage = e.target.value as AppSettings['uiLanguage'];
                void updateSettings(host, { uiLanguage });
              }}
            >
              {LANGUAGE_OPTIONS.map((opt) => (
                <option key={opt.value} value={opt.value}>
                  {t(opt.labelKey)}
                </option>
              ))}
            </select>
            <Icon name="expandMore" size={18} className="m-select__chevron" />
          </span>
        </div>
      </section>

      {/* Section 4: About (Row 9) */}
      <section className="m-settings-section">
        <h2 className="m-settings-heading">{t('settings.sectionAbout')}</h2>

        <div
          className="m-settings-row m-settings-row--clickable m-settings-row--about"
          data-settings-row="9"
          data-testid="settings-row-about"
          onClick={() => setAboutOpen(true)}
        >
          <div className="m-settings-row__text">
            <span
              className="m-settings-row__title"
              style={{ display: 'inline-flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}
            >
              <span>{t('settings.aboutRow')}</span>
              <span className="m-pill-badge" data-testid="settings-version-badge">
                v{displayVersion}
              </span>
            </span>
            <span className="m-settings-row__subtitle">
              {t('settings.aboutSummary', { version: displayVersion })}
            </span>
            {(() => {
              const display = getOtaSyncDisplay(otaStatus);
              if (!display) return null;
              if (display.kind === 'pending') {
                return (
                  <span className="m-settings-row__subtitle" data-testid="ota-pending-note">
                    {t('settings.otaPendingNextLaunch', { version: display.version })}
                  </span>
                );
              }
              const label =
                display.kind === 'checking'
                  ? t('settings.otaChecking')
                  : display.version && display.percent != null
                    ? t('settings.otaUpdatingVersionProgress', {
                        version: display.version,
                        percent: display.percent,
                      })
                    : display.version
                      ? t('settings.otaUpdatingVersion', { version: display.version })
                      : t('settings.otaUpdating');
              return (
                <span
                  className="m-settings-row__subtitle"
                  data-testid="ota-updating-note"
                  role="status"
                  aria-live="polite"
                >
                  {label}
                </span>
              );
            })()}
            {!hideInAppUpdater && updateStatus !== 'idle' && (
              <span className="m-settings-row__subtitle" data-testid="settings-update-status">
                {updateStatus === 'checking'
                  ? t('update.checking')
                  : updateStatus === 'up-to-date'
                    ? t('update.upToDate', { version: apkUpToDateVersion })
                    : updateStatus === 'available' && updateRelease
                      ? t('update.availableStatus', { version: updateRelease.version })
                      : updateStatus === 'downloading'
                        ? updateProgress >= 0
                          ? `${t('update.downloadingProgress', { percent: Math.round(updateProgress) })}${
                              updateDownloadedBytes > 0
                                ? ` (${formatBytes(updateDownloadedBytes)}${
                                    updateTotalBytes > 0 ? ` / ${formatBytes(updateTotalBytes)}` : ''
                                  })`
                                : ''
                            }`
                          : t('update.applyingUpdate')
                        : updateStatus === 'ready-to-install' && updateRelease
                          ? updateNeedsPermission
                            ? t('update.needsPermissionStatus', { version: updateRelease.version })
                            : updateInstallerLaunched
                              ? t('update.installerLaunchedStatus', { version: updateRelease.version })
                              : t('update.readyStatus', { version: updateRelease.version })
                          : updateStatus === 'applied' && updateAppliedMessage
                            ? t('update.appliedStatus', { message: updateAppliedMessage })
                            : updateStatus === 'error' && updateError
                              ? t('update.errorStatus', { error: updateError })
                              : null}
              </span>
            )}
            {!hideInAppUpdater && updateStatus === 'downloading' && (
              <div className="m-update-banner__progress-track" data-testid="settings-update-progress">
                <div
                  className={`m-update-banner__progress-fill${updateProgress < 0 ? ' is-indeterminate' : ''}`}
                  style={
                    updateProgress >= 0
                      ? { width: `${Math.min(100, Math.round(updateProgress))}%` }
                      : undefined
                  }
                />
              </div>
            )}
          </div>

          <div
            className="m-settings-row__actions"
            onClick={(e) => e.stopPropagation()}
          >
            <Button
              variant="outlined"
              icon="mail"
              data-testid="settings-feedback-btn"
              onClick={handleOpenFeedback}
            >
              {t('feedback.openButton')}
            </Button>
            {!hideInAppUpdater &&
              (updateStatus === 'available' && updateRelease ? (
                <Button
                  variant="filled"
                  icon="download"
                  data-testid="settings-update-btn"
                  onClick={() => {
                    void downloadUpdate(host);
                  }}
                >
                  {t('update.updateTo', { version: updateRelease.version })}
                </Button>
              ) : updateStatus === 'ready-to-install' ? (
                <Button
                  variant="filled"
                  icon="download"
                  data-testid="settings-update-btn"
                  onClick={() => {
                    void installDownloadedApk(host);
                  }}
                >
                  {updateNeedsPermission ? t('update.grantAndInstall') : t('update.installApk')}
                </Button>
              ) : (
                <Button
                  variant="tonal"
                  disabled={updateStatus === 'checking' || updateStatus === 'downloading'}
                  data-testid="settings-update-btn"
                  onClick={() => {
                    void checkForUpdate(host, { silent: false });
                  }}
                >
                  {updateStatus === 'checking'
                    ? t('update.checkingShort')
                    : updateStatus === 'downloading'
                      ? updateProgress >= 0
                        ? `${Math.round(updateProgress)}%`
                        : t('update.checkingShort')
                      : t('update.checkForUpdates')}
                </Button>
              ))}
          </div>
        </div>
      </section>

      {/* Device Name Dialog */}
      <Dialog
        open={deviceDialogOpen}
        onClose={() => setDeviceDialogOpen(false)}
        title={t('settings.deviceName')}
        testId="settings-device-dialog"
        actions={
          <>
            <Button variant="text" onClick={() => setDeviceDialogOpen(false)}>
              {t('common.cancel')}
            </Button>
            <Button
              disabled={savingDeviceName}
              data-testid="settings-device-save-btn"
              onClick={() => {
                void handleSaveDeviceName();
              }}
            >
              {t('common.save')}
            </Button>
          </>
        }
      >
        <input
          className="m-field__input"
          type="text"
          aria-label={t('settings.deviceName')}
          data-testid="settings-device-input"
          value={deviceDraft}
          onChange={(e) => setDeviceDraft(e.target.value)}
        />
      </Dialog>

      {/* About Dialog */}
      <Dialog
        open={aboutOpen}
        onClose={() => setAboutOpen(false)}
        title={`${t('app.name')} ${displayVersion}`}
        testId="settings-about-dialog"
        actions={
          <>
            <Button
              variant="text"
              icon="openExternal"
              onClick={() => {
                void host.files.openExternal('https://github.com/codescv/minipod');
              }}
            >
              {t('settings.sourceCode')}
            </Button>
            <Button onClick={() => setAboutOpen(false)}>{t('common.close')}</Button>
          </>
        }
      >
        <p style={{ margin: 0 }}>{t('settings.aboutDescription')}</p>
        <div style={{ font: 'var(--md-sys-typescale-body-small)', color: 'var(--md-sys-color-on-surface-variant)' }}>
          <div>{t('settings.aboutPlatform', { platform: host.info.platform, os: host.info.os })}</div>
          <div>{t('settings.aboutDeviceId', { id: host.info.deviceId })}</div>
          {host.info.dataDir && <div>{t('settings.aboutDataDir', { dir: host.info.dataDir })}</div>}
          {(() => {
            const display = getOtaSyncDisplay(otaStatus);
            if (!display) return null;
            const label =
              display.kind === 'pending'
                ? t('settings.otaPendingNextLaunch', { version: display.version })
                : display.kind === 'checking'
                  ? t('settings.otaChecking')
                  : display.version && display.percent != null
                    ? t('settings.otaUpdatingVersionProgress', {
                        version: display.version,
                        percent: display.percent,
                      })
                    : display.version
                      ? t('settings.otaUpdatingVersion', { version: display.version })
                      : t('settings.otaUpdating');
            return (
              <div data-testid="about-dialog-ota-note" role="status" aria-live="polite">
                {label}
              </div>
            );
          })()}
        </div>
      </Dialog>

      {/* Agent Feedback Dialog */}
      <Dialog
        open={feedbackOpen}
        onClose={() => setFeedbackOpen(false)}
        title={t('feedback.dialogTitle')}
        testId="settings-feedback-dialog"
        actions={
          <>
            <Button
              variant="text"
              data-testid="settings-feedback-cancel-btn"
              onClick={() => setFeedbackOpen(false)}
            >
              {t('common.cancel')}
            </Button>
            <Button
              variant="filled"
              icon="send"
              disabled={feedbackSending}
              data-testid="settings-feedback-send-btn"
              onClick={() => {
                void handleSendFeedbackEmail();
              }}
            >
              {t('feedback.sendEmail')}
            </Button>
          </>
        }
      >
        <div className="m-field">
          <label className="m-field__label" htmlFor="minipod-agent-feedback-email">
            {t('feedback.emailLabel')}
          </label>
          <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
            <input
              id="minipod-agent-feedback-email"
              className="m-field__input"
              style={{ flex: '1 1 200px', minWidth: 0 }}
              type="email"
              placeholder={AGENT_FEEDBACK_EMAIL_PLACEHOLDER}
              aria-label={t('feedback.emailLabel')}
              data-testid="settings-feedback-email-input"
              value={feedbackEmail}
              onChange={(e) => setFeedbackEmail(e.target.value)}
            />
            <Button
              variant="tonal"
              data-testid="settings-feedback-save-email-btn"
              onClick={handleSaveFeedbackEmail}
            >
              {t('feedback.saveEmail')}
            </Button>
          </div>
          <span className="m-field__hint">{t('feedback.emailHint')}</span>
        </div>

        <div className="m-field">
          <label className="m-field__label" htmlFor="minipod-agent-feedback-title">
            {t('feedback.titleLabel')}
          </label>
          <input
            id="minipod-agent-feedback-title"
            className="m-field__input"
            type="text"
            maxLength={120}
            placeholder={t('feedback.titlePlaceholder')}
            aria-label={t('feedback.titleLabel')}
            data-testid="settings-feedback-title-input"
            value={feedbackTitle}
            onChange={(e) => setFeedbackTitle(e.target.value)}
          />
        </div>

        <div className="m-field">
          <label className="m-field__label" htmlFor="minipod-agent-feedback-message">
            {t('feedback.messageLabel')}
          </label>
          <textarea
            id="minipod-agent-feedback-message"
            className="m-field__input m-field__textarea"
            rows={4}
            placeholder={t('feedback.messagePlaceholder')}
            aria-label={t('feedback.messageLabel')}
            data-testid="settings-feedback-message-input"
            value={feedbackText}
            onChange={(e) => setFeedbackText(e.target.value)}
          />
          <span className="m-field__hint" data-testid="settings-feedback-subject-preview">
            {t('feedback.subjectPreview', { version: displayVersion.replace(/^v/i, '') })}
          </span>
        </div>

        <div className="m-field">
          <span className="m-field__label">{t('feedback.imageLabel')}</span>
          <input
            ref={feedbackImageInputRef}
            type="file"
            accept="image/*"
            hidden
            style={{ display: 'none' }}
            aria-label={t('feedback.addImage')}
            data-testid="settings-feedback-image-input"
            onChange={(e) => {
              const file = e.target.files?.[0];
              void handlePickFeedbackImage(file);
            }}
          />
          <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
            <Button
              variant="tonal"
              icon="add"
              data-testid="settings-feedback-add-image-btn"
              onClick={() => feedbackImageInputRef.current?.click()}
            >
              {feedbackImage ? t('feedback.changeImage') : t('feedback.addImage')}
            </Button>
            {feedbackImage && (
              <span
                className="m-pill-badge"
                style={{ display: 'inline-flex', alignItems: 'center', gap: 4, maxWidth: '100%' }}
              >
                <span
                  data-testid="settings-feedback-image-name"
                  style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}
                >
                  {feedbackImage.name}
                </span>
                <IconButton
                  icon="close"
                  iconSize={16}
                  label={t('feedback.removeImage')}
                  data-testid="settings-feedback-remove-image-btn"
                  onClick={handleRemoveFeedbackImage}
                />
              </span>
            )}
          </div>
          <span className="m-field__hint">{t('feedback.imageHint')}</span>
        </div>

        <div className="m-field" data-testid="settings-feedback-include-logs-row">
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 2, minWidth: 0 }}>
              <span className="m-field__label">{t('feedback.includeLogsLabel')}</span>
              <span className="m-field__hint">{t('feedback.includeLogsHint')}</span>
            </div>
            <Switch
              checked={feedbackIncludeLogs}
              onChange={setFeedbackIncludeLogs}
              label={t('feedback.includeLogsLabel')}
              testId="settings-feedback-include-logs-switch"
            />
          </div>
        </div>
      </Dialog>
    </div>
  );
}
