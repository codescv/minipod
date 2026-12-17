package dev.minipod.app;

import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import org.junit.Test;

public class InternalSeekGuardTest {
    @Test
    public void consumesTheArmedResumeSeekOfTheAdvancedEpisode() {
        InternalSeekGuard guard = new InternalSeekGuard();
        guard.arm("B", 300_000L, 1_000L);
        assertTrue(guard.isArmed(1_500L));
        // Media3 delivers the seek discontinuity after `onMediaItemTransition` returned.
        assertTrue(guard.consume("B", 300_000L, 1_050L));
        assertFalse(guard.isArmed(1_050L));
    }

    @Test
    public void toleratesSmallPositionDrift() {
        InternalSeekGuard guard = new InternalSeekGuard();
        guard.arm("B", 300_000L, 0L);
        assertTrue(guard.consume("B", 300_000L + InternalSeekGuard.TOLERANCE_MS, 10L));
    }

    @Test
    public void onlyConsumesOnceSoALaterUserSeekIsReported() {
        InternalSeekGuard guard = new InternalSeekGuard();
        guard.arm("B", 300_000L, 0L);
        assertTrue(guard.consume("B", 300_000L, 10L));
        assertFalse(guard.consume("B", 300_000L, 20L));
    }

    @Test
    public void neverSwallowsASeekOfAnotherEpisodeOrToAnotherPosition() {
        InternalSeekGuard guard = new InternalSeekGuard();
        guard.arm("B", 300_000L, 0L);
        assertFalse(guard.consume("A", 300_000L, 10L));

        guard.arm("B", 300_000L, 0L);
        assertFalse(guard.consume("B", 0L, 10L)); // lock-screen rewind to 0:00
        // A mismatching seek disarms: the following real seek is reported, too.
        assertFalse(guard.consume("B", 300_000L, 20L));

        guard.arm("B", 300_000L, 0L);
        assertFalse(guard.consume(null, 300_000L, 10L));
    }

    @Test
    public void expiresAfterTheWindow() {
        InternalSeekGuard guard = new InternalSeekGuard();
        guard.arm("B", 300_000L, 0L);
        assertFalse(guard.isArmed(InternalSeekGuard.WINDOW_MS));
        assertFalse(guard.consume("B", 300_000L, InternalSeekGuard.WINDOW_MS));
    }

    @Test
    public void clearDisarms() {
        InternalSeekGuard guard = new InternalSeekGuard();
        guard.arm("B", 300_000L, 0L);
        guard.clear();
        assertFalse(guard.isArmed(1L));
        assertFalse(guard.consume("B", 300_000L, 1L));
    }

    @Test
    public void unarmedGuardNeverConsumes() {
        assertFalse(new InternalSeekGuard().consume("B", 0L, 0L));
    }
}
