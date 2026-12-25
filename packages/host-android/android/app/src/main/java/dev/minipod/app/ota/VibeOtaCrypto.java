package dev.minipod.app.ota;

import java.io.File;
import java.io.FileInputStream;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.security.KeyFactory;
import java.security.MessageDigest;
import java.security.PublicKey;
import java.security.Signature;
import java.security.spec.X509EncodedKeySpec;
import java.util.Base64;

/** ECDSA P-256 (SHA256withECDSA) manifest verification and streaming SHA-256 helpers. */
public final class VibeOtaCrypto {
    private static final char[] HEX = "0123456789abcdef".toCharArray();

    private VibeOtaCrypto() {}

    /**
     * Canonical deterministic payload signed by the release script and verified by both Android
     * and iOS clients.
     */
    public static byte[] canonicalSigningPayload(
        String appId,
        String webVersion,
        int minNativeBridgeVersion,
        String bundleUrl,
        String sha256,
        long sizeBytes,
        String publishedAt
    ) {
        String text =
            "vibe-ota-v1\n"
                + "appId=" + appId + "\n"
                + "webVersion=" + webVersion + "\n"
                + "minNativeBridgeVersion=" + minNativeBridgeVersion + "\n"
                + "bundleUrl=" + bundleUrl + "\n"
                + "sha256=" + sha256 + "\n"
                + "sizeBytes=" + sizeBytes + "\n"
                + "publishedAt=" + publishedAt + "\n";
        return text.getBytes(StandardCharsets.UTF_8);
    }

    public static boolean verifyP256Signature(
        String publicKeySpkiBase64,
        byte[] payload,
        String signatureDerBase64
    ) {
        if (publicKeySpkiBase64 == null
            || publicKeySpkiBase64.isEmpty()
            || payload == null
            || signatureDerBase64 == null
            || signatureDerBase64.isEmpty()) {
            return false;
        }
        try {
            byte[] pubDer = Base64.getDecoder().decode(publicKeySpkiBase64.trim());
            byte[] sigDer = Base64.getDecoder().decode(signatureDerBase64.trim());
            KeyFactory kf = KeyFactory.getInstance("EC");
            PublicKey pub = kf.generatePublic(new X509EncodedKeySpec(pubDer));
            Signature sig = Signature.getInstance("SHA256withECDSA");
            sig.initVerify(pub);
            sig.update(payload);
            return sig.verify(sigDer);
        } catch (Exception e) {
            return false;
        }
    }

    public static String sha256Hex(File file) throws IOException {
        try {
            MessageDigest md = MessageDigest.getInstance("SHA-256");
            byte[] buf = new byte[32_768];
            try (FileInputStream in = new FileInputStream(file)) {
                int n;
                while ((n = in.read(buf)) >= 0) {
                    if (n > 0) md.update(buf, 0, n);
                }
            }
            return toHex(md.digest());
        } catch (IOException e) {
            throw e;
        } catch (Exception e) {
            throw new IOException("SHA-256 unavailable", e);
        }
    }

    public static String sha256Hex(byte[] bytes) {
        try {
            MessageDigest md = MessageDigest.getInstance("SHA-256");
            return toHex(md.digest(bytes));
        } catch (Exception e) {
            throw new IllegalStateException("SHA-256 unavailable", e);
        }
    }

    public static boolean isValidSha256Hex(String value) {
        if (value == null || value.length() != 64) return false;
        for (int i = 0; i < 64; i++) {
            char c = value.charAt(i);
            if (!((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f'))) return false;
        }
        return true;
    }

    public static boolean constantTimeEquals(String a, String b) {
        if (a == null || b == null || a.length() != b.length()) return false;
        int diff = 0;
        for (int i = 0; i < a.length(); i++) {
            diff |= a.charAt(i) ^ b.charAt(i);
        }
        return diff == 0;
    }

    private static String toHex(byte[] bytes) {
        char[] out = new char[bytes.length * 2];
        for (int i = 0; i < bytes.length; i++) {
            int v = bytes[i] & 0xFF;
            out[i * 2] = HEX[v >>> 4];
            out[i * 2 + 1] = HEX[v & 0x0F];
        }
        return new String(out);
    }
}
