/**
 * Registers the Capacitor `MiniPodOta` native plugin proxy onto `Capacitor.Plugins.MiniPodOta`
 * and re-exports the shared Web OTA lifecycle helpers.
 */
import { registerPlugin } from '@capacitor/core';
import type { OtaListenerHandle, OtaReadyResult, OtaStatus, OtaSyncResult } from '@minipod/ui/web-ota';

export interface MiniPodOtaNativePlugin {
  notifyAppReady(): Promise<OtaReadyResult>;
  sync(): Promise<OtaSyncResult>;
  getStatus(): Promise<OtaStatus>;
  resetToBundled(): Promise<{ readonly ok: boolean }>;
  addListener?(
    eventName: 'statusChange',
    listenerFunc: (status: OtaStatus) => void,
  ): Promise<OtaListenerHandle> | OtaListenerHandle;
}

export const NativeMiniPodOta = registerPlugin<MiniPodOtaNativePlugin>('MiniPodOta');

export {
  getOtaStatus,
  getOtaSyncDisplay,
  initWebOta,
  notifyOtaAppReady,
  OTA_BOOT_SYNC_DELAY_MS,
  OTA_ERROR_RETRY_BACKOFF_MS,
  OTA_FOREGROUND_SYNC_COOLDOWN_MS,
  resetOtaClientState,
  resetOtaToBundled,
  subscribeOtaStatus,
  syncOtaInBackground,
  type OtaListenerHandle,
  type OtaReadyResult,
  type OtaStatus,
  type OtaSyncDisplay,
  type OtaSyncPhase,
  type OtaSyncResult,
  type OtaSyncState,
} from '@minipod/ui/web-ota';
