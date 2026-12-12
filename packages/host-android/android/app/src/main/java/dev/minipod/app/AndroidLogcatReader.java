package dev.minipod.app;

import java.io.BufferedReader;
import java.io.IOException;
import java.io.InputStreamReader;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Calendar;
import java.util.Collections;
import java.util.GregorianCalendar;
import java.util.List;
import java.util.Locale;
import java.util.TimeZone;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * Deadlock-free production {@link ProcessLogcatReader}.
 *
 * <p>Drains {@code process.getInputStream()} continuously on the worker thread BEFORE calling
 * {@code process.waitFor(...)}, guarded by a separate watchdog thread that calls
 * {@code process.destroyForcibly()} after {@code timeoutMs}. Parses {@code threadtime} timestamps
 * with Jan-1 year rollover, keeps stack-trace continuation lines following kept entries, redacts
 * secrets, and caps output at 64 KiB UTF-8.
 */
final class AndroidLogcatReader implements ProcessLogcatReader {

    interface ProcessStarter {
        Process start(List<String> command) throws IOException;
    }

    private static final long ONE_DAY_MS = 86_400_000L;

    private static final Pattern THREADTIME_TS =
        Pattern.compile("^(\\d{2})-(\\d{2})\\s+(\\d{2}):(\\d{2}):(\\d{2})\\.(\\d{3})\\b");

    private static final AndroidLogcatReader SHARED = new AndroidLogcatReader(
        cmd -> new ProcessBuilder(cmd).redirectErrorStream(true).start(),
        System::currentTimeMillis,
        TimeZone.getDefault()
    );

    private final ProcessStarter starter;
    private final MiniPodDiagLog.Clock clock;
    private final TimeZone timeZone;

    AndroidLogcatReader(ProcessStarter starter, MiniPodDiagLog.Clock clock, TimeZone timeZone) {
        this.starter = starter;
        this.clock = clock;
        this.timeZone = timeZone;
    }

    static AndroidLogcatReader shared() {
        return SHARED;
    }

    @Override
    public List<String> readRecent(int pid, long windowMs, int maxLines, long timeoutMs) {
        int clampedLines = Math.max(1, maxLines);
        long clampedTimeout = Math.max(50L, timeoutMs);
        List<String> cmd = new ArrayList<>(7);
        cmd.add("logcat");
        cmd.add("-d");
        cmd.add("-v");
        cmd.add("threadtime");
        cmd.add("--pid=" + pid);
        cmd.add("-t");
        cmd.add(String.valueOf(clampedLines));

        Process process = null;
        final AtomicBoolean finished = new AtomicBoolean(false);
        Thread watchdog = null;
        List<String> rawLines = new ArrayList<>();

        try {
            process = starter.start(cmd);
            final Process proc = process;
            watchdog = new Thread(() -> {
                try {
                    Thread.sleep(clampedTimeout);
                    if (!finished.get()) {
                        proc.destroyForcibly();
                    }
                } catch (InterruptedException ignored) {
                    // Normal cancellation once drain finishes.
                }
            }, "minipod-logcat-watchdog");
            watchdog.setDaemon(true);
            watchdog.start();

            try (BufferedReader reader = new BufferedReader(
                new InputStreamReader(process.getInputStream(), StandardCharsets.UTF_8)
            )) {
                String line;
                int maxRead = clampedLines * 4 + 200;
                while ((line = reader.readLine()) != null) {
                    rawLines.add(line);
                    if (rawLines.size() > maxRead) {
                        rawLines.remove(0);
                    }
                }
            }

            try {
                process.waitFor(200L, TimeUnit.MILLISECONDS);
            } catch (InterruptedException e) {
                Thread.currentThread().interrupt();
            }
        } catch (Throwable ignored) {
            // Degrade gracefully when logcat is unavailable or timed out.
        } finally {
            finished.set(true);
            if (watchdog != null) {
                watchdog.interrupt();
            }
            if (process != null) {
                try {
                    process.getInputStream().close();
                } catch (Throwable ignored) {
                    // ignore
                }
                try {
                    process.getErrorStream().close();
                } catch (Throwable ignored) {
                    // ignore
                }
                try {
                    process.getOutputStream().close();
                } catch (Throwable ignored) {
                    // ignore
                }
                process.destroyForcibly();
            }
        }

        if (rawLines.isEmpty()) {
            return Collections.emptyList();
        }
        return filterAndRedactThreadtimeLines(
            rawLines,
            clock.nowMs(),
            windowMs,
            DEFAULT_MAX_BYTES,
            timeZone
        );
    }

    /**
     * Pure-Java filter & redactor for {@code logcat -v threadtime} lines with Jan-1 year rollover,
     * stack-trace continuation preservation, and newest-preserving UTF-8 byte cap.
     */
    static List<String> filterAndRedactThreadtimeLines(
        List<String> rawLines,
        long nowMs,
        long windowMs,
        int maxBytes,
        TimeZone tz
    ) {
        if (rawLines == null || rawLines.isEmpty() || maxBytes <= 0) {
            return Collections.emptyList();
        }
        TimeZone zone = tz != null ? tz : TimeZone.getDefault();
        GregorianCalendar nowCal = new GregorianCalendar(zone, Locale.US);
        nowCal.setTimeInMillis(nowMs);
        int currentYear = nowCal.get(Calendar.YEAR);
        long cutoffMs = nowMs - Math.max(0L, windowMs);

        List<String> kept = new ArrayList<>();
        boolean lastKept = false;

        for (String raw : rawLines) {
            if (raw == null) continue;
            if (raw.startsWith("--------- beginning of ")) {
                lastKept = false;
                continue;
            }
            Matcher m = THREADTIME_TS.matcher(raw);
            if (m.find()) {
                long tsMs = parseThreadtimeEpochMs(
                    currentYear,
                    Integer.parseInt(m.group(1)),
                    Integer.parseInt(m.group(2)),
                    Integer.parseInt(m.group(3)),
                    Integer.parseInt(m.group(4)),
                    Integer.parseInt(m.group(5)),
                    Integer.parseInt(m.group(6)),
                    nowMs,
                    zone
                );
                if (tsMs >= cutoffMs && tsMs <= nowMs + ONE_DAY_MS) {
                    kept.add(DiagnosticLogRedactor.redact(raw));
                    lastKept = true;
                } else {
                    lastKept = false;
                }
            } else if (lastKept) {
                kept.add(DiagnosticLogRedactor.redact(raw));
            }
        }

        if (kept.isEmpty()) return Collections.emptyList();

        // Enforce newest-preserving UTF-8 byte cap.
        List<String> tail = new ArrayList<>();
        int usedBytes = 0;
        for (int i = kept.size() - 1; i >= 0; i--) {
            String line = kept.get(i);
            int bytes = line.getBytes(StandardCharsets.UTF_8).length + (tail.isEmpty() ? 0 : 1);
            if (usedBytes + bytes <= maxBytes) {
                tail.add(line);
                usedBytes += bytes;
            } else {
                break;
            }
        }
        Collections.reverse(tail);
        return tail;
    }

    private static long parseThreadtimeEpochMs(
        int currentYear,
        int month,
        int day,
        int hour,
        int minute,
        int second,
        int millis,
        long nowMs,
        TimeZone tz
    ) {
        long candidate = toEpochMs(currentYear, month, day, hour, minute, second, millis, tz);
        if (candidate - nowMs > ONE_DAY_MS) {
            candidate = toEpochMs(currentYear - 1, month, day, hour, minute, second, millis, tz);
        }
        return candidate;
    }

    private static long toEpochMs(
        int year,
        int month,
        int day,
        int hour,
        int minute,
        int second,
        int millis,
        TimeZone tz
    ) {
        GregorianCalendar cal = new GregorianCalendar(tz, Locale.US);
        cal.clear();
        cal.set(year, month - 1, day, hour, minute, second);
        cal.set(Calendar.MILLISECOND, millis);
        return cal.getTimeInMillis();
    }
}
