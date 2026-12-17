package dev.minipod.app;

/**
 * Pure-Java decision of `PlaybackService.onPlayerError` playlist recovery, JVM-tested in
 * `PlayerErrorRecoveryTest`.
 *
 * <p>Historic behavior (v0.1.21, Airplane Mode): when a later (remote) playlist item failed after a
 * local primary file, the trailing items were dropped and the player reverted to the primary
 * episode. That revert is wrong once the primary episode already finished naturally (Media3
 * auto-advanced past it and the completion was journaled): reverting re-activated the completed
 * episode A, so the next `media-state` flipped the MiniPlayer back to A after a background
 * auto-advance. Then only the items AFTER the current one are dropped and the current episode stays
 * active.
 */
public final class PlayerErrorRecovery {
    public enum Action {
        /** Leave the playlist alone. */
        NONE,
        /** Remove items `1..count` and re-activate the primary (item 0) episode. */
        REVERT_TO_PRIMARY,
        /** Remove items `current + 1..count`; the current episode stays active. */
        STRIP_AFTER_CURRENT
    }

    private PlayerErrorRecovery() {}

    public static Action decide(
        boolean hasPrimary,
        boolean primaryIsLocalFile,
        boolean primaryCompleted,
        int currentIndex,
        int itemCount) {
        if (!hasPrimary || !primaryIsLocalFile || currentIndex <= 0 || itemCount <= 1) {
            return Action.NONE;
        }
        if (primaryCompleted) {
            return currentIndex + 1 < itemCount ? Action.STRIP_AFTER_CURRENT : Action.NONE;
        }
        return Action.REVERT_TO_PRIMARY;
    }
}
