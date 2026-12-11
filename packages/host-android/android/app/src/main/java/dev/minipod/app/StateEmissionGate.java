package dev.minipod.app;

/**
 * Pure-Java `media-state` emission guard + stop teardown ordering of `PlaybackService`, JVM-tested
 * in `StateEmissionGateTest`. Main thread only (all `PlaybackService` player commands and
 * `Player.Listener` callbacks run on the main looper), so no synchronization is needed.
 *
 * <p>`ExoPlayer.stop()` / `clearMediaItems()` synchronously invoke `onIsPlayingChanged(false)` /
 * `onPlaybackStateChanged(STATE_IDLE)`. If those emitted a `media-state` while the outgoing
 * episode was still active, the WebView received a stale `episodeKey` *after* it had already
 * started loading the next episode (queue swipe-removal of the loaded episode), misread it as a
 * native autonomous advance and moved the removed episode to the end of the queue (v0.1.41).
 */
public final class StateEmissionGate {
    private int depth = 0;

    /** Whether `media-state` emissions are currently suppressed (inside {@link #runSuppressed}). */
    public boolean isSuppressed() {
        return depth > 0;
    }

    /** Runs {@code action} with `media-state` emissions suppressed (re-entrant, exception-safe). */
    public void runSuppressed(Runnable action) {
        depth++;
        try {
            action.run();
        } finally {
            depth--;
        }
    }

    /**
     * `stopPlayback()` ordering: forget the active episode first, then tear the player down with
     * emissions suppressed, then publish exactly one clean idle state.
     */
    public static void runStopSequence(
        StateEmissionGate gate,
        Runnable clearActiveState,
        Runnable teardownPlayer,
        Runnable emitIdleState) {
        clearActiveState.run();
        gate.runSuppressed(teardownPlayer);
        emitIdleState.run();
    }
}
