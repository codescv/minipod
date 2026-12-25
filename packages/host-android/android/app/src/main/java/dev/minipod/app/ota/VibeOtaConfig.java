package dev.minipod.app.ota;

import java.io.File;
import java.util.Collections;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Set;

/** Immutable configuration for {@link VibeOtaManager}. */
public final class VibeOtaConfig {
    public static final long DEFAULT_MAX_BUNDLE_BYTES = 50L * 1024L * 1024L;
    public static final long DEFAULT_MAX_UNCOMPRESSED_BYTES = 100L * 1024L * 1024L;
    public static final long DEFAULT_MAX_ENTRY_BYTES = 32L * 1024L * 1024L;
    public static final int DEFAULT_MAX_ENTRY_COUNT = 2000;
    public static final long DEFAULT_WATCHDOG_TIMEOUT_MS = 10_000L;

    public final String appId;
    public final String bundledWebVersion;
    public final int nativeBridgeVersion;
    public final String manifestUrl;
    public final String publicKeySpkiBase64;
    public final Set<String> allowedBundleHosts;
    public final File otaRootDir;
    public final long maxBundleBytes;
    public final long maxUncompressedBytes;
    public final long maxEntryBytes;
    public final int maxEntryCount;
    public final long watchdogTimeoutMs;
    public final boolean allowLoopbackHttpForTests;

    public VibeOtaConfig(
        String appId,
        String bundledWebVersion,
        int nativeBridgeVersion,
        String manifestUrl,
        String publicKeySpkiBase64,
        List<String> allowedBundleHosts,
        File otaRootDir
    ) {
        this(
            appId,
            bundledWebVersion,
            nativeBridgeVersion,
            manifestUrl,
            publicKeySpkiBase64,
            allowedBundleHosts,
            otaRootDir,
            DEFAULT_MAX_BUNDLE_BYTES,
            DEFAULT_MAX_UNCOMPRESSED_BYTES,
            DEFAULT_MAX_ENTRY_BYTES,
            DEFAULT_MAX_ENTRY_COUNT,
            DEFAULT_WATCHDOG_TIMEOUT_MS,
            false
        );
    }

    public VibeOtaConfig(
        String appId,
        String bundledWebVersion,
        int nativeBridgeVersion,
        String manifestUrl,
        String publicKeySpkiBase64,
        List<String> allowedBundleHosts,
        File otaRootDir,
        long maxBundleBytes,
        long maxUncompressedBytes,
        long maxEntryBytes,
        int maxEntryCount,
        long watchdogTimeoutMs,
        boolean allowLoopbackHttpForTests
    ) {
        this.appId = appId;
        this.bundledWebVersion = bundledWebVersion;
        this.nativeBridgeVersion = nativeBridgeVersion;
        this.manifestUrl = manifestUrl;
        this.publicKeySpkiBase64 = publicKeySpkiBase64;
        Set<String> hosts = new LinkedHashSet<>();
        if (allowedBundleHosts != null) {
            for (String h : allowedBundleHosts) {
                if (h != null && !h.trim().isEmpty()) {
                    hosts.add(h.trim().toLowerCase(Locale.ROOT));
                }
            }
        }
        this.allowedBundleHosts = Collections.unmodifiableSet(hosts);
        this.otaRootDir = otaRootDir;
        this.maxBundleBytes = maxBundleBytes;
        this.maxUncompressedBytes = maxUncompressedBytes;
        this.maxEntryBytes = maxEntryBytes;
        this.maxEntryCount = maxEntryCount;
        this.watchdogTimeoutMs = watchdogTimeoutMs;
        this.allowLoopbackHttpForTests = allowLoopbackHttpForTests;
    }
}
