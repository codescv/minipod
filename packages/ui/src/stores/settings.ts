/**
 * AppSettings zustand store synchronized with `host.settings`.
 */
import { create } from 'zustand';
import {
  APP_SETTINGS_SCHEMA_VERSION,
  COUNTRY_CODE_UNSET,
  type AppSettings, type PlatformHost } from '@minipod/core';

export const DEFAULT_APP_SETTINGS: AppSettings = {
  schemaVersion: APP_SETTINGS_SCHEMA_VERSION,
  deleteDownloadWhenPlayed: true,
  backgroundRefreshHours: 3,
  sync: {
    provider: null,
    wifiOnly: false,
    deviceName: 'MiniPod',
  },
  playbackSpeed: 1.0,
  topChartsCountry: COUNTRY_CODE_UNSET,
  subscriptionsLayout: 'grid',
  uiLanguage: 'system',
};

export interface SettingsStoreState {
  readonly settings: AppSettings;
  readonly loaded: boolean;
  load(host: PlatformHost): Promise<AppSettings>;
  update(host: PlatformHost, patch: Partial<AppSettings>): Promise<AppSettings>;
  receive(settings: AppSettings): void;
  reset(): void;
}

let settingsRevision = 0;
let authoritativeRevision = 0;
let confirmedSettings: AppSettings = DEFAULT_APP_SETTINGS;

function applySettingsPatch(base: AppSettings, patch: Partial<AppSettings>): AppSettings {
  return {
    ...base,
    ...patch,
    sync: patch.sync ? { ...base.sync, ...patch.sync } : base.sync,
  };
}

export const useSettingsStore = create<SettingsStoreState>()((set, get) => ({
  settings: DEFAULT_APP_SETTINGS,
  loaded: false,
  load: async (host) => {
    const rev = ++settingsRevision;
    const fetched = await host.settings.get();
    if (rev === settingsRevision) {
      authoritativeRevision += 1;
      confirmedSettings = fetched;
      set({ settings: fetched, loaded: true });
    }
    return fetched;
  },
  update: async (host, patch) => {
    const baseAuthRev = authoritativeRevision;
    const optimistic = applySettingsPatch(get().settings, patch);
    const rev = ++settingsRevision;
    set({ settings: optimistic });
    try {
      const saved = await host.settings.update(patch);
      authoritativeRevision += 1;
      confirmedSettings = saved;
      if (rev === settingsRevision) {
        set({ settings: saved, loaded: true });
      }
      return saved;
    } catch (err) {
      if (baseAuthRev === authoritativeRevision) {
        settingsRevision += 1;
        const fallback = confirmedSettings;
        set((s) => {
          const rolled: Record<string, unknown> = { ...s.settings };
          for (const key of Object.keys(patch) as (keyof AppSettings)[]) {
            if (key === 'sync' && patch.sync) {
              const nextSync: Record<string, unknown> = { ...s.settings.sync };
              for (const sk of Object.keys(patch.sync) as (keyof AppSettings['sync'])[]) {
                if (nextSync[sk] === optimistic.sync[sk]) {
                  nextSync[sk] = fallback.sync[sk];
                }
              }
              rolled.sync = nextSync;
            } else if (rolled[key] === optimistic[key]) {
              if (key in fallback) {
                rolled[key] = fallback[key];
              } else {
                delete rolled[key];
              }
            }
          }
          return { settings: rolled as unknown as AppSettings };
        });
      }
      throw err;
    }
  },
  receive: (settings) => {
    settingsRevision += 1;
    authoritativeRevision += 1;
    confirmedSettings = settings;
    set({ settings, loaded: true });
  },
  reset: () => {
    settingsRevision += 1;
    authoritativeRevision += 1;
    confirmedSettings = DEFAULT_APP_SETTINGS;
    set({ settings: DEFAULT_APP_SETTINGS, loaded: false });
  },
}));
