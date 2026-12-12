package dev.minipod.app;

import java.io.File;
import java.io.FileInputStream;
import java.nio.charset.StandardCharsets;
import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.Calendar;
import java.util.Collections;
import java.util.GregorianCalendar;
import java.util.List;
import java.util.Locale;
import java.util.TimeZone;

/**
 * Pure-Java thread-safe in-memory diagnostic ring buffer & 10-min feedback report exporter.
 *
 * <p>Guarantees strictly 0 bytes written to disk during normal use ({@link #record}). Enforces
 * {@code maxEntries = 2000}, {@code maxBytes = 256 KiB} UTF-8, redaction before 4000-char line
 * truncation, local ISO-8601 timestamps with explicit numeric UTC offset, and a 192 KiB total
 * UTF-8 export budget with newest-preserving newline-boundary truncation.
 */
final class MiniPodDiagLog {

    interface Clock {
        long nowMs();
    }

    static final int DEFAULT_MAX_ENTRIES = 2000;
    static final int DEFAULT_MAX_BYTES = 256 * 1024;
    static final int MAX_MESSAGE_CHARS = 4000;
    static final long DEFAULT_WINDOW_MS = 600_000L;
    static final long CRASH_MAX_AGE_MS = 30L * 60_000L;
    static final long CRASH_STALE_DELETE_MS = 24L * 60L * 60_000L;

    static final int MAX_EXPORT_BYTES = 192 * 1024;
    static final int MAX_CRASH_SECTION_BYTES = 32 * 1024;
    static final int MAX_APP_RING_BYTES = 112 * 1024;
    static final int MAX_WEB_RING_BYTES = 48 * 1024;
    static final int MAX_SYSTEM_LOG_BYTES = 64 * 1024;

    private static final MiniPodDiagLog SHARED = new MiniPodDiagLog(
        DEFAULT_MAX_ENTRIES,
        DEFAULT_MAX_BYTES,
        System::currentTimeMillis,
        TimeZone.getDefault()
    );

    static final class Entry {
        final long epochMs;
        final String line;
        final int utf8Bytes;

        Entry(long epochMs, String line, int utf8Bytes) {
            this.epochMs = epochMs;
            this.line = line;
            this.utf8Bytes = utf8Bytes;
        }
    }

    static final class ExportOptions {
        String appDisplayName = "Podcasts";
        String projectAlias = "minipod";
        String subject = "";
        String userTitle = "";
        String userDescription = "";
        String appVersion = "";
        long versionCode = 0L;
        String osInfo = "";
        String deviceInfo = "";
        String locale = "";
        long uptimeMs = 0L;
        String stateSummary = "";
        File crashFile = null;
        String webLogText = null;
        List<String> logcatLines = Collections.emptyList();
        long windowMs = DEFAULT_WINDOW_MS;
    }

    private final Object lock = new Object();
    private final ArrayDeque<Entry> entries = new ArrayDeque<>();
    private final int maxEntries;
    private final int maxBytes;
    private final Clock clock;
    private final TimeZone timeZone;
    private int totalBytes = 0;
    private long droppedCount = 0L;

    MiniPodDiagLog(int maxEntries, int maxBytes, Clock clock, TimeZone timeZone) {
        this.maxEntries = Math.max(1, maxEntries);
        this.maxBytes = Math.max(1024, maxBytes);
        this.clock = clock;
        this.timeZone = timeZone != null ? timeZone : TimeZone.getDefault();
    }

    static MiniPodDiagLog shared() {
        return SHARED;
    }

    /** Records a redacted breadcrumb in memory only (0 disk I/O). */
    void record(String tag, String message) {
        recordAt(tag, message, clock.nowMs());
    }

    void recordAt(String tag, String message, long epochMs) {
        String safeTag = sanitizeTag(tag);
        String redacted = DiagnosticLogRedactor.redact(message == null ? "" : message);
        String collapsed = collapseNewlines(redacted);
        String bounded = DiagnosticLogRedactor.truncateCharsSafe(collapsed, MAX_MESSAGE_CHARS);
        String line = formatIsoTimestamp(epochMs, timeZone) + " [" + safeTag + "] " + bounded;
        int lineBytes = utf8Length(line) + 1;

        synchronized (lock) {
            entries.addLast(new Entry(epochMs, line, lineBytes));
            totalBytes += lineBytes;
            while (entries.size() > maxEntries || (totalBytes > maxBytes && entries.size() > 1)) {
                Entry oldest = entries.pollFirst();
                if (oldest != null) {
                    totalBytes -= oldest.utf8Bytes;
                    droppedCount++;
                }
            }
        }
    }

    int entryCount() {
        synchronized (lock) {
            return entries.size();
        }
    }

    int totalBytes() {
        synchronized (lock) {
            return totalBytes;
        }
    }

    long droppedCount() {
        synchronized (lock) {
            return droppedCount;
        }
    }

    void clear() {
        synchronized (lock) {
            entries.clear();
            totalBytes = 0;
            droppedCount = 0L;
        }
    }

    /** Returns up to {@code maxCount} newest formatted lines (for crash handler snapshots). */
    List<String> snapshotTail(int maxCount) {
        if (maxCount <= 0) return Collections.emptyList();
        synchronized (lock) {
            int size = entries.size();
            if (size == 0) return Collections.emptyList();
            int skip = Math.max(0, size - maxCount);
            List<String> out = new ArrayList<>(Math.min(size, maxCount));
            int i = 0;
            for (Entry e : entries) {
                if (i++ >= skip) {
                    out.add(e.line);
                }
            }
            return out;
        }
    }

    /** Returns formatted lines with {@code epochMs >= nowMs - windowMs}. */
    List<String> snapshotRecent(long windowMs, long nowMs) {
        long cutoff = nowMs - Math.max(0L, windowMs);
        synchronized (lock) {
            List<String> out = new ArrayList<>();
            for (Entry e : entries) {
                if (e.epochMs >= cutoff) {
                    out.add(e.line);
                }
            }
            return out;
        }
    }

    /** Builds the self-contained <= 192 KiB UTF-8 diagnostic log attachment payload. */
    String buildExport(ExportOptions opts) {
        return buildExport(opts, clock.nowMs());
    }

    String buildExport(ExportOptions opts, long nowMs) {
        ExportOptions o = opts != null ? opts : new ExportOptions();
        int currentEntries;
        long currentDropped;
        List<String> appLines;
        long cutoff = nowMs - Math.max(0L, o.windowMs);
        synchronized (lock) {
            currentEntries = entries.size();
            currentDropped = droppedCount;
            appLines = new ArrayList<>();
            for (Entry e : entries) {
                if (e.epochMs >= cutoff) {
                    appLines.add(e.line);
                }
            }
        }

        // 1. Header & User Report (always preserved)
        StringBuilder header = new StringBuilder(512);
        header.append("# ").append(nonEmpty(o.appDisplayName, "Podcasts")).append(" Diagnostic Log\n");
        String safeSubject = collapseNewlines(DiagnosticLogRedactor.redact(o.subject == null ? "" : o.subject));
        if (!safeSubject.isEmpty()) {
            header.append("Subject: ").append(safeSubject).append('\n');
        }
        header.append("Project: ").append(nonEmpty(o.projectAlias, "minipod")).append('\n');
        String safeTitle = collapseNewlines(DiagnosticLogRedactor.redact(o.userTitle == null ? "" : o.userTitle)).trim();
        if (!safeTitle.isEmpty()) {
            header.append("User Title: ").append(safeTitle).append('\n');
        }
        String safeDesc = DiagnosticLogRedactor.redact(o.userDescription == null ? "" : o.userDescription.trim());
        if (!safeDesc.isEmpty()) {
            header.append("User Description:\n")
                .append(DiagnosticLogRedactor.truncatePrefixUtf8(safeDesc, 2048))
                .append('\n');
        }
        header.append("# generated: ").append(formatIsoTimestamp(nowMs, timeZone)).append('\n');
        header.append("# app: ").append(nonEmpty(o.appDisplayName, "Podcasts"));
        if (o.appVersion != null && !o.appVersion.trim().isEmpty()) {
            header.append(' ').append(o.appVersion.trim());
        }
        if (o.versionCode > 0) {
            header.append(" (build ").append(o.versionCode).append(')');
        }
        header.append('\n');
        if (o.osInfo != null && !o.osInfo.isEmpty()) {
            header.append("# os: ").append(o.osInfo).append('\n');
        }
        if (o.deviceInfo != null && !o.deviceInfo.isEmpty()) {
            header.append("# device: ").append(o.deviceInfo).append('\n');
        }
        if (o.locale != null && !o.locale.isEmpty()) {
            header.append("# locale: ").append(o.locale).append('\n');
        }
        header.append("# uptime: ").append(Math.max(0L, o.uptimeMs / 1000L)).append("s\n");
        header.append("# window: 10m\n");
        header.append("# ring: entries=").append(currentEntries)
            .append(" dropped=").append(currentDropped).append('\n');
        if (o.stateSummary != null && !o.stateSummary.trim().isEmpty()) {
            header.append("# state: ")
                .append(collapseNewlines(DiagnosticLogRedactor.redact(o.stateSummary.trim())))
                .append('\n');
        }

        String headerStr = header.toString();
        int remaining = MAX_EXPORT_BYTES - utf8Length(headerStr);

        // 2. [PREVIOUS CRASH] (up to 32 KiB, included ONLY when mtime <= 30 min)
        String crashSection = "";
        String crashBody = readRecentCrash(o.crashFile, nowMs);
        if (!crashBody.isEmpty() && remaining > 64) {
            String sectionTitle = "\n[PREVIOUS CRASH]\n";
            int crashBudget = Math.min(MAX_CRASH_SECTION_BYTES, Math.max(0, remaining - utf8Length(sectionTitle)));
            if (crashBudget > 0) {
                String trimmedCrash = DiagnosticLogRedactor.truncatePrefixUtf8(crashBody, crashBudget);
                crashSection = sectionTitle + trimmedCrash + (trimmedCrash.endsWith("\n") ? "" : "\n");
                remaining -= utf8Length(crashSection);
            }
        }

        // 3. [APP RING BUFFER — last 10m] (priority budget up to 112 KiB)
        String appSection = formatLogSection(
            "\n[APP RING BUFFER \u2014 last 10m]\n",
            joinLines(appLines),
            Math.min(MAX_APP_RING_BYTES, Math.max(0, remaining))
        );
        remaining -= utf8Length(appSection);

        // 4. [WEB / JS RING BUFFER — last 10m] (up to 48 KiB, re-redacted natively)
        String webRedacted = o.webLogText == null || o.webLogText.trim().isEmpty()
            ? ""
            : DiagnosticLogRedactor.redact(o.webLogText.trim());
        String webSection = formatLogSection(
            "\n[WEB / JS RING BUFFER \u2014 last 10m]\n",
            webRedacted,
            Math.min(MAX_WEB_RING_BYTES, Math.max(0, remaining))
        );
        remaining -= utf8Length(webSection);

        // 5. [SYSTEM LOG — last 10m] (remaining budget, max 64 KiB)
        String sysJoined = joinLines(o.logcatLines);
        String sysSection = formatLogSection(
            "\n[SYSTEM LOG \u2014 last 10m]\n",
            sysJoined,
            Math.min(MAX_SYSTEM_LOG_BYTES, Math.max(0, remaining))
        );

        String combined = headerStr + crashSection + appSection + webSection + sysSection;
        if (utf8Length(combined) > MAX_EXPORT_BYTES) {
            combined = DiagnosticLogRedactor.truncatePrefixUtf8(combined, MAX_EXPORT_BYTES);
        }
        return combined;
    }

    /** Formats {@code <appSlug>-android-diag-YYYYMMDD-HHmmss.txt}. */
    static String buildAttachmentFileName(String appSlug, long epochMs, TimeZone tz) {
        GregorianCalendar cal = new GregorianCalendar(tz != null ? tz : TimeZone.getDefault(), Locale.US);
        cal.setTimeInMillis(epochMs);
        return String.format(
            Locale.US,
            "%s-android-diag-%04d%02d%02d-%02d%02d%02d.txt",
            appSlug,
            cal.get(Calendar.YEAR),
            cal.get(Calendar.MONTH) + 1,
            cal.get(Calendar.DAY_OF_MONTH),
            cal.get(Calendar.HOUR_OF_DAY),
            cal.get(Calendar.MINUTE),
            cal.get(Calendar.SECOND)
        );
    }

    /** Formats {@code YYYY-MM-DDTHH:mm:ss.SSS±HH:MM} (explicit local UTC offset, never {@code Z}). */
    static String formatIsoTimestamp(long epochMs, TimeZone tz) {
        TimeZone zone = tz != null ? tz : TimeZone.getDefault();
        GregorianCalendar cal = new GregorianCalendar(zone, Locale.US);
        cal.setTimeInMillis(epochMs);
        int offsetMs = zone.getOffset(epochMs);
        char sign = offsetMs >= 0 ? '+' : '-';
        int absMin = Math.abs(offsetMs) / 60_000;
        int offH = absMin / 60;
        int offM = absMin % 60;
        return String.format(
            Locale.US,
            "%04d-%02d-%02dT%02d:%02d:%02d.%03d%c%02d:%02d",
            cal.get(Calendar.YEAR),
            cal.get(Calendar.MONTH) + 1,
            cal.get(Calendar.DAY_OF_MONTH),
            cal.get(Calendar.HOUR_OF_DAY),
            cal.get(Calendar.MINUTE),
            cal.get(Calendar.SECOND),
            cal.get(Calendar.MILLISECOND),
            sign,
            offH,
            offM
        );
    }

    /** Newest-preserving UTF-8 truncation at clean newline boundaries with marker. */
    static String truncateNewestLinesUtf8(String text, int maxBytes) {
        if (text == null || text.isEmpty() || maxBytes <= 0) return "";
        int total = utf8Length(text);
        if (total <= maxBytes) return text;

        String[] lines = text.split("\n", -1);
        List<String> kept = new ArrayList<>();
        int keptBytes = 0;

        for (int i = lines.length - 1; i >= 0; i--) {
            String line = lines[i];
            int lineBytes = utf8Length(line) + (kept.isEmpty() ? 0 : 1);
            int droppedEst = Math.max(1, total - (keptBytes + lineBytes));
            String marker = "# \u2026 truncated " + droppedEst + " earlier bytes \u2026\n";
            int markerBytes = utf8Length(marker);
            if (keptBytes + lineBytes + markerBytes <= maxBytes) {
                kept.add(line);
                keptBytes += lineBytes;
            } else {
                break;
            }
        }

        if (kept.isEmpty()) {
            String newest = lines[lines.length - 1];
            String marker = "# \u2026 truncated " + total + " earlier bytes \u2026\n";
            int budget = Math.max(0, maxBytes - utf8Length(marker));
            if (budget <= 0) return "";
            String suffix = truncateSuffixUtf8(newest, budget);
            int dropped = Math.max(1, total - utf8Length(suffix));
            return "# \u2026 truncated " + dropped + " earlier bytes \u2026\n" + suffix;
        }

        Collections.reverse(kept);
        String body = joinLines(kept);
        int dropped = Math.max(1, total - utf8Length(body));
        String marker = "# \u2026 truncated " + dropped + " earlier bytes \u2026\n";
        if (utf8Length(marker) + utf8Length(body) > maxBytes && kept.size() > 1) {
            kept.remove(0);
            body = joinLines(kept);
            dropped = Math.max(1, total - utf8Length(body));
            marker = "# \u2026 truncated " + dropped + " earlier bytes \u2026\n";
        }
        return marker + body;
    }

    private static String truncateSuffixUtf8(String text, int maxBytes) {
        byte[] all = text.getBytes(StandardCharsets.UTF_8);
        if (all.length <= maxBytes) return text;
        int start = all.length - maxBytes;
        while (start < all.length && (all[start] & 0xC0) == 0x80) {
            start++;
        }
        return new String(all, start, all.length - start, StandardCharsets.UTF_8);
    }

    private static String formatLogSection(String title, String body, int maxSectionBytes) {
        if (body == null || body.isEmpty()) return "";
        int overhead = utf8Length(title) + 1;
        if (maxSectionBytes <= overhead) return "";
        String truncated = truncateNewestLinesUtf8(body, maxSectionBytes - overhead);
        if (truncated.isEmpty()) return "";
        return title + truncated + (truncated.endsWith("\n") ? "" : "\n");
    }

    private static String readRecentCrash(File crashFile, long nowMs) {
        if (crashFile == null || !crashFile.isFile()) return "";
        long ageMs = nowMs - crashFile.lastModified();
        if (ageMs > CRASH_STALE_DELETE_MS) {
            //noinspection ResultOfMethodCallIgnored
            crashFile.delete();
            return "";
        }
        if (ageMs > CRASH_MAX_AGE_MS) {
            return "";
        }
        try (FileInputStream fis = new FileInputStream(crashFile)) {
            int maxRead = MAX_CRASH_SECTION_BYTES + 1024;
            byte[] buf = new byte[Math.min(maxRead, (int) Math.max(0L, Math.min(crashFile.length(), maxRead)))];
            int total = 0;
            int n;
            while (total < buf.length && (n = fis.read(buf, total, buf.length - total)) > 0) {
                total += n;
            }
            if (total <= 0) return "";
            String raw = new String(buf, 0, total, StandardCharsets.UTF_8).trim();
            return DiagnosticLogRedactor.redact(raw);
        } catch (Throwable ignored) {
            return "";
        }
    }

    private static String sanitizeTag(String tag) {
        if (tag == null) return "APP";
        String cleaned = tag.trim().toUpperCase(Locale.ROOT).replaceAll("[^A-Z0-9_-]", "");
        return cleaned.isEmpty() ? "APP" : cleaned;
    }

    private static String collapseNewlines(String value) {
        if (value == null) return "";
        return value.replace("\r\n", "\\n").replace("\r", "\\n").replace("\n", "\\n");
    }

    private static String joinLines(List<String> lines) {
        if (lines == null || lines.isEmpty()) return "";
        StringBuilder sb = new StringBuilder();
        for (int i = 0; i < lines.size(); i++) {
            if (i > 0) sb.append('\n');
            sb.append(lines.get(i));
        }
        return sb.toString();
    }

    private static String nonEmpty(String value, String fallback) {
        return value == null || value.trim().isEmpty() ? fallback : value.trim();
    }

    static int utf8Length(String text) {
        return text == null ? 0 : text.getBytes(StandardCharsets.UTF_8).length;
    }
}
