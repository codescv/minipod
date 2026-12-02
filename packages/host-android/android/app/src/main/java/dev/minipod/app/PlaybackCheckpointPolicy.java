package dev.minipod.app;

/**
 * Pure-Java journal checkpoint rules of `PlaybackService`, JVM-tested in
 * `PlaybackCheckpointPolicyTest`.
 */
public final class PlaybackCheckpointPolicy {
    private PlaybackCheckpointPolicy() {}

    /**
     * Whether `loadTrack` (switching away from the loaded episode) / `stopPlayback` must first write a
     * fresh `KEY_CURRENT` checkpoint for the outgoing episode.
     *
     * <p>Only while playback is (or intends to be) running: a paused episode was already checkpointed
     * by `pause()` / `onIsPlayingChanged(false)` / seeks. Re-writing it with a fresh `wallMs` when the
     * WebView merely loads another episode paused (synced active episode, queue-removal jump) or stops
     * it would make `reconcileJournal()` treat the stale paused position as newer than progress merged
     * from another device (e.g. `PLAYED` / a later position) and revert it.
     */
    public static boolean shouldCheckpointBeforeSwitch(boolean playWhenReady, boolean isPlaying) {
        return playWhenReady || isPlaying;
    }
}
