package dev.minipod.app;

import androidx.annotation.Nullable;

/**
 * Pure-Java (Android-free, unit-testable) state machine for the in-app Android APK update
 * "download -> verify -> install directly" flow.
 *
 * <ul>
 *   <li>{@link #onApkReady}: called once a downloaded APK passes integrity + signing certificate
 *       verification (or when the user re-taps "Install APK"). Launches the system installer
 *       immediately when the "Install unknown apps" permission is granted and the Activity is
 *       foregrounded; otherwise stores the APK path as pending.</li>
 *   <li>{@link #queuePending}: stores a verified APK for automatic foreground launch (e.g. when a
 *       long download finishes while the app is backgrounded under Android BAL rules).</li>
 *   <li>{@link #consumePendingIfReady}: atomically checks permission + file existence and consumes
 *       the pending APK path in a single synchronized step (zero check-then-act race).</li>
 * </ul>
 */
final class DirectInstallCoordinator {

    enum Action {
        /** Nothing to launch (no pending APK, permission still missing, or APK file gone). */
        NONE,
        /** Launch the system package installer right away. */
        LAUNCH_INSTALLER,
        /** Open {@code ACTION_MANAGE_UNKNOWN_APP_SOURCES}; keep the APK pending until resume. */
        REQUEST_PERMISSION
    }

    interface PathPredicate {
        boolean test(String apkPath);
    }

    @Nullable private volatile String pendingApkPath;

    @Nullable
    String getPendingApkPath() {
        return pendingApkPath;
    }

    boolean hasPending() {
        return pendingApkPath != null;
    }

    synchronized Action onApkReady(@Nullable String apkPath, boolean canRequestPackageInstalls) {
        if (apkPath == null || apkPath.trim().isEmpty()) {
            return Action.NONE;
        }
        if (canRequestPackageInstalls) {
            pendingApkPath = null;
            return Action.LAUNCH_INSTALLER;
        }
        pendingApkPath = apkPath;
        return Action.REQUEST_PERMISSION;
    }

    synchronized void queuePending(@Nullable String apkPath) {
        if (apkPath == null || apkPath.trim().isEmpty()) {
            return;
        }
        pendingApkPath = apkPath;
    }

    /** Restores a persisted pending APK path only if no newer path is already pending in memory. */
    synchronized void restorePendingIfEmpty(@Nullable String apkPath) {
        if (pendingApkPath == null && apkPath != null && !apkPath.trim().isEmpty()) {
            pendingApkPath = apkPath;
        }
    }

    /**
     * Atomically verifies permission and pending file existence and consumes the pending path
     * inside a single synchronized critical section.
     *
     * @return the consumed APK path to launch, or {@code null} if nothing should launch now
     */
    @Nullable
    synchronized String consumePendingIfReady(
        boolean canRequestPackageInstalls,
        PathPredicate fileExists
    ) {
        String current = pendingApkPath;
        if (current == null || !canRequestPackageInstalls) {
            return null;
        }
        pendingApkPath = null;
        return fileExists.test(current) ? current : null;
    }

    synchronized Action onAppForegrounded(boolean canRequestPackageInstalls, boolean pendingFileExists) {
        String consumed = consumePendingIfReady(canRequestPackageInstalls, path -> pendingFileExists);
        return consumed != null ? Action.LAUNCH_INSTALLER : Action.NONE;
    }

    synchronized void clearPending() {
        pendingApkPath = null;
    }
}
