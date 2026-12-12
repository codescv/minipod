package dev.minipod.app;

import android.content.Context;
import java.io.File;
import java.io.FileOutputStream;
import java.io.PrintWriter;
import java.io.StringWriter;
import java.nio.charset.StandardCharsets;
import java.util.List;
import java.util.TimeZone;
import java.util.concurrent.atomic.AtomicBoolean;

/**
 * Crash-only persistence handler writing {@code <filesDir>/diag/last_crash.txt} ONLY when an
 * uncaught exception terminates the process. Strictly 0 bytes written during normal operation.
 */
final class CrashLogRecorder {

    static final int MAX_CRASH_BYTES = 32 * 1024;
    static final int TAIL_RING_ENTRIES = 40;
    private static final String DIAG_DIR = "diag";
    private static final String CRASH_FILE_NAME = "last_crash.txt";

    private static final AtomicBoolean INSTALLED = new AtomicBoolean(false);

    private CrashLogRecorder() {}

    static File crashFile(Context context) {
        return new File(new File(context.getFilesDir(), DIAG_DIR), CRASH_FILE_NAME);
    }

    /** Idempotently installs the uncaught exception handler without touching disk. */
    static void install(Context appContext, MiniPodDiagLog ringBuffer) {
        if (appContext == null || ringBuffer == null) return;
        if (!INSTALLED.compareAndSet(false, true)) return;

        final File targetFile = crashFile(appContext.getApplicationContext());
        final Thread.UncaughtExceptionHandler previous = Thread.getDefaultUncaughtExceptionHandler();

        Thread.setDefaultUncaughtExceptionHandler((thread, throwable) -> {
            try {
                writeCrashReport(
                    targetFile,
                    thread != null ? thread.getName() : "unknown",
                    throwable,
                    ringBuffer.snapshotTail(TAIL_RING_ENTRIES),
                    System.currentTimeMillis(),
                    TimeZone.getDefault()
                );
            } catch (Throwable ignored) {
                // Never mask the original crash.
            } finally {
                if (previous != null) {
                    previous.uncaughtException(thread, throwable);
                }
            }
        });
    }

    /** Pure-Java crash serializer testable on the JVM without triggering a fatal process crash. */
    static void writeCrashReport(
        File targetFile,
        String threadName,
        Throwable throwable,
        List<String> recentLines,
        long nowMs,
        TimeZone timeZone
    ) {
        if (targetFile == null) return;
        StringBuilder sb = new StringBuilder(2048);
        sb.append("Timestamp: ").append(MiniPodDiagLog.formatIsoTimestamp(nowMs, timeZone)).append('\n');
        sb.append("Thread: ").append(threadName == null ? "unknown" : threadName).append('\n');
        sb.append("Exception:\n");
        if (throwable != null) {
            StringWriter sw = new StringWriter();
            PrintWriter pw = new PrintWriter(sw);
            throwable.printStackTrace(pw);
            pw.flush();
            sb.append(sw.toString());
        } else {
            sb.append("<null throwable>\n");
        }
        if (recentLines != null && !recentLines.isEmpty()) {
            sb.append("\nRecent ring buffer:\n");
            for (String line : recentLines) {
                sb.append(line).append('\n');
            }
        }

        String redacted = DiagnosticLogRedactor.redact(sb.toString());
        String bounded = DiagnosticLogRedactor.truncatePrefixUtf8(redacted, MAX_CRASH_BYTES);

        File parent = targetFile.getParentFile();
        if (parent != null && !parent.isDirectory()) {
            //noinspection ResultOfMethodCallIgnored
            parent.mkdirs();
        }
        try (FileOutputStream fos = new FileOutputStream(targetFile, false)) {
            fos.write(bounded.getBytes(StandardCharsets.UTF_8));
            fos.flush();
        } catch (Throwable ignored) {
            // Best-effort crash write.
        }
    }
}
