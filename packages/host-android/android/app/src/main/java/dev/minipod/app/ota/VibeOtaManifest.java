package dev.minipod.app.ota;

import java.net.URI;
import java.util.Locale;
import java.util.Map;

/** Validated and signature-verified OTA manifest. */
public final class VibeOtaManifest {
    public final int schema;
    public final String appId;
    public final String webVersion;
    public final int minNativeBridgeVersion;
    public final String bundleUrl;
    public final String sha256;
    public final long sizeBytes;
    public final String publishedAt;
    public final String signature;

    private VibeOtaManifest(
        int schema,
        String appId,
        String webVersion,
        int minNativeBridgeVersion,
        String bundleUrl,
        String sha256,
        long sizeBytes,
        String publishedAt,
        String signature
    ) {
        this.schema = schema;
        this.appId = appId;
        this.webVersion = webVersion;
        this.minNativeBridgeVersion = minNativeBridgeVersion;
        this.bundleUrl = bundleUrl;
        this.sha256 = sha256;
        this.sizeBytes = sizeBytes;
        this.publishedAt = publishedAt;
        this.signature = signature;
    }

    public static VibeOtaManifest parseAndVerify(String json, VibeOtaConfig config) {
        Map<String, Object> obj = VibeOtaJson.parseObject(json);

        Long schemaVal = VibeOtaJson.optLong(obj, "schema");
        if (schemaVal == null || schemaVal.longValue() != 1L) {
            throw new SecurityException("Unsupported OTA manifest schema: " + schemaVal);
        }

        String appId = VibeOtaJson.optString(obj, "appId");
        if (appId == null || !appId.equals(config.appId)) {
            throw new SecurityException("OTA manifest appId mismatch: " + appId);
        }

        String webVersion = VibeOtaJson.optString(obj, "webVersion");
        if (!VibeOtaSemver.isValid(webVersion)) {
            throw new SecurityException("Invalid OTA manifest webVersion: " + webVersion);
        }

        Long minBridgeVal = VibeOtaJson.optLong(obj, "minNativeBridgeVersion");
        if (minBridgeVal == null || minBridgeVal < 1 || minBridgeVal > Integer.MAX_VALUE) {
            throw new SecurityException("Invalid OTA manifest minNativeBridgeVersion");
        }
        int minBridge = minBridgeVal.intValue();

        String bundleUrl = VibeOtaJson.optString(obj, "bundleUrl");
        validateUrl(bundleUrl, config);

        String sha256 = VibeOtaJson.optString(obj, "sha256");
        if (!VibeOtaCrypto.isValidSha256Hex(sha256)) {
            throw new SecurityException("Invalid OTA manifest sha256");
        }

        Long sizeVal = VibeOtaJson.optLong(obj, "sizeBytes");
        if (sizeVal == null || sizeVal <= 0 || sizeVal > config.maxBundleBytes) {
            throw new SecurityException("Invalid OTA manifest sizeBytes: " + sizeVal);
        }

        String publishedAt = VibeOtaJson.optString(obj, "publishedAt");
        if (publishedAt == null || publishedAt.trim().isEmpty() || publishedAt.length() > 64
            || publishedAt.contains("\n") || publishedAt.contains("\r")) {
            throw new SecurityException("Invalid OTA manifest publishedAt");
        }

        String signature = VibeOtaJson.optString(obj, "signature");
        if (signature == null || signature.trim().isEmpty()) {
            throw new SecurityException("Missing OTA manifest signature");
        }

        byte[] payload = VibeOtaCrypto.canonicalSigningPayload(
            appId,
            webVersion,
            minBridge,
            bundleUrl,
            sha256,
            sizeVal.longValue(),
            publishedAt
        );
        if (!VibeOtaCrypto.verifyP256Signature(config.publicKeySpkiBase64, payload, signature)) {
            throw new SecurityException("OTA manifest signature verification failed");
        }

        return new VibeOtaManifest(
            1,
            appId,
            webVersion,
            minBridge,
            bundleUrl,
            sha256,
            sizeVal.longValue(),
            publishedAt,
            signature
        );
    }

    public static URI validateUrl(String rawUrl, VibeOtaConfig config) {
        if (rawUrl == null || rawUrl.isEmpty()
            || !rawUrl.equals(rawUrl.trim())
            || rawUrl.contains("\n") || rawUrl.contains("\r")) {
            throw new SecurityException("Missing or invalid OTA URL");
        }
        URI uri;
        try {
            uri = URI.create(rawUrl);
        } catch (IllegalArgumentException e) {
            throw new SecurityException("Malformed OTA URL", e);
        }
        String scheme = uri.getScheme() == null ? "" : uri.getScheme().toLowerCase(Locale.ROOT);
        String host = uri.getHost() == null ? "" : uri.getHost().toLowerCase(Locale.ROOT);
        if (host.isEmpty()) {
            throw new SecurityException("OTA URL missing host");
        }
        if (uri.getRawUserInfo() != null) {
            throw new SecurityException("Refusing OTA URL with userinfo");
        }
        if ("https".equals(scheme)) {
            int port = uri.getPort();
            if (port != -1 && port != 443) {
                throw new SecurityException("Refusing non-443 HTTPS port: " + port);
            }
            if (config.allowedBundleHosts.isEmpty() || !config.allowedBundleHosts.contains(host)) {
                throw new SecurityException("Disallowed OTA host: " + host);
            }
            return uri;
        }
        if (config.allowLoopbackHttpForTests
            && "http".equals(scheme)
            && ("127.0.0.1".equals(host) || "localhost".equals(host))) {
            return uri;
        }
        throw new SecurityException("Refusing non-HTTPS OTA URL scheme: " + scheme);
    }
}
