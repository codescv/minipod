package dev.minipod.app;

import androidx.annotation.Nullable;

/**
 * Pure-Java marker for programmatic `player.seekTo()` calls made by `PlaybackService` itself (e.g.
 * resuming a partially played queued episode right after a Media3 auto-advance), JVM-tested in
 * `InternalSeekGuardTest`. Main thread only.
 *
 * <p>Media3 defers listener events raised from inside a listener callback until the current
 * callback round finishes, so the `DISCONTINUITY_REASON_SEEK` of a `seekTo()` issued inside
 * `onMediaItemTransition` arrives AFTER that callback returned: a plain "suppressing" boolean set
 * around the call would already be cleared. Instead the seek is armed here and the matching
 * discontinuity consumes it. Without it, an auto-advance to a partially played episode was reported
 * as an explicit user seek (`positionFromSeek = true`, a `media-state(B, seeked: true)` checkpoint
 * flagged as a deliberate seek).
 */
public final class InternalSeekGuard {
    /** How long an armed internal seek waits for its discontinuity callback. */
    public static final long WINDOW_MS = 2_000L;
    /** Position tolerance between the requested target and the reported discontinuity. */
    public static final long TOLERANCE_MS = 1_000L;

    @Nullable private String episodeKey;
    private long targetMs;
    private long expiresAtElapsedMs;

    /** Marks the next seek discontinuity of {@code key} near {@code target} as internal. */
    public void arm(String key, long target, long nowElapsedMs) {
        this.episodeKey = key;
        this.targetMs = Math.max(0L, target);
        this.expiresAtElapsedMs = nowElapsedMs + WINDOW_MS;
    }

    public void clear() {
        episodeKey = null;
    }

    public boolean isArmed(long nowElapsedMs) {
        return episodeKey != null && nowElapsedMs < expiresAtElapsedMs;
    }

    /**
     * Whether a seek discontinuity of {@code key} landing at {@code positionMs} is the armed internal
     * seek. Always disarms: any later seek is a real (user / lock-screen / Bluetooth) one.
     */
    public boolean consume(@Nullable String key, long positionMs, long nowElapsedMs) {
        String armedKey = episodeKey;
        episodeKey = null;
        if (armedKey == null || key == null) return false;
        if (nowElapsedMs >= expiresAtElapsedMs) return false;
        if (!armedKey.equals(key)) return false;
        return Math.abs(Math.max(0L, positionMs) - targetMs) <= TOLERANCE_MS;
    }
}
