package dev.minipod.app;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotEquals;
import static org.junit.Assert.assertTrue;
import static org.junit.Assert.fail;

import java.util.ArrayList;
import java.util.Collections;
import java.util.HashSet;
import java.util.List;
import java.util.Set;
import org.junit.Test;

public class NativeStateSequenceTest {
    @Test
    public void sessionIdIsConstantAndUniquePerInstance() {
        NativeStateSequence a = new NativeStateSequence();
        NativeStateSequence b = new NativeStateSequence();
        assertFalse(a.sessionId().isEmpty());
        assertEquals(a.sessionId(), a.sessionId());
        a.next();
        assertEquals(a.sessionId(), a.sessionId());
        assertNotEquals(a.sessionId(), b.sessionId());
    }

    @Test
    public void stateSeqIsStrictlyIncreasingFromOne() {
        NativeStateSequence seq = new NativeStateSequence("s");
        assertEquals(0L, seq.current());
        assertEquals(1L, seq.next());
        assertEquals(2L, seq.next());
        assertEquals(3L, seq.next());
        assertEquals(3L, seq.current());
    }

    @Test
    public void newInstanceRestartsTheSequenceUnderANewSession() {
        NativeStateSequence first = new NativeStateSequence();
        for (int i = 0; i < 50; i++) first.next();
        NativeStateSequence restarted = new NativeStateSequence();
        assertEquals(1L, restarted.next());
        assertNotEquals(first.sessionId(), restarted.sessionId());
    }

    @Test
    public void rejectsEmptySessionId() {
        try {
            new NativeStateSequence("");
            fail("expected IllegalArgumentException");
        } catch (IllegalArgumentException expected) {
            // ok
        }
    }

    @Test
    public void concurrentCallersNeverSeeDuplicates() throws InterruptedException {
        NativeStateSequence seq = new NativeStateSequence("s");
        Set<Long> seen = Collections.synchronizedSet(new HashSet<>());
        List<Thread> threads = new ArrayList<>();
        for (int t = 0; t < 8; t++) {
            Thread thread = new Thread(() -> {
                for (int i = 0; i < 1000; i++) {
                    assertTrue(seen.add(seq.next()));
                }
            });
            threads.add(thread);
            thread.start();
        }
        for (Thread thread : threads) thread.join();
        assertEquals(8000, seen.size());
        assertEquals(8000L, seq.current());
    }

    /** Mirrors `NativeAudioEngine.acceptNativeSeq`: drop lower seqs of the same session only. */
    @Test
    public void backlogDrainedAfterANewerQueryIsDetectableAsStale() {
        NativeStateSequence seq = new NativeStateSequence("s");
        long tickA1 = seq.next(); // background media-state(A) queued in the WebView
        long tickA2 = seq.next(); // background media-state(A) queued in the WebView
        long queryB = seq.next(); // foreground getState() -> B
        assertTrue(tickA1 < queryB);
        assertTrue(tickA2 < queryB);
    }
}
