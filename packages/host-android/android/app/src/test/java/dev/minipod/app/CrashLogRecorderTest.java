package dev.minipod.app;

import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import java.io.File;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.util.ArrayList;
import java.util.List;
import java.util.TimeZone;
import org.junit.Test;

public class CrashLogRecorderTest {

    @Test
    public void writeCrashReport_writesRedactedBoundedFileAndNormalOperationWritesZeroFiles() throws Exception {
        File tmpDir = Files.createTempDirectory("minipod-crash-test").toFile();
        File diagDir = new File(tmpDir, "diag");
        File crashFile = new File(diagDir, "last_crash.txt");

        // Normal ring buffer activity must write 0 files / touch 0 directories.
        MiniPodDiagLog ring = new MiniPodDiagLog(100, 64 * 1024, System::currentTimeMillis, TimeZone.getTimeZone("UTC"));
        ring.record("APP", "normal operation");
        assertFalse(diagDir.exists());
        assertFalse(crashFile.exists());

        // Crash write creates last_crash.txt <= 32 KiB and redacts secrets.
        List<String> lines = new ArrayList<>();
        for (int i = 0; i < 40; i++) {
            StringBuilder pad = new StringBuilder();
            for (int j = 0; j < 1200; j++) pad.append('x');
            lines.add("2026-01-01T00:00:00.000+00:00 [APP] line-" + i + " password=secret_" + i + " " + pad);
        }
        RuntimeException ex = new RuntimeException("fatal Authorization: Bearer superSecretBearer12345");
        CrashLogRecorder.writeCrashReport(
            crashFile,
            "main",
            ex,
            lines,
            1_760_000_000_000L,
            TimeZone.getTimeZone("UTC")
        );

        assertTrue(crashFile.isFile());
        byte[] bytes = Files.readAllBytes(crashFile.toPath());
        assertTrue("crash file <= 32 KiB, was " + bytes.length, bytes.length <= CrashLogRecorder.MAX_CRASH_BYTES);
        String text = new String(bytes, StandardCharsets.UTF_8);
        assertTrue(text.contains("Thread: main"));
        assertTrue(text.contains("Authorization: Bearer <redacted>"));
        assertFalse(text.contains("superSecretBearer12345"));
        assertFalse(text.contains("secret_0"));

        //noinspection ResultOfMethodCallIgnored
        crashFile.delete();
        //noinspection ResultOfMethodCallIgnored
        diagDir.delete();
        //noinspection ResultOfMethodCallIgnored
        tmpDir.delete();
    }
}
