package dev.minipod.app;

import androidx.annotation.Nullable;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URI;
import java.net.URISyntaxException;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.Arrays;
import java.util.Collections;
import java.util.HashMap;
import java.util.HashSet;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.zip.ZipFile;

/**
 * Pure-Java (Android-free, unit-testable) APK downloader and integrity verifier for MiniPod
 * Android OTA updates.
 *
 * Enforces:
 * - HTTPS-only on port 443 with no userInfo, strict URI/URL host parity, and GitHub release host
 *   allowlist on initial URL and every redirect hop
 * - Manual redirect cap ({@value #MAX_REDIRECTS} hops), rejecting HTTPS -> HTTP downgrades
 * - Rejection of {@code text/html} error pages and bounded size caps ({@value #MIN_APK_BYTES} B ..
 *   {@value #MAX_APK_BYTES} B; checksums file <= {@value #MAX_CHECKSUM_BYTES} B)
 * - Truncation check against {@code expectedSize} and HTTP {@code Content-Length}
 * - Unique temp filename ({@code .<uuid>.apk.tmp}), streaming SHA-256 computation + optional
 *   {@code SHA256SUMS.txt} constant-time verification
 * - ZIP magic ({@code PK\x03\x04}) + {@code AndroidManifest.xml} entry check via {@link ZipFile}
 * - Caller-provided archive/signature validator before atomic rename + synchronized cache cleanup
 */
final class ApkUpdaterSupport {
    static final int MAX_REDIRECTS = 5;
    static final long MIN_APK_BYTES = 1024L;
    static final long MAX_APK_BYTES = 256L * 1024L * 1024L;
    static final int MAX_CHECKSUM_BYTES = 256 * 1024;
    static final long PROGRESS_THROTTLE_MS = 200L;
    private static final int BUFFER_SIZE = 32 * 1024;
    static final Object UPDATES_DIR_LOCK = new Object();

    static final Set<String> ALLOWED_HOSTS = Collections.unmodifiableSet(
        new HashSet<>(Arrays.asList(
            "github.com",
            "api.github.com",
            "objects.githubusercontent.com",
            "release-assets.githubusercontent.com",
            "github-releases.githubusercontent.com"
        ))
    );

    interface ProgressListener {
        void onProgress(long downloadedBytes, long totalBytes, int percent);
    }

    interface ArchiveValidator {
        void validate(File apkFile) throws Exception;
    }

    static final class DownloadResult {
        final File apkFile;
        final long sizeBytes;
        final String sha256Hex;

        DownloadResult(File apkFile, long sizeBytes, String sha256Hex) {
            this.apkFile = apkFile;
            this.sizeBytes = sizeBytes;
            this.sha256Hex = sha256Hex;
        }
    }

    private final boolean allowInsecureLoopback;

    ApkUpdaterSupport() {
        this(false);
    }

    /** Package-private constructor solely for unit tests against a loopback HttpServer. */
    ApkUpdaterSupport(boolean allowInsecureLoopback) {
        this.allowInsecureLoopback = allowInsecureLoopback;
    }

    static String sanitizeVersion(@Nullable String raw) {
        String cleaned = (raw == null ? "latest" : raw.trim()).replaceAll("[^a-zA-Z0-9._-]", "_");
        while (cleaned.startsWith(".")) {
            cleaned = cleaned.substring(1);
        }
        if (cleaned.isEmpty()) {
            return "latest";
        }
        return cleaned.length() > 64 ? cleaned.substring(0, 64) : cleaned;
    }

    static boolean isValidHex64(@Nullable String s) {
        if (s == null) return false;
        String trimmed = s.trim();
        if (trimmed.length() != 64) return false;
        for (int i = 0; i < 64; i++) {
            char c = trimmed.charAt(i);
            boolean ok = (c >= '0' && c <= '9')
                || (c >= 'a' && c <= 'f')
                || (c >= 'A' && c <= 'F');
            if (!ok) return false;
        }
        return true;
    }

    /**
     * Parses a standard {@code sha256sum}-formatted {@code SHA256SUMS.txt} body into
     * {@code lowerCaseBasename -> lowerCaseHex64}.
     */
    static Map<String, String> parseSha256Sums(@Nullable String raw) {
        Map<String, String> out = new HashMap<>();
        if (raw == null || raw.isEmpty()) return out;
        String[] lines = raw.split("\\r?\\n");
        for (String line : lines) {
            String trimmed = line.trim();
            if (trimmed.isEmpty() || trimmed.startsWith("#")) continue;
            int firstSpace = -1;
            for (int i = 0; i < trimmed.length(); i++) {
                if (Character.isWhitespace(trimmed.charAt(i))) {
                    firstSpace = i;
                    break;
                }
            }
            if (firstSpace <= 0) continue;
            String hash = trimmed.substring(0, firstSpace).trim();
            if (!isValidHex64(hash)) continue;
            String rest = trimmed.substring(firstSpace).trim();
            if (rest.startsWith("*")) {
                rest = rest.substring(1).trim();
            }
            if (rest.isEmpty()) continue;
            int slash = Math.max(rest.lastIndexOf('/'), rest.lastIndexOf('\\'));
            String fileName = (slash >= 0 ? rest.substring(slash + 1) : rest).trim();
            if (!fileName.isEmpty()) {
                out.put(fileName.toLowerCase(Locale.ROOT), hash.toLowerCase(Locale.ROOT));
            }
        }
        return out;
    }

    @Nullable
    static String deriveBasenameFromUrl(@Nullable String rawUrl) {
        if (rawUrl == null || rawUrl.trim().isEmpty()) return null;
        try {
            String path = new URL(rawUrl.trim()).getPath();
            if (path == null || path.isEmpty()) return null;
            int slash = path.lastIndexOf('/');
            String name = (slash >= 0 ? path.substring(slash + 1) : path).trim();
            return name.isEmpty() ? null : name;
        } catch (Exception ignored) {
            return null;
        }
    }

    /**
     * Strictly validates scheme, host allowlist, URI/URL host parity, absence of userInfo/CRLF,
     * and port 443.
     */
    void validateAllowedUrl(URL url) {
        String full = url.toString();
        if (full.indexOf('\r') >= 0 || full.indexOf('\n') >= 0) {
            throw new SecurityException("Refusing APK update URL containing CR/LF");
        }
        URI uri;
        try {
            uri = url.toURI();
        } catch (URISyntaxException e) {
            throw new SecurityException("Malformed APK update URI: " + e.getMessage());
        }
        if (url.getUserInfo() != null && !url.getUserInfo().isEmpty()) {
            throw new SecurityException("Refusing APK update URL with userInfo credentials");
        }
        if (uri.getRawUserInfo() != null && !uri.getRawUserInfo().isEmpty()) {
            throw new SecurityException("Refusing APK update URI with userInfo credentials");
        }

        String protocol = url.getProtocol() != null ? url.getProtocol().toLowerCase(Locale.ROOT) : "";
        String urlHost = url.getHost() != null ? url.getHost().toLowerCase(Locale.ROOT) : "";
        String uriHost = uri.getHost() != null ? uri.getHost().toLowerCase(Locale.ROOT) : "";
        if (urlHost.isEmpty() || !urlHost.equals(uriHost)) {
            throw new SecurityException("Refusing APK update URL with mismatched URI/URL host");
        }

        if (allowInsecureLoopback
            && ("http".equals(protocol) || "https".equals(protocol))
            && ("127.0.0.1".equals(urlHost) || "localhost".equals(urlHost))) {
            return;
        }

        if (!"https".equals(protocol)) {
            throw new SecurityException("Refusing non-HTTPS APK update URL scheme: " + protocol);
        }
        int port = url.getPort();
        int uriPort = uri.getPort();
        if ((port != -1 && port != 443) || (uriPort != -1 && uriPort != 443)) {
            throw new SecurityException("Refusing APK update URL on non-443 port: " + port);
        }
        if (!ALLOWED_HOSTS.contains(urlHost)) {
            throw new SecurityException("Refusing APK update URL on untrusted host: " + urlHost);
        }
    }

    HttpURLConnection openFollowingRedirects(String rawUrl, String acceptHeader) throws IOException {
        if (rawUrl == null || rawUrl.trim().isEmpty()) {
            throw new IllegalArgumentException("Missing update URL");
        }
        URL current = new URL(rawUrl.trim());
        validateAllowedUrl(current);

        for (int redirect = 0; ; redirect++) {
            HttpURLConnection conn = (HttpURLConnection) current.openConnection();
            conn.setInstanceFollowRedirects(false);
            conn.setUseCaches(false);
            conn.setConnectTimeout(15_000);
            conn.setReadTimeout(60_000);
            conn.setRequestProperty("User-Agent", "MiniPod-Updater/1.0");
            conn.setRequestProperty("Accept", acceptHeader);
            conn.setRequestProperty("Accept-Encoding", "identity");

            int status;
            try {
                status = conn.getResponseCode();
            } catch (IOException | RuntimeException e) {
                conn.disconnect();
                throw e;
            }

            if (status == HttpURLConnection.HTTP_MOVED_PERM
                || status == HttpURLConnection.HTTP_MOVED_TEMP
                || status == HttpURLConnection.HTTP_SEE_OTHER
                || status == 307
                || status == 308) {
                if (redirect >= MAX_REDIRECTS) {
                    conn.disconnect();
                    throw new IOException("Too many redirects (>" + MAX_REDIRECTS + ")");
                }
                String loc = conn.getHeaderField("Location");
                conn.disconnect();
                if (loc == null || loc.trim().isEmpty()) {
                    throw new IOException("Redirect HTTP " + status + " missing Location header");
                }
                URL next = new URL(current, loc.trim());
                if ("https".equalsIgnoreCase(current.getProtocol())
                    && !"https".equalsIgnoreCase(next.getProtocol())) {
                    throw new SecurityException("Refusing HTTPS -> HTTP downgrade redirect");
                }
                validateAllowedUrl(next);
                current = next;
                continue;
            }

            if (status < 200 || status >= 300) {
                conn.disconnect();
                throw new IOException("HTTP " + status + " while fetching update resource");
            }
            return conn;
        }
    }

    String fetchExpectedSha256(String sha256SumsUrl, String apkName) throws IOException {
        HttpURLConnection conn = openFollowingRedirects(
            sha256SumsUrl,
            "text/plain, application/octet-stream, */*"
        );
        try (InputStream in = conn.getInputStream();
             ByteArrayOutputStream out = new ByteArrayOutputStream()) {
            byte[] buf = new byte[4096];
            int total = 0;
            int n;
            while ((n = in.read(buf)) >= 0) {
                total += n;
                if (total > MAX_CHECKSUM_BYTES) {
                    throw new IOException("SHA256SUMS file exceeds " + MAX_CHECKSUM_BYTES + " bytes");
                }
                out.write(buf, 0, n);
            }
            String text = new String(out.toByteArray(), StandardCharsets.UTF_8);
            Map<String, String> map = parseSha256Sums(text);
            String key = apkName.trim().toLowerCase(Locale.ROOT);
            String digest = map.get(key);
            if (digest == null) {
                throw new SecurityException("SHA256SUMS.txt does not contain an entry for " + apkName);
            }
            return digest;
        } finally {
            conn.disconnect();
        }
    }

    /**
     * Verifies basic ZIP/APK structure ({@code PK\x03\x04} magic + valid {@link ZipFile} containing
     * {@code AndroidManifest.xml}) before passing the archive to Android {@code PackageManager}.
     */
    static void verifyZipApkStructure(File file) throws IOException {
        long len = file.length();
        if (len < MIN_APK_BYTES) {
            throw new IOException("Downloaded APK is too small (" + len + " bytes)");
        }
        if (len > MAX_APK_BYTES) {
            throw new IOException("Downloaded APK exceeds maximum size (" + len + " bytes)");
        }
        try (FileInputStream checkIn = new FileInputStream(file)) {
            byte[] magic = new byte[4];
            if (checkIn.read(magic) != 4
                || magic[0] != 0x50
                || magic[1] != 0x4B
                || magic[2] != 0x03
                || magic[3] != 0x04) {
                throw new SecurityException("Downloaded file does not have ZIP/APK magic (PK\\x03\\x04)");
            }
        }
        try (ZipFile zip = new ZipFile(file)) {
            if (zip.getEntry("AndroidManifest.xml") == null) {
                throw new SecurityException("Downloaded archive is missing AndroidManifest.xml");
            }
        }
    }

    /**
     * Resolves {@code candidatePath} strictly inside {@code updatesDir} using canonical paths
     * with a trailing {@link File#separator} to prevent partial-prefix traversal bypasses.
     */
    @Nullable
    static File resolveSafeCachedApk(File updatesDir, @Nullable String candidatePath) throws IOException {
        if (candidatePath == null || candidatePath.trim().isEmpty()) {
            return null;
        }
        File canonicalDir = updatesDir.getCanonicalFile();
        File candidate = new File(candidatePath.trim()).getCanonicalFile();
        String allowedPrefix = canonicalDir.getPath() + File.separator;
        if (!candidate.getPath().startsWith(allowedPrefix)) {
            return null;
        }
        if (!candidate.isFile() || !candidate.getName().toLowerCase(Locale.ROOT).endsWith(".apk")) {
            return null;
        }
        return candidate;
    }

    DownloadResult downloadAndVerifyApk(
        File updatesDir,
        String url,
        @Nullable String version,
        long expectedSize,
        @Nullable String expectedSha256,
        @Nullable String sha256SumsUrl,
        @Nullable String apkName,
        @Nullable ArchiveValidator validator,
        @Nullable ProgressListener progressListener
    ) throws Exception {
        if (!updatesDir.exists() && !updatesDir.mkdirs() && !updatesDir.exists()) {
            throw new IOException("Cannot create updates cache directory");
        }

        String resolvedExpectedSha = expectedSha256;
        if (resolvedExpectedSha == null && sha256SumsUrl != null && !sha256SumsUrl.trim().isEmpty()) {
            String effectiveApkName = (apkName != null && !apkName.trim().isEmpty())
                ? apkName.trim()
                : deriveBasenameFromUrl(url);
            if (effectiveApkName == null || effectiveApkName.isEmpty()) {
                throw new SecurityException("Cannot resolve APK filename for SHA256SUMS verification");
            }
            resolvedExpectedSha = fetchExpectedSha256(sha256SumsUrl.trim(), effectiveApkName);
        }
        if (resolvedExpectedSha != null && !isValidHex64(resolvedExpectedSha)) {
            throw new SecurityException("Invalid expected SHA-256 digest");
        }

        String safeVer = sanitizeVersion(version);
        File apkFile = new File(updatesDir, "minipod-" + safeVer + ".apk");
        File tmpFile = new File(
            updatesDir,
            "minipod-" + safeVer + "-" + UUID.randomUUID().toString().replace("-", "") + ".apk.tmp"
        );

        HttpURLConnection conn = openFollowingRedirects(
            url,
            "application/octet-stream, application/vnd.android.package-archive, */*"
        );
        boolean completed = false;
        try {
            String contentType = conn.getContentType();
            if (contentType != null && contentType.trim().toLowerCase(Locale.ROOT).startsWith("text/html")) {
                throw new IOException("Server returned text/html instead of an APK package");
            }
            long contentLength = conn.getContentLengthLong();
            if (expectedSize > 0 && contentLength > 0 && contentLength != expectedSize) {
                throw new IOException(
                    "Content-Length (" + contentLength + ") does not match expected size (" + expectedSize + ")"
                );
            }
            long totalBytes = expectedSize > 0 ? expectedSize : contentLength;
            if (totalBytes > MAX_APK_BYTES) {
                throw new IOException("APK size (" + totalBytes + ") exceeds limit");
            }

            MessageDigest md = newSha256();
            long downloadedBytes = 0L;
            long lastNotifyMs = 0L;

            try (InputStream in = conn.getInputStream();
                 FileOutputStream out = new FileOutputStream(tmpFile)) {
                byte[] buf = new byte[BUFFER_SIZE];
                int n;
                while ((n = in.read(buf)) >= 0) {
                    if (n == 0) continue;
                    downloadedBytes += n;
                    if (downloadedBytes > MAX_APK_BYTES) {
                        throw new IOException("Downloaded APK exceeds maximum allowed size");
                    }
                    out.write(buf, 0, n);
                    md.update(buf, 0, n);

                    if (progressListener != null) {
                        long now = System.currentTimeMillis();
                        if (now - lastNotifyMs >= PROGRESS_THROTTLE_MS
                            || (totalBytes > 0 && downloadedBytes >= totalBytes)) {
                            lastNotifyMs = now;
                            int pct = totalBytes > 0
                                ? Math.min(100, (int) ((downloadedBytes * 100L) / totalBytes))
                                : -1;
                            try {
                                progressListener.onProgress(downloadedBytes, totalBytes, pct);
                            } catch (Throwable ignored) {
                                // Progress callback failures must never abort a valid APK download
                            }
                        }
                    }
                }
                out.flush();
                out.getFD().sync();
            }

            if (expectedSize > 0 && downloadedBytes != expectedSize) {
                throw new IOException(
                    "Incomplete APK download (" + downloadedBytes + " of " + expectedSize + " bytes)"
                );
            }
            if (expectedSize <= 0 && contentLength > 0 && downloadedBytes != contentLength) {
                throw new IOException(
                    "Truncated APK download (" + downloadedBytes + " of " + contentLength + " bytes)"
                );
            }

            verifyZipApkStructure(tmpFile);

            String actualSha = bytesToHexLower(md.digest());
            if (resolvedExpectedSha != null) {
                String expectedLower = resolvedExpectedSha.trim().toLowerCase(Locale.ROOT);
                if (!MessageDigest.isEqual(
                    actualSha.getBytes(StandardCharsets.US_ASCII),
                    expectedLower.getBytes(StandardCharsets.US_ASCII)
                )) {
                    throw new SecurityException(
                        "APK SHA-256 mismatch (expected " + expectedLower.substring(0, 12)
                            + "..., got " + actualSha.substring(0, 12) + "...)"
                    );
                }
            }

            if (validator != null) {
                validator.validate(tmpFile);
            }

            synchronized (UPDATES_DIR_LOCK) {
                if (apkFile.exists() && !apkFile.delete()) {
                    throw new IOException("Cannot replace existing cached APK");
                }
                if (!tmpFile.renameTo(apkFile)) {
                    throw new IOException("Failed to finalize downloaded APK via atomic rename");
                }
                purgeOtherUpdateFilesLocked(updatesDir, apkFile);
            }
            completed = true;
            return new DownloadResult(apkFile, apkFile.length(), actualSha);
        } finally {
            conn.disconnect();
            if (!completed && tmpFile.exists()) {
                //noinspection ResultOfMethodCallIgnored
                tmpFile.delete();
            }
        }
    }

    private static void purgeOtherUpdateFilesLocked(File updatesDir, File keepFile) {
        File[] files = updatesDir.listFiles();
        if (files == null) return;
        String keepName = keepFile.getName();
        for (File f : files) {
            if (f == null || !f.isFile()) continue;
            String name = f.getName();
            if (name.equals(keepName)) continue;
            if (name.endsWith(".apk") || name.endsWith(".apk.tmp")) {
                //noinspection ResultOfMethodCallIgnored
                f.delete();
            }
        }
    }

    private static MessageDigest newSha256() {
        try {
            return MessageDigest.getInstance("SHA-256");
        } catch (NoSuchAlgorithmException e) {
            throw new IllegalStateException("SHA-256 unavailable", e);
        }
    }

    static String bytesToHexLower(byte[] bytes) {
        char[] hex = new char[bytes.length * 2];
        final char[] digits = "0123456789abcdef".toCharArray();
        for (int i = 0; i < bytes.length; i++) {
            int v = bytes[i] & 0xFF;
            hex[i * 2] = digits[v >>> 4];
            hex[i * 2 + 1] = digits[v & 0x0F];
        }
        return new String(hex);
    }
}
