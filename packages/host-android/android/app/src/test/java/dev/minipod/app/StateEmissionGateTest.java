package dev.minipod.app;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;
import static org.junit.Assert.fail;

import java.util.ArrayList;
import java.util.Arrays;
import java.util.List;
import org.junit.Test;

public class StateEmissionGateTest {
    /** Minimal model of `PlaybackService` state + `emitCurrentState()` guarded by the gate. */
    private static final class FakeService {
        final StateEmissionGate gate = new StateEmissionGate();
        final List<String> emitted = new ArrayList<>();
        String activeEpisodeKey = "A";

        void emitCurrentState() {
            if (gate.isSuppressed()) return;
            emitted.add(activeEpisodeKey == null ? "idle" : activeEpisodeKey);
        }

        /** `player.stop()` synchronously fires `onIsPlayingChanged` + `onPlaybackStateChanged`. */
        void playerStop() {
            emitCurrentState();
            emitCurrentState();
        }

        void stopPlayback() {
            StateEmissionGate.runStopSequence(
                gate,
                () -> activeEpisodeKey = null,
                () -> {
                    playerStop();
                    emitCurrentState(); // clearMediaItems() -> onTimelineChanged
                },
                this::emitCurrentState);
        }
    }

    @Test
    public void stopEmitsExactlyOneIdleStateAndNeverTheStoppedEpisode() {
        FakeService service = new FakeService();
        service.stopPlayback();
        assertEquals(Arrays.asList("idle"), service.emitted);
        assertFalse(service.gate.isSuppressed());
    }

    @Test
    public void stopSequenceClearsStateBeforeTeardownAndEmitsLast() {
        List<String> order = new ArrayList<>();
        StateEmissionGate gate = new StateEmissionGate();
        StateEmissionGate.runStopSequence(
            gate,
            () -> order.add("clear:" + gate.isSuppressed()),
            () -> order.add("teardown:" + gate.isSuppressed()),
            () -> order.add("emit:" + gate.isSuppressed()));
        assertEquals(Arrays.asList("clear:false", "teardown:true", "emit:false"), order);
    }

    @Test
    public void suppressionIsReentrantAndRestoredAfterExceptions() {
        StateEmissionGate gate = new StateEmissionGate();
        assertFalse(gate.isSuppressed());
        gate.runSuppressed(() -> {
            assertTrue(gate.isSuppressed());
            gate.runSuppressed(() -> assertTrue(gate.isSuppressed()));
            assertTrue(gate.isSuppressed());
        });
        assertFalse(gate.isSuppressed());

        try {
            gate.runSuppressed(() -> {
                throw new IllegalStateException("boom");
            });
            fail("expected exception");
        } catch (IllegalStateException expected) {
            // expected
        }
        assertFalse(gate.isSuppressed());
    }
}
