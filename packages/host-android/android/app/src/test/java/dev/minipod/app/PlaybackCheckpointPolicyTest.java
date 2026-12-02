package dev.minipod.app;

import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import org.junit.Test;

public class PlaybackCheckpointPolicyTest {
    @Test
    public void checkpointsOutgoingEpisodeOnlyWhilePlaybackRuns() {
        // Playing, or buffering with play intent: the live position is unsaved -> checkpoint.
        assertTrue(PlaybackCheckpointPolicy.shouldCheckpointBeforeSwitch(true, true));
        assertTrue(PlaybackCheckpointPolicy.shouldCheckpointBeforeSwitch(true, false));
        assertTrue(PlaybackCheckpointPolicy.shouldCheckpointBeforeSwitch(false, true));
        // Paused (already checkpointed on pause): a paused load / stop must not re-stamp it.
        assertFalse(PlaybackCheckpointPolicy.shouldCheckpointBeforeSwitch(false, false));
    }
}
