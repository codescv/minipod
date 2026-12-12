package dev.minipod.app;

import java.util.List;

/**
 * Pure-JVM abstraction for reading recent process-scoped Android logcat lines so unit tests never
 * invoke {@code Runtime.exec}.
 */
interface ProcessLogcatReader {
    long DEFAULT_WINDOW_MS = 600_000L;
    int DEFAULT_MAX_LINES = 500;
    long DEFAULT_TIMEOUT_MS = 2_000L;
    int DEFAULT_MAX_BYTES = 64 * 1024;

    List<String> readRecent(int pid, long windowMs, int maxLines, long timeoutMs);
}
