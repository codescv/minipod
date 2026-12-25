package dev.minipod.app.ota;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicLong;
import java.util.concurrent.atomic.AtomicReference;
import org.junit.Test;

public class VibeOtaWatchdogTest {
    private static final class ScheduledTask {
        final Runnable runnable;
        final long delayMs;
        boolean cancelled = false;

        ScheduledTask(Runnable runnable, long delayMs) {
            this.runnable = runnable;
            this.delayMs = delayMs;
        }
    }

    private static final class FakeScheduler implements VibeOtaWatchdog.Scheduler {
        final List<ScheduledTask> tasks = new ArrayList<>();

        @Override
        public void postDelayed(Runnable runnable, long delayMs) {
            tasks.add(new ScheduledTask(runnable, delayMs));
        }

        @Override
        public void removeCallbacks(Runnable runnable) {
            for (ScheduledTask t : tasks) {
                if (t.runnable == runnable) {
                    t.cancelled = true;
                }
            }
        }

        ScheduledTask last() {
            return tasks.get(tasks.size() - 1);
        }
    }

    @Test
    public void coldLaunchArmsWithFullTenSecondDelay() {
        AtomicLong now = new AtomicLong(1_000L);
        FakeScheduler scheduler = new FakeScheduler();
        AtomicInteger timeouts = new AtomicInteger();

        VibeOtaWatchdog watchdog = new VibeOtaWatchdog(now::get, scheduler, timeouts::incrementAndGet);
        watchdog.arm(VibeOtaConfig.DEFAULT_WATCHDOG_TIMEOUT_MS);

        assertEquals(1, scheduler.tasks.size());
        assertEquals(10_000L, scheduler.last().delayMs);
        assertFalse(scheduler.last().cancelled);
        assertEquals(10_000L, watchdog.remainingMs());
        assertTrue(watchdog.isRunning());
        assertFalse(watchdog.isPaused());

        // Immediate Activity.onStart() after onCreate() must be a no-op while already running.
        watchdog.resume();
        assertEquals(1, scheduler.tasks.size());
        assertEquals(0, timeouts.get());
    }

    @Test
    public void disarmCancelsScheduledRunnableAndClearsRemaining() {
        AtomicLong now = new AtomicLong(5_000L);
        FakeScheduler scheduler = new FakeScheduler();
        AtomicInteger timeouts = new AtomicInteger();

        VibeOtaWatchdog watchdog = new VibeOtaWatchdog(now::get, scheduler, timeouts::incrementAndGet);
        watchdog.arm(10_000L);
        ScheduledTask posted = scheduler.last();

        now.addAndGet(2_000L);
        watchdog.disarm();

        assertTrue(posted.cancelled);
        assertEquals(0L, watchdog.remainingMs());
        assertFalse(watchdog.isRunning());
        assertFalse(watchdog.isPaused());

        // Resuming after disarm does nothing.
        watchdog.resume();
        assertEquals(1, scheduler.tasks.size());
        assertEquals(0, timeouts.get());
    }

    @Test
    public void timeoutFiresAndFallbackRearmsFullTenSecondDelay() {
        AtomicLong now = new AtomicLong(10_000L);
        FakeScheduler scheduler = new FakeScheduler();
        AtomicInteger timeouts = new AtomicInteger();
        AtomicReference<VibeOtaWatchdog> ref = new AtomicReference<>();

        VibeOtaWatchdog watchdog = new VibeOtaWatchdog(now::get, scheduler, () -> {
            int count = timeouts.incrementAndGet();
            if (count == 1) {
                // Simulate rollback to unconfirmed fallback OTA re-arming a full 10s window.
                ref.get().arm(VibeOtaConfig.DEFAULT_WATCHDOG_TIMEOUT_MS);
            }
        });
        ref.set(watchdog);

        watchdog.arm(VibeOtaConfig.DEFAULT_WATCHDOG_TIMEOUT_MS);
        ScheduledTask first = scheduler.last();
        assertEquals(10_000L, first.delayMs);

        now.addAndGet(10_000L);
        first.runnable.run();

        assertEquals(1, timeouts.get());
        assertEquals(2, scheduler.tasks.size());
        ScheduledTask fallback = scheduler.last();
        assertEquals(10_000L, fallback.delayMs);
        assertFalse(fallback.cancelled);
        assertTrue(watchdog.isRunning());
        assertEquals(10_000L, watchdog.remainingMs());

        // Firing the fallback timeout triggers the second rollback and leaves watchdog idle.
        now.addAndGet(10_000L);
        fallback.runnable.run();
        assertEquals(2, timeouts.get());
        assertFalse(watchdog.isRunning());
        assertEquals(0L, watchdog.remainingMs());
    }

    @Test
    public void pauseAndResumePreserveRemainingTimeWithGraceFloor() {
        AtomicLong now = new AtomicLong(1_000L);
        FakeScheduler scheduler = new FakeScheduler();
        AtomicInteger timeouts = new AtomicInteger();

        VibeOtaWatchdog watchdog = new VibeOtaWatchdog(now::get, scheduler, timeouts::incrementAndGet);
        watchdog.arm(10_000L);
        ScheduledTask initial = scheduler.last();
        assertEquals(10_000L, initial.delayMs);

        // Backgrounded after 3.5s -> 6.5s remaining.
        now.addAndGet(3_500L);
        watchdog.pause();
        assertTrue(initial.cancelled);
        assertFalse(watchdog.isRunning());
        assertTrue(watchdog.isPaused());
        assertEquals(6_500L, watchdog.remainingMs());

        // Time spent in background does not drain startup budget.
        now.addAndGet(60_000L);
        assertEquals(6_500L, watchdog.remainingMs());

        // Foregrounded -> resumes with exact 6.5s delay (not 0ms).
        watchdog.resume();
        assertEquals(2, scheduler.tasks.size());
        ScheduledTask resumed = scheduler.last();
        assertEquals(6_500L, resumed.delayMs);
        assertTrue(watchdog.isRunning());
        assertFalse(watchdog.isPaused());

        // Backgrounded again with only 500ms left -> clamped to 1,000ms grace floor.
        now.addAndGet(6_000L);
        watchdog.pause();
        assertTrue(resumed.cancelled);
        assertEquals(1_000L, watchdog.remainingMs());

        watchdog.resume();
        assertEquals(3, scheduler.tasks.size());
        assertEquals(1_000L, scheduler.last().delayMs);
        assertEquals(0, timeouts.get());
    }

    @Test
    public void staleQueuedRunnableIsIgnoredAfterDisarmPauseOrRearm() {
        AtomicLong now = new AtomicLong(0L);
        FakeScheduler scheduler = new FakeScheduler();
        AtomicInteger timeouts = new AtomicInteger();

        VibeOtaWatchdog watchdog = new VibeOtaWatchdog(now::get, scheduler, timeouts::incrementAndGet);

        // Case 1: already-dequeued runnable runs after disarm().
        watchdog.arm(10_000L);
        Runnable staleAfterDisarm = scheduler.last().runnable;
        watchdog.disarm();
        staleAfterDisarm.run();
        assertEquals(0, timeouts.get());

        // Case 2: already-dequeued runnable runs after pause().
        watchdog.arm(10_000L);
        Runnable staleAfterPause = scheduler.last().runnable;
        now.addAndGet(2_000L);
        watchdog.pause();
        staleAfterPause.run();
        assertEquals(0, timeouts.get());
        assertEquals(8_000L, watchdog.remainingMs());

        // Case 3: already-dequeued runnable runs after arm() supersedes it.
        watchdog.resume();
        Runnable staleAfterRearm = scheduler.last().runnable;
        watchdog.arm(5_000L);
        ScheduledTask latest = scheduler.last();
        assertEquals(5_000L, latest.delayMs);
        staleAfterRearm.run();
        assertEquals(0, timeouts.get());
        assertTrue(watchdog.isRunning());

        // Current runnable still fires exactly once, and repeating it is ignored.
        latest.runnable.run();
        assertEquals(1, timeouts.get());
        latest.runnable.run();
        assertEquals(1, timeouts.get());
    }

    @Test
    public void nonPositiveTimeoutDisarmsWithoutSchedulingZeroMsTask() {
        AtomicLong now = new AtomicLong(0L);
        FakeScheduler scheduler = new FakeScheduler();
        AtomicInteger timeouts = new AtomicInteger();

        VibeOtaWatchdog watchdog = new VibeOtaWatchdog(now::get, scheduler, timeouts::incrementAndGet);
        watchdog.arm(10_000L);
        ScheduledTask first = scheduler.last();

        watchdog.arm(0L);
        assertTrue(first.cancelled);
        assertEquals(1, scheduler.tasks.size());
        assertFalse(watchdog.isRunning());
        assertEquals(0L, watchdog.remainingMs());

        watchdog.arm(-500L);
        assertEquals(1, scheduler.tasks.size());
        assertEquals(0, timeouts.get());
    }
}
