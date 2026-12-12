package dev.minipod.app;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.util.Arrays;
import java.util.Calendar;
import java.util.GregorianCalendar;
import java.util.List;
import java.util.Locale;
import java.util.TimeZone;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import org.junit.Test;

public class AndroidLogcatReaderTest {

    @Test
    public void filterAndRedactThreadtimeLines_handlesJan1RolloverContinuationsAndRedaction() {
        TimeZone utc = TimeZone.getTimeZone("UTC");
        GregorianCalendar jan1 = new GregorianCalendar(utc, Locale.US);
        jan1.clear();
        jan1.set(2026, Calendar.JANUARY, 1, 0, 4, 0);
        long nowMs = jan1.getTimeInMillis();

        List<String> raw = Arrays.asList(
            "--------- beginning of main",
            "12-31 23:45:00.000  100  100 I MiniPod : old-dec31-outside-10m",
            "    at dev.minipod.OldTrace(Old.java:1)",
            "12-31 23:57:30.500  100  100 E MiniPod : rollover-dec31-inside-10m api_key=rollSecret123",
            "    at dev.minipod.NewTrace(New.java:42) password=tracePass",
            "01-01 00:02:10.000  100  100 W MiniPod : jan1-line token=abcd9876"
        );

        List<String> filtered = AndroidLogcatReader.filterAndRedactThreadtimeLines(
            raw,
            nowMs,
            600_000L,
            64 * 1024,
            utc
        );

        assertEquals(3, filtered.size());
        assertTrue(filtered.get(0).contains("rollover-dec31-inside-10m api_key=<redacted>"));
        assertFalse(filtered.get(0).contains("rollSecret123"));
        assertTrue(filtered.get(1).contains("NewTrace"));
        assertTrue(filtered.get(1).contains("password=<redacted>"));
        assertTrue(filtered.get(2).contains("jan1-line token=abcd\u2026"));
        assertFalse(filtered.get(2).contains("abcd9876"));
    }

    @Test
    public void readRecent_drainsLargeOutputBeforeWaitForAndCapsAt64KiB() {
        TimeZone utc = TimeZone.getTimeZone("UTC");
        GregorianCalendar cal = new GregorianCalendar(utc, Locale.US);
        cal.clear();
        cal.set(2026, Calendar.JUNE, 15, 12, 5, 0);
        long nowMs = cal.getTimeInMillis();

        StringBuilder payload = new StringBuilder();
        String pad = new String(new char[180]).replace('\0', 'z');
        for (int i = 0; i < 800; i++) {
            payload.append("06-15 12:04:00.000  99  99 I Tag : msg-").append(i).append(' ').append(pad).append('\n');
        }
        final byte[] bytes = payload.toString().getBytes(StandardCharsets.UTF_8);
        assertTrue("test fixture > 128 KiB", bytes.length > 128 * 1024);

        final AtomicBoolean drainedBeforeWaitFor = new AtomicBoolean(false);
        AndroidLogcatReader reader = new AndroidLogcatReader(
            cmd -> {
                assertTrue(cmd.contains("--pid=42"));
                assertTrue(cmd.contains("-t"));
                return new FakeProcess(new ByteArrayInputStream(bytes) {
                    @Override
                    public int read(byte[] b, int off, int len) {
                        int n = super.read(b, off, len);
                        if (n <= 0) drainedBeforeWaitFor.set(true);
                        return n;
                    }
                }, drainedBeforeWaitFor);
            },
            () -> nowMs,
            utc
        );

        List<String> lines = reader.readRecent(42, 600_000L, 500, 2_000L);
        assertTrue("must drain stdout before waitFor", drainedBeforeWaitFor.get());
        assertFalse(lines.isEmpty());
        assertTrue(lines.get(lines.size() - 1).contains("msg-799 "));
        int totalBytes = 0;
        for (int i = 0; i < lines.size(); i++) {
            totalBytes += lines.get(i).getBytes(StandardCharsets.UTF_8).length + (i > 0 ? 1 : 0);
        }
        assertTrue("capped at 64 KiB, was " + totalBytes, totalBytes <= ProcessLogcatReader.DEFAULT_MAX_BYTES);
    }

    @Test
    public void readRecent_watchdogForciblyDestroysStalledProcess() {
        final AtomicBoolean destroyed = new AtomicBoolean(false);
        final CountDownLatch destroyLatch = new CountDownLatch(1);
        AndroidLogcatReader reader = new AndroidLogcatReader(
            cmd -> new Process() {
                private final InputStream hanging = new InputStream() {
                    @Override
                    public int read() throws IOException {
                        try {
                            destroyLatch.await(5, TimeUnit.SECONDS);
                        } catch (InterruptedException e) {
                            Thread.currentThread().interrupt();
                        }
                        return -1;
                    }
                };
                @Override public OutputStream getOutputStream() { return new ByteArrayOutputStream(); }
                @Override public InputStream getInputStream() { return hanging; }
                @Override public InputStream getErrorStream() { return new ByteArrayInputStream(new byte[0]); }
                @Override public int waitFor() { return 0; }
                @Override public int exitValue() { return 0; }
                @Override public void destroy() { destroyed.set(true); destroyLatch.countDown(); }
                @Override public Process destroyForcibly() { destroyed.set(true); destroyLatch.countDown(); return this; }
            },
            System::currentTimeMillis,
            TimeZone.getTimeZone("UTC")
        );

        long start = System.currentTimeMillis();
        List<String> lines = reader.readRecent(7, 600_000L, 500, 120L);
        long elapsed = System.currentTimeMillis() - start;
        assertTrue(destroyed.get());
        assertTrue("returned quickly after watchdog, elapsed=" + elapsed, elapsed < 2000L);
        assertTrue(lines.isEmpty());
    }

    private static final class FakeProcess extends Process {
        private final InputStream stdout;
        private final AtomicBoolean drainedFlag;

        FakeProcess(InputStream stdout, AtomicBoolean drainedFlag) {
            this.stdout = stdout;
            this.drainedFlag = drainedFlag;
        }

        @Override public OutputStream getOutputStream() { return new ByteArrayOutputStream(); }
        @Override public InputStream getInputStream() { return stdout; }
        @Override public InputStream getErrorStream() { return new ByteArrayInputStream(new byte[0]); }
        @Override public int waitFor() {
            if (!drainedFlag.get()) {
                throw new AssertionError("waitFor called before stdout was drained!");
            }
            return 0;
        }
        @Override public boolean waitFor(long timeout, TimeUnit unit) {
            if (!drainedFlag.get()) {
                throw new AssertionError("waitFor called before stdout was drained!");
            }
            return true;
        }
        @Override public int exitValue() { return 0; }
        @Override public void destroy() {}
    }
}
