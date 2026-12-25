package dev.minipod.app.ota;

/**
 * Deterministic, pure-Java startup watchdog state machine for unconfirmed OTA launches.
 *
 * <p>Decouples timeout accounting (arm, pause/resume across {@code onStop}/{@code onStart},
 * disarm, and stale-callback token rejection) from Android's {@code Handler}/{@code SystemClock}
 * so the full lifecycle is JVM unit-testable and API 24+ compatible.
 */
public final class VibeOtaWatchdog {
    public static final long DEFAULT_MIN_RESUME_DELAY_MS = 1_000L;

    public interface Clock {
        long elapsedRealtimeMs();
    }

    public interface Scheduler {
        void postDelayed(Runnable runnable, long delayMs);
        void removeCallbacks(Runnable runnable);
    }

    private final Clock clock;
    private final Scheduler scheduler;
    private final Runnable onTimeout;
    private final long minResumeDelayMs;

    private final Object lock = new Object();
    private long generation = 0L;
    private long remainingMs = 0L;
    private long armedAtMs = 0L;
    private boolean running = false;
    private boolean paused = false;
    private Runnable activeRunnable = null;

    public VibeOtaWatchdog(Clock clock, Scheduler scheduler, Runnable onTimeout) {
        this(clock, scheduler, onTimeout, DEFAULT_MIN_RESUME_DELAY_MS);
    }

    public VibeOtaWatchdog(Clock clock, Scheduler scheduler, Runnable onTimeout, long minResumeDelayMs) {
        if (clock == null) throw new IllegalArgumentException("clock is required");
        if (scheduler == null) throw new IllegalArgumentException("scheduler is required");
        if (onTimeout == null) throw new IllegalArgumentException("onTimeout is required");
        this.clock = clock;
        this.scheduler = scheduler;
        this.onTimeout = onTimeout;
        this.minResumeDelayMs = Math.max(1L, minResumeDelayMs);
    }

    /**
     * Arms (or re-arms) the watchdog for {@code timeoutMs}. Cancels any previously scheduled
     * runnable and invalidates its token so a stale queued callback cannot fire.
     * Passing {@code timeoutMs <= 0} disarms the watchdog.
     */
    public void arm(long timeoutMs) {
        synchronized (lock) {
            if (activeRunnable != null) {
                scheduler.removeCallbacks(activeRunnable);
                activeRunnable = null;
            }
            generation++;
            if (timeoutMs <= 0L) {
                remainingMs = 0L;
                armedAtMs = 0L;
                running = false;
                paused = false;
                return;
            }
            remainingMs = timeoutMs;
            armedAtMs = clock.elapsedRealtimeMs();
            running = true;
            paused = false;
            final long token = generation;
            Runnable task = () -> handleTimeout(token);
            activeRunnable = task;
            scheduler.postDelayed(task, timeoutMs);
        }
    }

    /**
     * Pauses a running watchdog (e.g. {@code Activity.onStop()}), preserving remaining timeout
     * budget with a floor of {@code min(minResumeDelayMs, priorRemainingMs)}.
     * No-op when not currently running.
     */
    public void pause() {
        synchronized (lock) {
            if (!running) {
                return;
            }
            if (activeRunnable != null) {
                scheduler.removeCallbacks(activeRunnable);
                activeRunnable = null;
            }
            generation++;
            long elapsed = Math.max(0L, clock.elapsedRealtimeMs() - armedAtMs);
            long floor = Math.min(minResumeDelayMs, remainingMs);
            remainingMs = Math.max(floor, remainingMs - elapsed);
            armedAtMs = 0L;
            running = false;
            paused = remainingMs > 0L;
        }
    }

    /**
     * Resumes a paused watchdog (e.g. {@code Activity.onStart()}) for its remaining timeout budget.
     * No-op when already running or disarmed.
     */
    public void resume() {
        synchronized (lock) {
            if (!paused || running || remainingMs <= 0L) {
                return;
            }
            generation++;
            long delayMs = remainingMs;
            armedAtMs = clock.elapsedRealtimeMs();
            running = true;
            paused = false;
            final long token = generation;
            Runnable task = () -> handleTimeout(token);
            activeRunnable = task;
            scheduler.postDelayed(task, delayMs);
        }
    }

    /**
     * Disarms the watchdog permanently (until the next {@link #arm(long)}), cancelling any pending
     * runnable and clearing remaining budget.
     */
    public void disarm() {
        synchronized (lock) {
            if (activeRunnable != null) {
                scheduler.removeCallbacks(activeRunnable);
                activeRunnable = null;
            }
            generation++;
            remainingMs = 0L;
            armedAtMs = 0L;
            running = false;
            paused = false;
        }
    }

    /** Returns the current remaining timeout budget in milliseconds (0 when disarmed). */
    public long remainingMs() {
        synchronized (lock) {
            if (!running) {
                return remainingMs;
            }
            long elapsed = Math.max(0L, clock.elapsedRealtimeMs() - armedAtMs);
            return Math.max(0L, remainingMs - elapsed);
        }
    }

    public boolean isRunning() {
        synchronized (lock) {
            return running;
        }
    }

    public boolean isPaused() {
        synchronized (lock) {
            return paused;
        }
    }

    private void handleTimeout(long token) {
        synchronized (lock) {
            if (!running || token != generation) {
                return;
            }
            activeRunnable = null;
            generation++;
            remainingMs = 0L;
            armedAtMs = 0L;
            running = false;
            paused = false;
        }
        onTimeout.run();
    }
}
