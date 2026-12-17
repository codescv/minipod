package dev.minipod.app;

import java.util.UUID;
import java.util.concurrent.atomic.AtomicLong;

/**
 * Pure-Java ordering stamp for live `media-state` payloads of one `PlaybackService` instance,
 * JVM-tested in `NativeStateSequenceTest`.
 *
 * <p>Every live state object carries the service instance's {@link #sessionId()} and a strictly
 * increasing {@link #next()} `stateSeq`. While the app is in the background, `media-state`
 * evaluations queue up in the WebView; on resume, `NativeAudioEngine.syncStateFromNative()` may
 * already have adopted the auto-advanced episode B when that backlog (still describing the
 * finished episode A) drains. Comparing `stateSeq` within the same `sessionId` lets the WebView drop
 * such stale payloads instead of flipping the MiniPlayer back to A. A new service instance gets a
 * new `sessionId`, so its sequence restarting at 1 is never mistaken for a stale backlog.
 */
public final class NativeStateSequence {
    private final String sessionId;
    private final AtomicLong seq = new AtomicLong(0L);

    public NativeStateSequence() {
        this(UUID.randomUUID().toString());
    }

    public NativeStateSequence(String sessionId) {
        if (sessionId == null || sessionId.isEmpty()) {
            throw new IllegalArgumentException("sessionId must be non-empty");
        }
        this.sessionId = sessionId;
    }

    /** Constant for the lifetime of this sequence (one `PlaybackService` instance). */
    public String sessionId() {
        return sessionId;
    }

    /** Next strictly increasing `stateSeq` (1, 2, 3, ...); thread-safe. */
    public long next() {
        return seq.incrementAndGet();
    }

    /** Last value returned by {@link #next()} (`0` before the first call). */
    public long current() {
        return seq.get();
    }
}
