package dev.minipod.app.ota;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URI;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.Locale;

/** Minimal HTTPS-first HTTP client interface for OTA manifest and bundle fetches. */
public interface VibeOtaHttp {
    int MAX_MANIFEST_BYTES = 256 * 1024;
    int MAX_REDIRECTS = 5;

    String fetchText(String url, VibeOtaConfig config, int maxBytes) throws IOException;

    long downloadToFile(String url, File targetFile, VibeOtaConfig config, long maxBytes)
        throws IOException;

    final class UrlConnectionClient implements VibeOtaHttp {
        private static final int CONNECT_TIMEOUT_MS = 15_000;
        private static final int READ_TIMEOUT_MS = 45_000;

        @Override
        public String fetchText(String rawUrl, VibeOtaConfig config, int maxBytes) throws IOException {
            HttpURLConnection conn = openFollowingValidatedRedirects(rawUrl, config, "application/json, */*");
            try (InputStream in = conn.getInputStream();
                 ByteArrayOutputStream out = new ByteArrayOutputStream()) {
                byte[] buf = new byte[8_192];
                int total = 0;
                int n;
                while ((n = in.read(buf)) >= 0) {
                    if (n == 0) continue;
                    total += n;
                    if (total > maxBytes) {
                        throw new IOException("OTA manifest response exceeded " + maxBytes + " bytes");
                    }
                    out.write(buf, 0, n);
                }
                return out.toString(StandardCharsets.UTF_8.name());
            } finally {
                conn.disconnect();
            }
        }

        @Override
        public long downloadToFile(String rawUrl, File targetFile, VibeOtaConfig config, long maxBytes)
            throws IOException {
            HttpURLConnection conn =
                openFollowingValidatedRedirects(rawUrl, config, "application/zip, application/octet-stream, */*");
            try {
                long declared = conn.getContentLengthLong();
                if (declared > maxBytes) {
                    throw new IOException("OTA bundle Content-Length exceeds maxBytes: " + declared);
                }
                long total = 0L;
                byte[] buf = new byte[32_768];
                try (InputStream in = conn.getInputStream();
                     FileOutputStream out = new FileOutputStream(targetFile)) {
                    int n;
                    while ((n = in.read(buf)) >= 0) {
                        if (n == 0) continue;
                        total += n;
                        if (total > maxBytes) {
                            throw new IOException("OTA bundle exceeded maxBytes: " + maxBytes);
                        }
                        out.write(buf, 0, n);
                    }
                    out.flush();
                    out.getFD().sync();
                }
                return total;
            } finally {
                conn.disconnect();
            }
        }

        private HttpURLConnection openFollowingValidatedRedirects(
            String rawUrl,
            VibeOtaConfig config,
            String acceptHeader
        ) throws IOException {
            URI currentUri = VibeOtaManifest.validateUrl(rawUrl, config);
            for (int redirect = 0; ; redirect++) {
                URL currentUrl = currentUri.toURL();
                if (currentUrl.getHost() == null
                    || !currentUrl.getHost().equalsIgnoreCase(currentUri.getHost())) {
                    throw new SecurityException("OTA URL/URI host mismatch");
                }
                HttpURLConnection conn = (HttpURLConnection) currentUrl.openConnection();
                conn.setInstanceFollowRedirects(false);
                conn.setUseCaches(false);
                conn.setConnectTimeout(CONNECT_TIMEOUT_MS);
                conn.setReadTimeout(READ_TIMEOUT_MS);
                conn.setRequestProperty("User-Agent", "VibeOTA/1.0");
                conn.setRequestProperty("Accept", acceptHeader);
                conn.setRequestProperty("Accept-Encoding", "identity");
                conn.setRequestProperty("Cache-Control", "no-cache");

                int status = conn.getResponseCode();
                if (status == HttpURLConnection.HTTP_MOVED_PERM
                    || status == HttpURLConnection.HTTP_MOVED_TEMP
                    || status == HttpURLConnection.HTTP_SEE_OTHER
                    || status == 307
                    || status == 308) {
                    if (redirect >= MAX_REDIRECTS) {
                        conn.disconnect();
                        throw new IOException("Too many OTA redirects (>" + MAX_REDIRECTS + ")");
                    }
                    String loc = conn.getHeaderField("Location");
                    conn.disconnect();
                    if (loc == null || loc.trim().isEmpty()) {
                        throw new IOException("OTA redirect missing Location header");
                    }
                    URI resolved;
                    try {
                        resolved = currentUri.resolve(loc.trim());
                    } catch (IllegalArgumentException e) {
                        throw new SecurityException("Malformed OTA redirect Location", e);
                    }
                    if ("https".equalsIgnoreCase(currentUri.getScheme())
                        && !"https".equalsIgnoreCase(resolved.getScheme())) {
                        throw new SecurityException("Refusing HTTPS -> HTTP downgrade redirect");
                    }
                    currentUri = VibeOtaManifest.validateUrl(resolved.toString(), config);
                    continue;
                }
                if (status != HttpURLConnection.HTTP_OK) {
                    conn.disconnect();
                    throw new IOException("HTTP " + status + " fetching OTA resource");
                }
                return conn;
            }
        }
    }
}
