package dev.minipod.app;

import static org.junit.Assert.assertEquals;

import dev.minipod.app.PlayerErrorRecovery.Action;
import org.junit.Test;

public class PlayerErrorRecoveryTest {
    @Test
    public void legacyOfflineCaseStillRevertsToTheUnfinishedLocalPrimary() {
        // Local A (item 0) not finished; a later remote item became current and failed.
        assertEquals(Action.REVERT_TO_PRIMARY, PlayerErrorRecovery.decide(true, true, false, 1, 3));
    }

    @Test
    public void neverReactivatesAPrimaryThatAlreadyFinishedNaturally() {
        // Local A auto-advanced to B (A journaled as completed); B fails: keep B, drop C.. only.
        assertEquals(Action.STRIP_AFTER_CURRENT, PlayerErrorRecovery.decide(true, true, true, 1, 3));
        // B is the last item: nothing to strip, and A is not resurrected.
        assertEquals(Action.NONE, PlayerErrorRecovery.decide(true, true, true, 1, 2));
        assertEquals(Action.STRIP_AFTER_CURRENT, PlayerErrorRecovery.decide(true, true, true, 2, 4));
    }

    @Test
    public void leavesThePlaylistAloneOtherwise() {
        assertEquals(Action.NONE, PlayerErrorRecovery.decide(false, false, false, 1, 3));
        assertEquals(Action.NONE, PlayerErrorRecovery.decide(true, false, false, 1, 3)); // remote primary
        assertEquals(Action.NONE, PlayerErrorRecovery.decide(true, true, false, 0, 3)); // primary current
        assertEquals(Action.NONE, PlayerErrorRecovery.decide(true, true, false, 0, 1));
    }
}
