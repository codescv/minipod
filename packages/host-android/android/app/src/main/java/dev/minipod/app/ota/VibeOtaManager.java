package dev.minipod.app.ota;

import java.io.File;
import java.io.IOException;
import java.util.HashSet;
import java.util.Set;
import java.util.UUID;

/**
 * Thread-safe silent next-launch OTA manager with ECDSA P-256 verification, SHA-256 checks,
 * safe ZIP extraction, native-upgrade superseding, and crash-loop/watchdog rollback.
 */
public final class VibeOtaManager {
    public static final int MAX_UNCONFIRMED_BOOT_ATTEMPTS = 2;
    private static final String STATE_FILE_NAME = "ota-state.json";
    private static final String BUNDLES_DIR_NAME = "bundles";
    private static final String STAGING_DIR_NAME = "staging";

    public interface Logger {
        void log(String message);
    }

    public static final class LaunchDecision {
        public final String bundledVersion;
        public final String activeVersion;
        public final File otaDirectory;
        public final boolean needsConfirmation;
        public final String rolledBackFromVersion;

        LaunchDecision(
            String bundledVersion,
            String activeVersion,
            File otaDirectory,
            boolean needsConfirmation,
            String rolledBackFromVersion
        ) {
            this.bundledVersion = bundledVersion;
            this.activeVersion = activeVersion;
            this.otaDirectory = otaDirectory;
            this.needsConfirmation = needsConfirmation;
            this.rolledBackFromVersion = rolledBackFromVersion;
        }

        public boolean isOtaActive() {
            return otaDirectory != null;
        }
    }

    public static final class RollbackResult {
        public final boolean rolledBack;
        public final String failedVersion;
        public final String targetVersion;
        public final File targetDirectory; // null => bundled APK assets
        public final boolean needsConfirmation;

        RollbackResult(
            boolean rolledBack,
            String failedVersion,
            String targetVersion,
            File targetDirectory,
            boolean needsConfirmation
        ) {
            this.rolledBack = rolledBack;
            this.failedVersion = failedVersion;
            this.targetVersion = targetVersion;
            this.targetDirectory = targetDirectory;
            this.needsConfirmation = needsConfirmation;
        }
    }

    public static final class Status {
        public final String bundledVersion;
        public final String activeVersion;
        public final boolean isOtaActive;
        public final String pendingVersion;
        public final int nativeBridgeVersion;
        public final String manifestUrl;

        Status(
            String bundledVersion,
            String activeVersion,
            boolean isOtaActive,
            String pendingVersion,
            int nativeBridgeVersion,
            String manifestUrl
        ) {
            this.bundledVersion = bundledVersion;
            this.activeVersion = activeVersion;
            this.isOtaActive = isOtaActive;
            this.pendingVersion = pendingVersion;
            this.nativeBridgeVersion = nativeBridgeVersion;
            this.manifestUrl = manifestUrl;
        }
    }

    public static final class SyncResult {
        public final String status;
        public final String bundledVersion;
        public final String activeVersion;
        public final String pendingVersion;
        public final String latestVersion;
        public final Integer minNativeBridgeVersion;
        public final int nativeBridgeVersion;
        public final String error;

        SyncResult(
            String status,
            String bundledVersion,
            String activeVersion,
            String pendingVersion,
            String latestVersion,
            Integer minNativeBridgeVersion,
            int nativeBridgeVersion,
            String error
        ) {
            this.status = status;
            this.bundledVersion = bundledVersion;
            this.activeVersion = activeVersion;
            this.pendingVersion = pendingVersion;
            this.latestVersion = latestVersion;
            this.minNativeBridgeVersion = minNativeBridgeVersion;
            this.nativeBridgeVersion = nativeBridgeVersion;
            this.error = error;
        }
    }

    private final VibeOtaConfig config;
    private final VibeOtaHttp http;
    private final Logger logger;
    private final File stateFile;
    private final File bundlesDir;
    private final File stagingDir;
    private final Object stateLock = new Object();
    private final Object syncLock = new Object();
    private volatile boolean syncInFlight = false;
    private VibeOtaState state;
    private boolean launchPrepared = false;
    private File runningOtaDir = null;
    private String runningVersion;
    private String lastRolledBackFrom = null;

    public VibeOtaManager(VibeOtaConfig config, VibeOtaHttp http, Logger logger) {
        this.config = config;
        this.http = http != null ? http : new VibeOtaHttp.UrlConnectionClient();
        this.logger = logger != null ? logger : msg -> {};
        this.stateFile = new File(config.otaRootDir, STATE_FILE_NAME);
        this.bundlesDir = new File(config.otaRootDir, BUNDLES_DIR_NAME);
        this.stagingDir = new File(config.otaRootDir, STAGING_DIR_NAME);
        this.runningVersion = config.bundledWebVersion;
        this.state = VibeOtaState.load(stateFile);
    }

    public VibeOtaConfig getConfig() {
        return config;
    }

    /**
     * Evaluates persisted OTA state before the WebView boots:
     * <ol>
     *   <li>Supersedes stale OTA versions when a newer native binary has been installed.</li>
     *   <li>Rolls back an unconfirmed OTA version after {@value #MAX_UNCONFIRMED_BOOT_ATTEMPTS}
     *       consecutive unconfirmed launches.</li>
     *   <li>Promotes a staged {@code pendingVersion} to {@code activeVersion} for this cold launch.</li>
     *   <li>Verifies {@code index.html} exists on disk and garbage-collects stale directories.</li>
     * </ol>
     */
    public LaunchDecision prepareLaunch() {
        synchronized (stateLock) {
            state = VibeOtaState.load(stateFile);
            String bundled = config.bundledWebVersion;
            String rolledBackFrom = null;

            // 1. Native binary upgrade handling: clear stale OTA versions and previous failed list.
            if (!"0.0.0".equals(bundled)
                && (state.lastNativeBundledVersion == null
                    || !state.lastNativeBundledVersion.equals(bundled))) {
                if (state.lastNativeBundledVersion != null) {
                    log("native bundled version changed " + state.lastNativeBundledVersion + " -> " + bundled);
                    state.failedVersions.clear();
                }
                state.lastNativeBundledVersion = bundled;
            }
            if (state.pendingVersion != null && VibeOtaSemver.compare(state.pendingVersion, bundled) <= 0) {
                log("dropping pending OTA " + state.pendingVersion + " <= bundled " + bundled);
                state.pendingVersion = null;
            }
            if (state.activeVersion != null && VibeOtaSemver.compare(state.activeVersion, bundled) <= 0) {
                log("dropping active OTA " + state.activeVersion + " <= bundled " + bundled);
                state.activeVersion = null;
                state.unconfirmedVersion = null;
                state.unconfirmedBootAttempts = 0;
            }
            if (state.previousVersion != null && VibeOtaSemver.compare(state.previousVersion, bundled) <= 0) {
                state.previousVersion = null;
            }

            // 2. Crash-loop protection for an unconfirmed version from the previous launch.
            if (state.unconfirmedVersion != null) {
                if (state.unconfirmedBootAttempts >= MAX_UNCONFIRMED_BOOT_ATTEMPTS) {
                    rolledBackFrom = state.unconfirmedVersion;
                    log("rolling back unconfirmed OTA " + rolledBackFrom + " after "
                        + state.unconfirmedBootAttempts + " unconfirmed launch(es)");
                    state.markFailed(rolledBackFrom);
                    if (rolledBackFrom.equals(state.pendingVersion)) {
                        state.pendingVersion = null;
                    }
                    String fallback = rolledBackFrom.equals(state.activeVersion)
                        ? usableVersionOrNull(state.previousVersion, bundled)
                        : usableVersionOrNull(state.activeVersion, bundled);
                    state.activeVersion = fallback;
                    state.previousVersion = null;
                    if (fallback != null) {
                        // Also guard fallback OTA so a corrupt previousVersion still falls back to bundled.
                        state.unconfirmedVersion = fallback;
                        state.unconfirmedBootAttempts = 1;
                    } else {
                        state.unconfirmedVersion = null;
                        state.unconfirmedBootAttempts = 0;
                    }
                } else {
                    state.unconfirmedBootAttempts += 1;
                }
            }

            // 3. Promote staged pendingVersion silently on cold launch (if not currently confirming).
            if (state.unconfirmedVersion == null && state.pendingVersion != null) {
                String candidate = state.pendingVersion;
                if (!state.isFailed(candidate)
                    && VibeOtaSemver.compare(candidate, bundled) > 0
                    && hasValidBundleOnDisk(candidate)) {
                    log("promoting staged OTA " + candidate + " for cold launch");
                    state.previousVersion = usableVersionOrNull(state.activeVersion, bundled);
                    state.activeVersion = candidate;
                    state.pendingVersion = null;
                    state.unconfirmedVersion = candidate;
                    state.unconfirmedBootAttempts = 1;
                } else {
                    log("discarding unusable pending OTA " + candidate);
                    state.pendingVersion = null;
                }
            }

            // 4. Verify active bundle directory actually exists on disk (fall back to previous before bundled).
            if (state.activeVersion != null && !hasValidBundleOnDisk(state.activeVersion)) {
                log("active OTA missing on disk, attempting fallback: " + state.activeVersion);
                String fallback = usableVersionOrNull(state.previousVersion, bundled);
                state.activeVersion = fallback;
                state.previousVersion = null;
                if (fallback != null) {
                    state.unconfirmedVersion = fallback;
                    state.unconfirmedBootAttempts = 1;
                } else {
                    state.unconfirmedVersion = null;
                    state.unconfirmedBootAttempts = 0;
                }
            }

            launchPrepared = true;
            lastRolledBackFrom = rolledBackFrom;
            if (state.activeVersion != null) {
                runningOtaDir = bundleDir(state.activeVersion);
                runningVersion = state.activeVersion;
            } else {
                runningOtaDir = null;
                runningVersion = bundled;
            }
            persistQuietly();
            garbageCollectBundles();
            garbageCollectStagingWhenIdle();

            if (runningOtaDir != null) {
                boolean needsConfirm = runningVersion.equals(state.unconfirmedVersion);
                log("launch target=ota version=" + runningVersion + " needsConfirm=" + needsConfirm);
                return new LaunchDecision(bundled, runningVersion, runningOtaDir, needsConfirm, rolledBackFrom);
            } else {
                log("launch target=bundled version=" + bundled);
                return new LaunchDecision(bundled, bundled, null, false, rolledBackFrom);
            }
        }
    }

    /**
     * Returns the live launch target for the current process without mutating boot-attempt
     * counters or promoting a staged {@code pendingVersion}. Safe to call on Activity recreations
     * after {@link #prepareLaunch()}, {@link #notifyAppReady()},
     * {@link #rollbackUnconfirmedLaunch(String)}, or {@link #resetToBundled()}.
     *
     * <p>If {@code runningOtaDir} is missing or invalid on disk, falls back safely to bundled APK
     * assets so Capacitor never mounts a deleted directory.
     */
    public LaunchDecision currentLaunchDecision() {
        synchronized (stateLock) {
            String bundled = config.bundledWebVersion;
            if (runningOtaDir != null) {
                if (hasValidBundleOnDisk(runningOtaDir)) {
                    boolean needsConfirm =
                        runningVersion != null && runningVersion.equals(state.unconfirmedVersion);
                    return new LaunchDecision(
                        bundled,
                        runningVersion,
                        runningOtaDir,
                        needsConfirm,
                        lastRolledBackFrom
                    );
                }
                log("running OTA missing on disk, falling back to bundled: " + runningVersion);
                runningOtaDir = null;
                runningVersion = bundled;
            }
            return new LaunchDecision(bundled, bundled, null, false, lastRolledBackFrom);
        }
    }

    /** Confirms the active OTA bundle booted cleanly and cancels rollback tracking. */
    public Status notifyAppReady() {
        synchronized (stateLock) {
            if (state.unconfirmedVersion != null) {
                log("confirmed OTA boot version=" + state.unconfirmedVersion);
                state.unconfirmedVersion = null;
                state.unconfirmedBootAttempts = 0;
                state.previousVersion = null;
                persistQuietly();
                garbageCollectBundles();
            }
            return buildStatusLocked();
        }
    }

    /**
     * Rolls back an unconfirmed active OTA bundle (e.g. when the startup watchdog times out).
     * Returns {@code rolledBack == false} if the app already confirmed readiness.
     */
    public RollbackResult rollbackUnconfirmedLaunch(String reason) {
        synchronized (stateLock) {
            if (state.unconfirmedVersion == null) {
                return new RollbackResult(false, null, runningVersion, runningOtaDir, false);
            }
            String failed = state.unconfirmedVersion;
            log("watchdog rollback version=" + failed + " reason=" + reason);
            state.markFailed(failed);
            lastRolledBackFrom = failed;
            String fallback = usableVersionOrNull(state.previousVersion, config.bundledWebVersion);
            state.activeVersion = fallback;
            state.previousVersion = null;
            if (failed.equals(state.pendingVersion)) {
                state.pendingVersion = null;
            }
            boolean needsConfirm = false;
            if (fallback != null) {
                runningVersion = fallback;
                runningOtaDir = bundleDir(fallback);
                state.unconfirmedVersion = fallback;
                state.unconfirmedBootAttempts = 1;
                needsConfirm = true;
            } else {
                runningVersion = config.bundledWebVersion;
                runningOtaDir = null;
                state.unconfirmedVersion = null;
                state.unconfirmedBootAttempts = 0;
            }
            persistQuietly();
            garbageCollectBundles();
            return new RollbackResult(true, failed, runningVersion, runningOtaDir, needsConfirm);
        }
    }

    public Status getStatus() {
        synchronized (stateLock) {
            return buildStatusLocked();
        }
    }

    /** Clears active/pending OTA bundles so the next cold launch loads the bundled binary web assets. */
    public void resetToBundled() {
        synchronized (stateLock) {
            state.activeVersion = null;
            state.pendingVersion = null;
            state.previousVersion = null;
            state.unconfirmedVersion = null;
            state.unconfirmedBootAttempts = 0;
            persistQuietly();
            garbageCollectBundles();
            log("reset OTA state to bundled (effective next launch)");
        }
    }

    /**
     * Silently checks the signed OTA manifest and stages a newer compatible bundle on disk for the
     * next cold launch. Never reloads or interrupts the currently running WebView.
     */
    public SyncResult sync() {
        if (config.manifestUrl == null || config.manifestUrl.trim().isEmpty()) {
            Status st = getStatus();
            return new SyncResult(
                "disabled",
                st.bundledVersion,
                st.activeVersion,
                st.pendingVersion,
                null,
                null,
                config.nativeBridgeVersion,
                null
            );
        }
        synchronized (syncLock) {
            if (syncInFlight) {
                Status st = getStatus();
                return new SyncResult(
                    "in_progress",
                    st.bundledVersion,
                    st.activeVersion,
                    st.pendingVersion,
                    null,
                    null,
                    config.nativeBridgeVersion,
                    null
                );
            }
            syncInFlight = true;
        }

        File tmpZip = null;
        File tmpExtractDir = null;
        try {
            String manifestJson = http.fetchText(config.manifestUrl, config, VibeOtaHttp.MAX_MANIFEST_BYTES);
            VibeOtaManifest manifest = VibeOtaManifest.parseAndVerify(manifestJson, config);

            if (manifest.minNativeBridgeVersion > config.nativeBridgeVersion) {
                log("skipping OTA " + manifest.webVersion + ": requires bridge "
                    + manifest.minNativeBridgeVersion + " > " + config.nativeBridgeVersion);
                Status st = getStatus();
                return new SyncResult(
                    "incompatible_bridge",
                    st.bundledVersion,
                    st.activeVersion,
                    st.pendingVersion,
                    manifest.webVersion,
                    manifest.minNativeBridgeVersion,
                    config.nativeBridgeVersion,
                    null
                );
            }

            synchronized (stateLock) {
                if (state.isFailed(manifest.webVersion)) {
                    log("skipping previously failed OTA " + manifest.webVersion);
                    Status st = buildStatusLocked();
                    return new SyncResult(
                        "blocked_version",
                        st.bundledVersion,
                        st.activeVersion,
                        st.pendingVersion,
                        manifest.webVersion,
                        manifest.minNativeBridgeVersion,
                        config.nativeBridgeVersion,
                        null
                    );
                }

                if (manifest.webVersion.equals(state.pendingVersion)
                    && hasValidBundleOnDisk(manifest.webVersion)) {
                    Status st = buildStatusLocked();
                    return new SyncResult(
                        "already_staged",
                        st.bundledVersion,
                        st.activeVersion,
                        st.pendingVersion,
                        manifest.webVersion,
                        manifest.minNativeBridgeVersion,
                        config.nativeBridgeVersion,
                        null
                    );
                }

                String validPending =
                    state.pendingVersion != null && hasValidBundleOnDisk(state.pendingVersion)
                        ? state.pendingVersion
                        : null;
                String currentFloor = highestVersion(
                    config.bundledWebVersion, runningVersion, state.activeVersion, validPending
                );
                if (VibeOtaSemver.compare(manifest.webVersion, currentFloor) <= 0) {
                    Status st = buildStatusLocked();
                    return new SyncResult(
                        "up_to_date",
                        st.bundledVersion,
                        st.activeVersion,
                        st.pendingVersion,
                        manifest.webVersion,
                        manifest.minNativeBridgeVersion,
                        config.nativeBridgeVersion,
                        null
                    );
                }
            }

            if (!bundlesDir.exists() && !bundlesDir.mkdirs()) {
                throw new IOException("Cannot create OTA bundles directory");
            }
            if (!stagingDir.exists() && !stagingDir.mkdirs()) {
                throw new IOException("Cannot create OTA staging directory");
            }
            String token = UUID.randomUUID().toString();
            tmpZip = new File(stagingDir, "bundle-" + token + ".zip");
            tmpExtractDir = new File(stagingDir, "extract-" + token);

            long downloadedBytes = http.downloadToFile(manifest.bundleUrl, tmpZip, config, config.maxBundleBytes);
            if (downloadedBytes != manifest.sizeBytes) {
                throw new SecurityException(
                    "OTA bundle size mismatch: expected " + manifest.sizeBytes + ", got " + downloadedBytes
                );
            }
            String actualSha = VibeOtaCrypto.sha256Hex(tmpZip);
            if (!VibeOtaCrypto.constantTimeEquals(actualSha, manifest.sha256)) {
                throw new SecurityException("OTA bundle SHA-256 mismatch");
            }

            VibeOtaZip.extractSafe(tmpZip, tmpExtractDir, config);
            deleteRecursively(tmpZip);
            tmpZip = null;

            File targetDir = bundleDir(manifest.webVersion);
            synchronized (stateLock) {
                if (state.isFailed(manifest.webVersion)) {
                    deleteRecursively(tmpExtractDir);
                    tmpExtractDir = null;
                    Status st = buildStatusLocked();
                    return new SyncResult(
                        "blocked_version",
                        st.bundledVersion,
                        st.activeVersion,
                        st.pendingVersion,
                        manifest.webVersion,
                        manifest.minNativeBridgeVersion,
                        config.nativeBridgeVersion,
                        null
                    );
                }
                String validPending =
                    state.pendingVersion != null && hasValidBundleOnDisk(state.pendingVersion)
                        ? state.pendingVersion
                        : null;
                String floor = highestVersion(
                    config.bundledWebVersion, runningVersion, state.activeVersion, validPending
                );
                if (VibeOtaSemver.compare(manifest.webVersion, floor) <= 0) {
                    deleteRecursively(tmpExtractDir);
                    tmpExtractDir = null;
                    Status st = buildStatusLocked();
                    return new SyncResult(
                        "up_to_date",
                        st.bundledVersion,
                        st.activeVersion,
                        st.pendingVersion,
                        manifest.webVersion,
                        manifest.minNativeBridgeVersion,
                        config.nativeBridgeVersion,
                        null
                    );
                }

                if (targetDir.exists()) {
                    deleteRecursively(targetDir);
                }
                if (!tmpExtractDir.renameTo(targetDir)) {
                    throw new IOException("Failed to finalize OTA bundle directory");
                }
                tmpExtractDir = null;
                String priorPending = state.pendingVersion;
                state.pendingVersion = manifest.webVersion;
                try {
                    state.save(stateFile);
                } catch (IOException saveErr) {
                    state.pendingVersion = priorPending;
                    deleteRecursively(targetDir);
                    throw saveErr;
                }
                garbageCollectBundles();
                log("staged OTA version=" + manifest.webVersion + " for next launch");
                Status st = buildStatusLocked();
                return new SyncResult(
                    "staged",
                    st.bundledVersion,
                    st.activeVersion,
                    st.pendingVersion,
                    manifest.webVersion,
                    manifest.minNativeBridgeVersion,
                    config.nativeBridgeVersion,
                    null
                );
            }
        } catch (Exception e) {
            log("OTA sync error: " + e.getMessage());
            Status st = getStatus();
            return new SyncResult(
                "error",
                st.bundledVersion,
                st.activeVersion,
                st.pendingVersion,
                null,
                null,
                config.nativeBridgeVersion,
                e.getMessage()
            );
        } finally {
            if (tmpZip != null) deleteRecursively(tmpZip);
            if (tmpExtractDir != null) deleteRecursively(tmpExtractDir);
            synchronized (syncLock) {
                syncInFlight = false;
            }
        }
    }

    private Status buildStatusLocked() {
        String active = launchPrepared ? runningVersion : (state.activeVersion != null ? state.activeVersion : config.bundledWebVersion);
        boolean isOta = launchPrepared ? (runningOtaDir != null) : (state.activeVersion != null);
        return new Status(
            config.bundledWebVersion,
            active,
            isOta,
            state.pendingVersion,
            config.nativeBridgeVersion,
            config.manifestUrl
        );
    }

    private String usableVersionOrNull(String candidate, String bundled) {
        if (candidate == null || state.isFailed(candidate)) return null;
        if (VibeOtaSemver.compare(candidate, bundled) <= 0) return null;
        return hasValidBundleOnDisk(candidate) ? candidate : null;
    }

    private boolean hasValidBundleOnDisk(String version) {
        if (!VibeOtaSemver.isValid(version)) return false;
        return hasValidBundleOnDisk(bundleDir(version));
    }

    private boolean hasValidBundleOnDisk(File dir) {
        if (dir == null) return false;
        File index = new File(dir, "index.html");
        return dir.isDirectory() && index.isFile() && index.length() > 0;
    }

    private File bundleDir(String version) {
        if (!VibeOtaSemver.isValid(version)) {
            throw new IllegalArgumentException("Invalid OTA version: " + version);
        }
        return new File(bundlesDir, version);
    }

    private static String highestVersion(String... versions) {
        String best = "0.0.0";
        for (String v : versions) {
            if (v != null && VibeOtaSemver.isValid(v) && VibeOtaSemver.compare(v, best) > 0) {
                best = v;
            }
        }
        return best;
    }

    private void garbageCollectBundles() {
        if (!bundlesDir.isDirectory()) return;
        Set<String> keep = new HashSet<>();
        if (state.activeVersion != null) keep.add(state.activeVersion);
        if (state.pendingVersion != null) keep.add(state.pendingVersion);
        if (state.previousVersion != null) keep.add(state.previousVersion);
        if (runningOtaDir != null) keep.add(runningOtaDir.getName());
        File[] children = bundlesDir.listFiles();
        if (children == null) return;
        for (File child : children) {
            if (!keep.contains(child.getName())) {
                deleteRecursively(child);
            }
        }
    }

    private void garbageCollectStagingWhenIdle() {
        if (syncInFlight || !stagingDir.isDirectory()) return;
        File[] children = stagingDir.listFiles();
        if (children == null) return;
        for (File child : children) {
            deleteRecursively(child);
        }
    }

    private void persistQuietly() {
        try {
            state.save(stateFile);
        } catch (IOException e) {
            log("failed to persist OTA state: " + e.getMessage());
        }
    }

    private void log(String msg) {
        logger.log(msg);
    }

    static void deleteRecursively(File f) {
        if (f == null || !f.exists()) return;
        if (f.isDirectory()) {
            File[] kids = f.listFiles();
            if (kids != null) {
                for (File k : kids) deleteRecursively(k);
            }
        }
        //noinspection ResultOfMethodCallIgnored
        f.delete();
    }
}
