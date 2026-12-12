/**
 * Detects the iOS Capacitor 8 `WKWebView` host (`//experimental/users/chii/ios/minipod`), which
 * runs this exact bundle with `host.info.platform === 'android'` (same `CapacitorPlatformHost`)
 * but cannot sideload APKs and distributes updates externally (in-app updater is disabled/hidden).
 */
interface CapacitorPlatformLike {
  getPlatform?: () => string;
  isNativePlatform?: () => boolean;
}

export function isNativeCapacitorRuntime(): boolean {
  const cap = (globalThis as { Capacitor?: CapacitorPlatformLike }).Capacitor;
  try {
    if (typeof cap?.isNativePlatform === 'function') {
      return Boolean(cap.isNativePlatform());
    }
    const platform = cap?.getPlatform?.();
    if (platform === 'android' || platform === 'ios') return true;
    if (platform === 'web') return false;
  } catch {
    // ignore
  }
  return false;
}

export function isIosCapacitorRuntime(): boolean {
  const cap = (globalThis as { Capacitor?: CapacitorPlatformLike }).Capacitor;
  try {
    const platform = cap?.getPlatform?.();
    if (platform === 'ios') return true;
    if (platform === 'android') return false;
  } catch {
    // fall through to the user agent
  }
  const ua = typeof navigator !== 'undefined' ? (navigator.userAgent ?? '') : '';
  return /iPhone|iPad|iPod/i.test(ua) && Boolean(cap);
}
