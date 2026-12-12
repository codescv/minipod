package dev.minipod.app;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import java.io.File;
import java.io.FileOutputStream;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.util.Arrays;
import java.util.Collections;
import java.util.List;
import java.util.TimeZone;
import org.junit.Test;

public class MiniPodDiagLogTest {

    @Test
    public void ringBuffer_boundsEntriesAndBytesAndRedactsBeforeTruncating() {
        final long[] now = { 1_760_000_000_000L };
        MiniPodDiagLog log = new MiniPodDiagLog(
            MiniPodDiagLog.DEFAULT_MAX_ENTRIES,
            MiniPodDiagLog.DEFAULT_MAX_BYTES,
            () -> now[0],
            TimeZone.getTimeZone("Asia/Tokyo")
        );

        for (int i = 0; i < 5000; i++) {
            now[0] += 10L;
            log.record("PLAYBACK", "entry-" + i + " " + repeat('a', 140));
        }

        assertTrue("entries <= 2000", log.entryCount() <= MiniPodDiagLog.DEFAULT_MAX_ENTRIES);
        assertTrue("bytes <= 256 KiB", log.totalBytes() <= MiniPodDiagLog.DEFAULT_MAX_BYTES);
        assertTrue("dropped > 0", log.droppedCount() > 0);

        List<String> recent = log.snapshotRecent(600_000L, now[0]);
        assertFalse(recent.isEmpty());
        String last = recent.get(recent.size() - 1);
        assertTrue("contains newest entry", last.contains("entry-4999 "));
        assertTrue("local +09:00 offset, never Z", last.matches("^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}\\.\\d{3}\\+09:00 \\[PLAYBACK\\].*"));
        assertFalse(last.contains("Z ["));

        // Redact BEFORE truncating at 4000 chars so secret near tail is never leaked.
        String longMsg = repeat('x', 3995) + " password=NeverLeakThis999";
        log.record("http err!", "line1\nline2 " + longMsg);
        List<String> tail = log.snapshotTail(1);
        assertTrue(tail.get(0).contains("[HTTPERR]"));
        assertTrue(tail.get(0).contains("line1\\nline2"));
        assertFalse(tail.get(0).contains("NeverLeakThis999"));

        // B1 regression: secrets at the start of subsequent lines in multi-line messages must be redacted.
        String multi = "err\npassword=nlPw123\napi_key=nlApiKey99\nBearer abcdefghijkl\nBasic dXNlcjpwYXNzMTIz"
            + "\ntoken=nlTok12345\nhttps://u:pwSecret@dav.example.org/sync\nAIzaSyAbCdEfGhIjKlMnOpQrStUvWxYz1234";
        log.record("MULTI", multi);
        String multiLine = log.snapshotTail(1).get(0);
        assertTrue(multiLine.contains("password=<redacted>"));
        assertTrue(multiLine.contains("api_key=<redacted>"));
        assertTrue(multiLine.contains("Bearer <redacted>"));
        assertTrue(multiLine.contains("Basic <redacted>"));
        assertTrue(multiLine.contains("token=nlTo\u2026"));
        assertTrue(multiLine.contains("https://u:<redacted>@dav.example.org/sync"));
        assertFalse(multiLine.contains("nlPw123"));
        assertFalse(multiLine.contains("nlApiKey99"));
        assertFalse(multiLine.contains("abcdefghijkl"));
        assertFalse(multiLine.contains("dXNlcjpwYXNzMTIz"));
        assertFalse(multiLine.contains("nlTok12345"));
        assertFalse(multiLine.contains("pwSecret"));
        assertFalse(multiLine.contains("AIzaSy"));
    }

    @Test
    public void buildExport_filtersTenMinWindowEnforces192KiBCapAndHandlesCrashAge() throws Exception {
        long nowMs = 1_760_001_000_000L;
        MiniPodDiagLog log = new MiniPodDiagLog(2000, 256 * 1024, () -> nowMs, TimeZone.getTimeZone("UTC"));

        log.recordAt("OLD", "stale-event-11m", nowMs - 660_000L);
        log.recordAt("APP", "recent-event-5m", nowMs - 300_000L);
        for (int i = 0; i < 600; i++) {
            log.recordAt("DOWNLOAD", "chunk-" + i + " " + repeat('d', 300), nowMs - 10_000L + i);
        }

        File tmpDir = Files.createTempDirectory("minipod-diag-test").toFile();
        File crashFile = new File(tmpDir, "last_crash.txt");
        try (FileOutputStream fos = new FileOutputStream(crashFile)) {
            fos.write("Exception: NullPointerException password=crashSecret99\n".getBytes(StandardCharsets.UTF_8));
        }
        // Crash 10 minutes ago -> MUST be included and re-redacted
        assertTrue(crashFile.setLastModified(nowMs - 10L * 60_000L));

        MiniPodDiagLog.ExportOptions opts = new MiniPodDiagLog.ExportOptions();
        opts.subject = "minipod: [v0.1.43] Playback stall";
        opts.userTitle = "Playback stall";
        opts.userDescription = "Audio stalled after seeking token=abcd9876";
        opts.appVersion = "0.1.43";
        opts.versionCode = 44;
        opts.osInfo = "Android 15 (API 35)";
        opts.deviceInfo = "Google Pixel 9";
        opts.locale = "en-US";
        opts.uptimeMs = 120_000L;
        opts.crashFile = crashFile;
        opts.webLogText = "2026-01-01T00:00:00.000+00:00 [JS_ERR] web fail api_key=webSecret123\n" + repeat("w", 60_000);
        opts.logcatLines = Arrays.asList("01-01 00:00:00.000  100  100 E MiniPod : logcat line");

        String report = log.buildExport(opts, nowMs);
        int utf8Bytes = report.getBytes(StandardCharsets.UTF_8).length;
        assertTrue("export <= 192 KiB, was " + utf8Bytes, utf8Bytes <= MiniPodDiagLog.MAX_EXPORT_BYTES);
        assertTrue(report.contains("# Podcasts Diagnostic Log"));
        assertTrue(report.contains("Subject: minipod: [v0.1.43] Playback stall"));
        assertTrue(report.contains("Project: minipod"));
        assertTrue(report.contains("token=abcd\u2026"));
        assertFalse(report.contains("abcd9876"));
        assertTrue(report.contains("[PREVIOUS CRASH]"));
        assertTrue(report.contains("password=<redacted>"));
        assertFalse(report.contains("crashSecret99"));
        assertFalse(report.contains("stale-event-11m"));
        assertTrue(report.contains("chunk-599 "));
        assertTrue(report.contains("# \u2026 truncated "));
        assertTrue(report.contains("[WEB / JS RING BUFFER \u2014 last 10m]"));
        assertFalse(report.contains("webSecret123"));
        assertTrue(report.contains("[SYSTEM LOG \u2014 last 10m]"));
        assertTrue(report.contains("logcat line"));

        // Crash > 30 min old (40 min) -> MUST be excluded
        assertTrue(crashFile.setLastModified(nowMs - 40L * 60_000L));
        String reportOldCrash = log.buildExport(opts, nowMs);
        assertFalse(reportOldCrash.contains("[PREVIOUS CRASH]"));
        assertTrue(crashFile.exists());

        // Crash > 24h old -> excluded and lazily cleaned up
        assertTrue(crashFile.setLastModified(nowMs - 25L * 60L * 60_000L));
        String reportExpiredCrash = log.buildExport(opts, nowMs);
        assertFalse(reportExpiredCrash.contains("[PREVIOUS CRASH]"));
        assertFalse(crashFile.exists());

        // Attachment naming format
        String fileName = MiniPodDiagLog.buildAttachmentFileName("minipod", 1_760_000_000_000L, TimeZone.getTimeZone("UTC"));
        assertTrue(fileName.matches("^minipod-android-diag-\\d{8}-\\d{6}\\.txt$"));

        //noinspection ResultOfMethodCallIgnored
        tmpDir.delete();
    }

    private static String repeat(char c, int count) {
        StringBuilder sb = new StringBuilder(count);
        for (int i = 0; i < count; i++) sb.append(c);
        return sb.toString();
    }

    private static String repeat(String s, int count) {
        StringBuilder sb = new StringBuilder(s.length() * count);
        for (int i = 0; i < count; i++) sb.append(s);
        return sb.toString();
    }
}
