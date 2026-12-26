package dev.minipod.app;

import androidx.annotation.Nullable;
import java.io.File;
import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.LinkOption;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.List;
import java.util.Locale;

/**
 * Pure-JVM path and URI confinement guards for {@link MiniPodPlugin}:
 * <ul>
 *   <li>Confines local file operations ({@code httpToFile}, {@code deleteLocalFile},
 *       {@code readLocalFileRange}) strictly within canonical {@code filesDir} while
 *       unconditionally rejecting {@code filesDir/vibe_ota} (case-insensitively, including
 *       traversal syntax and existing or dangling symlinks).</li>
 *   <li>Restricts SAF operations ({@code safStat}, {@code safRead}, {@code safReadRange},
 *       {@code safWrite}, {@code safListTree}) strictly to {@code content://} URIs and rejects
 *       MiniPod's own {@code <packageName>.fileprovider} authority (including multi-user
 *       {@code <userId>@<authority>} and {@code :port} forms).</li>
 * </ul>
 */
final class MiniPodFileAccessGuard {
    static final String SCHEME_CONTENT = "content";
    static final String VIBE_OTA_DIR_NAME = "vibe_ota";
    static final String FILEPROVIDER_AUTHORITY_SUFFIX = ".fileprovider";
    static final String CAPACITOR_FILE_PREFIX = "/_capacitor_file_";
    static final String CAPACITOR_CONTENT_PREFIX = "/_capacitor_content_";
    private static final String NATIVE_BRIDGE_ASSET = "native-bridge.js";
    private static final int MAX_SYMLINK_HOPS = 40;

    private MiniPodFileAccessGuard() {}

    /**
     * Validates a local WebView server path ({@code https://localhost/...}) before it reaches
     * Capacitor's {@code WebViewLocalServer} / {@code AndroidProtocolHandler}:
     * <ul>
     *   <li>Rejects traversal ({@code ..}, {@code \}, NUL) in raw, percent-decoded, and leniently
     *       decoded paths (blocking OTA {@code BASE_PATH + url.getPath()} escapes).</li>
     *   <li>Confines {@code /_capacitor_file_<path>} strictly to {@link #resolveAllowedLocalFile}
     *       (blocking {@code filesDir/vibe_ota}, {@code shared_prefs}, symlinks, and outside
     *       paths).</li>
     *   <li>Confines {@code /_capacitor_content_<uri>} strictly to external {@code content://}
     *       URIs (blocking own {@code <packageName>.fileprovider} authority variants).</li>
     *   <li>Blocks {@code native-bridge.js} from being served as a web asset.</li>
     * </ul>
     */
    static boolean isAllowedWebViewLocalPath(
        @Nullable String encodedPath,
        @Nullable String decodedPath,
        @Nullable File filesDir,
        @Nullable String packageName
    ) {
        if ((encodedPath == null || encodedPath.isEmpty())
            && (decodedPath == null || decodedPath.isEmpty())) {
            return true;
        }
        String raw = encodedPath != null ? encodedPath : decodedPath;
        String decoded = decodedPath != null ? decodedPath : lenientPercentDecode(raw);
        String lenientRaw = lenientPercentDecode(raw);

        if (hasUnsafePathSyntax(raw)
            || hasUnsafePathSyntax(decoded)
            || hasUnsafePathSyntax(lenientRaw)) {
            return false;
        }

        if (isNativeBridgeAssetPath(decoded) || isNativeBridgeAssetPath(lenientRaw)) {
            return false;
        }

        String rawLower = raw.toLowerCase(Locale.ROOT);
        String decodedLower = decoded.toLowerCase(Locale.ROOT);
        String lenientLower = lenientRaw.toLowerCase(Locale.ROOT);

        boolean mentionsFilePrefix =
            rawLower.contains(CAPACITOR_FILE_PREFIX)
                || decodedLower.contains(CAPACITOR_FILE_PREFIX)
                || lenientLower.contains(CAPACITOR_FILE_PREFIX);
        if (mentionsFilePrefix) {
            if (!rawLower.startsWith(CAPACITOR_FILE_PREFIX)
                || !decodedLower.startsWith(CAPACITOR_FILE_PREFIX)) {
                return false;
            }
            String subPath = decoded.substring(CAPACITOR_FILE_PREFIX.length());
            if (!subPath.startsWith("/")) {
                return false;
            }
            return resolveAllowedLocalFile(filesDir, subPath) != null;
        }

        boolean mentionsContentPrefix =
            rawLower.contains(CAPACITOR_CONTENT_PREFIX)
                || decodedLower.contains(CAPACITOR_CONTENT_PREFIX)
                || lenientLower.contains(CAPACITOR_CONTENT_PREFIX);
        if (mentionsContentPrefix) {
            if (!rawLower.startsWith(CAPACITOR_CONTENT_PREFIX)
                || !decodedLower.startsWith(CAPACITOR_CONTENT_PREFIX)) {
                return false;
            }
            String rawContentUri = "content:/" + raw.substring(CAPACITOR_CONTENT_PREFIX.length());
            String decodedContentUri =
                "content:/" + decoded.substring(CAPACITOR_CONTENT_PREFIX.length());
            return isAllowedSafUriString(rawContentUri, packageName)
                && isAllowedSafUriString(decodedContentUri, packageName);
        }

        return true;
    }

    private static boolean isNativeBridgeAssetPath(String path) {
        String trimmed = stripTrailingSeparator(path);
        int slash = trimmed.lastIndexOf('/');
        String lastSegment = slash >= 0 ? trimmed.substring(slash + 1) : trimmed;
        return NATIVE_BRIDGE_ASSET.equalsIgnoreCase(lastSegment);
    }

    static String lenientPercentDecode(String value) {
        if (value == null || value.indexOf('%') < 0) return value != null ? value : "";
        byte[] bytes = value.getBytes(java.nio.charset.StandardCharsets.UTF_8);
        java.io.ByteArrayOutputStream out = new java.io.ByteArrayOutputStream(bytes.length);
        int i = 0;
        while (i < bytes.length) {
            if (bytes[i] == '%' && i + 2 < bytes.length) {
                int hi = hexDigit(bytes[i + 1]);
                int lo = hexDigit(bytes[i + 2]);
                if (hi >= 0 && lo >= 0) {
                    out.write((hi << 4) | lo);
                    i += 3;
                    continue;
                }
            }
            out.write(bytes[i]);
            i++;
        }
        return new String(out.toByteArray(), java.nio.charset.StandardCharsets.UTF_8);
    }

    private static int hexDigit(byte b) {
        if (b >= '0' && b <= '9') return b - '0';
        if (b >= 'a' && b <= 'f') return b - 'a' + 10;
        if (b >= 'A' && b <= 'F') return b - 'A' + 10;
        return -1;
    }

    /**
     * Validates a raw SAF URI string on the pure JVM (before or alongside {@code android.net.Uri}):
     * requires {@code content://} with a non-empty authority and rejects MiniPod's own
     * {@code <packageName>.fileprovider} authority.
     */
    static boolean isAllowedSafUriString(@Nullable String rawUri, @Nullable String packageName) {
        if (rawUri == null) return false;
        String trimmed = rawUri.trim();
        if (trimmed.isEmpty() || containsControlOrNul(trimmed)) {
            return false;
        }
        int colon = trimmed.indexOf(':');
        if (colon <= 0) return false;
        String scheme = trimmed.substring(0, colon);
        if (!SCHEME_CONTENT.equalsIgnoreCase(scheme)) {
            return false;
        }
        if (!trimmed.regionMatches(colon, "://", 0, 3)) {
            return false;
        }
        int authStart = colon + 3;
        int authEnd = trimmed.length();
        for (int i = authStart; i < trimmed.length(); i++) {
            char c = trimmed.charAt(i);
            if (c == '/' || c == '?' || c == '#') {
                authEnd = i;
                break;
            }
            if (c == '\\' || c == '%') {
                return false;
            }
        }
        String authority = trimmed.substring(authStart, authEnd);
        return isAllowedSafUri(scheme, authority, packageName);
    }

    /**
     * Validates parsed SAF URI {@code scheme} and {@code authority} (or host): requires
     * {@code content} scheme and non-empty authority distinct from
     * {@code <packageName>.fileprovider}.
     */
    static boolean isAllowedSafUri(
        @Nullable String scheme,
        @Nullable String authority,
        @Nullable String packageName
    ) {
        if (scheme == null || !SCHEME_CONTENT.equalsIgnoreCase(scheme.trim())) {
            return false;
        }
        if (packageName == null || packageName.trim().isEmpty()) {
            return false;
        }
        if (authority == null || containsControlOrNul(authority)) {
            return false;
        }
        if (authority.indexOf('\\') >= 0 || authority.indexOf('%') >= 0) {
            return false;
        }
        String normalizedHost = normalizeAuthorityHost(authority);
        if (normalizedHost.isEmpty()) {
            return false;
        }
        String ownAuthority =
            (packageName.trim() + FILEPROVIDER_AUTHORITY_SUFFIX).toLowerCase(Locale.ROOT);
        return !normalizedHost.equals(ownAuthority);
    }

    static String normalizeAuthorityHost(@Nullable String rawAuthority) {
        if (rawAuthority == null) return "";
        String s = rawAuthority.trim();
        int at = s.lastIndexOf('@');
        if (at >= 0) {
            s = s.substring(at + 1);
        }
        int colon = s.indexOf(':');
        if (colon >= 0) {
            s = s.substring(0, colon);
        }
        return s.trim().toLowerCase(Locale.ROOT);
    }

    /**
     * Resolves a relative download destination strictly inside canonical {@code baseDir},
     * rejecting absolute paths, traversal syntax ({@code ..}, {@code \}, NUL), symlinks
     * escaping {@code baseDir} or entering {@code vibe_ota}, and {@code baseDir/vibe_ota}
     * (case-insensitively).
     */
    @Nullable
    static File resolveSafeChild(@Nullable File baseDir, @Nullable String relativePath) {
        if (baseDir == null || relativePath == null) return null;
        String trimmed = relativePath.trim();
        if (trimmed.isEmpty() || trimmed.startsWith("/") || hasUnsafePathSyntax(trimmed)) {
            return null;
        }
        if (trimmed.contains("://")) {
            return null;
        }
        return resolveConfined(baseDir, trimmed, false);
    }

    /**
     * Resolves an absolute or relative path strictly inside canonical {@code filesDir},
     * rejecting traversal syntax ({@code ..}, {@code \}, NUL), URI schemes, paths outside
     * {@code filesDir}, symlinks escaping into {@code vibe_ota} or outside {@code filesDir},
     * and {@code filesDir/vibe_ota} (case-insensitively).
     */
    @Nullable
    static File resolveAllowedLocalFile(@Nullable File filesDir, @Nullable String pathOrRel) {
        if (filesDir == null || pathOrRel == null) return null;
        String trimmed = pathOrRel.trim();
        if (trimmed.isEmpty() || hasUnsafePathSyntax(trimmed)) {
            return null;
        }
        if (trimmed.contains("://") || trimmed.toLowerCase(Locale.ROOT).startsWith("file:")) {
            return null;
        }
        return resolveConfined(filesDir, trimmed, true);
    }

    static boolean isSymbolicLink(@Nullable File file) {
        if (file == null) return false;
        try {
            return Files.isSymbolicLink(file.toPath());
        } catch (Exception e) {
            return true;
        }
    }

    @Nullable
    private static File resolveConfined(File baseDir, String pathSpec, boolean allowAbsolute) {
        try {
            Path baseCanonical = canonicalizePath(baseDir.toPath());
            if (baseCanonical == null) return null;

            Path rawCandidate = (allowAbsolute && pathSpec.startsWith("/"))
                ? new File(pathSpec).toPath()
                : baseCanonical.resolve(pathSpec);
            Path canonicalTarget = canonicalizePath(rawCandidate);
            if (canonicalTarget == null) return null;

            if (!canonicalTarget.startsWith(baseCanonical) || canonicalTarget.equals(baseCanonical)) {
                return null;
            }
            if (isInsideProtectedVibeOta(baseCanonical, canonicalTarget)) {
                return null;
            }
            return canonicalTarget.toFile();
        } catch (Exception e) {
            return null;
        }
    }

    private static boolean isInsideProtectedVibeOta(Path baseCanonical, Path canonicalTarget) {
        Path rel = baseCanonical.relativize(canonicalTarget);
        if (rel.getNameCount() > 0) {
            String firstSegment = rel.getName(0).toString();
            if (VIBE_OTA_DIR_NAME.equalsIgnoreCase(firstSegment)) {
                return true;
            }
        }
        Path otaCanonical = canonicalizePath(baseCanonical.resolve(VIBE_OTA_DIR_NAME));
        if (otaCanonical != null && isEqualOrDescendantCaseInsensitive(canonicalTarget, otaCanonical)) {
            return true;
        }
        return false;
    }

    private static boolean isEqualOrDescendantCaseInsensitive(Path target, Path root) {
        String p = stripTrailingSeparator(target.toString().toLowerCase(Locale.ROOT));
        String r = stripTrailingSeparator(root.toString().toLowerCase(Locale.ROOT));
        if (p.equals(r)) return true;
        if (r.equals(File.separator)) return p.startsWith(File.separator);
        return p.startsWith(r + File.separator);
    }

    private static String stripTrailingSeparator(String path) {
        String s = path;
        while (s.length() > 1 && s.endsWith(File.separator)) {
            s = s.substring(0, s.length() - 1);
        }
        return s;
    }

    /**
     * Resolves symlinks from the nearest existing ancestor (also following dangling symlinks up
     * to {@value #MAX_SYMLINK_HOPS} hops) and re-appends non-existent trailing components.
     */
    @Nullable
    static Path canonicalizePath(Path input) {
        Path current = input.toAbsolutePath().normalize();
        List<Path> trailing = new ArrayList<>();
        int hops = 0;

        while (true) {
            if (Files.exists(current)) {
                try {
                    Path result = current.toRealPath();
                    for (int i = trailing.size() - 1; i >= 0; i--) {
                        result = result.resolve(trailing.get(i));
                    }
                    return result.normalize();
                } catch (IOException e) {
                    return null;
                }
            }
            if (Files.isSymbolicLink(current)) {
                hops++;
                if (hops > MAX_SYMLINK_HOPS) {
                    return null;
                }
                try {
                    Path linkDest = Files.readSymbolicLink(current);
                    Path parent = current.getParent();
                    Path resolvedParent = parent;
                    if (parent != null && Files.exists(parent, LinkOption.NOFOLLOW_LINKS)) {
                        try {
                            resolvedParent = parent.toRealPath();
                        } catch (IOException ignored) {
                            resolvedParent = parent;
                        }
                    }
                    Path target = linkDest.isAbsolute() || resolvedParent == null
                        ? linkDest
                        : resolvedParent.resolve(linkDest);
                    for (int i = trailing.size() - 1; i >= 0; i--) {
                        target = target.resolve(trailing.get(i));
                    }
                    current = target.toAbsolutePath().normalize();
                    trailing.clear();
                    continue;
                } catch (IOException e) {
                    return null;
                }
            }
            Path parent = current.getParent();
            Path fileName = current.getFileName();
            if (parent == null || fileName == null || parent.equals(current)) {
                Path result = current;
                for (int i = trailing.size() - 1; i >= 0; i--) {
                    result = result.resolve(trailing.get(i));
                }
                return result.normalize();
            }
            trailing.add(fileName);
            current = parent;
        }
    }

    private static boolean hasUnsafePathSyntax(String value) {
        if (containsControlOrNul(value) || value.indexOf('\\') >= 0) {
            return true;
        }
        String[] parts = value.split("/");
        for (String part : parts) {
            if ("..".equals(part)) {
                return true;
            }
        }
        return false;
    }

    private static boolean containsControlOrNul(String value) {
        for (int i = 0; i < value.length(); i++) {
            char c = value.charAt(i);
            if (c == '\0' || c == '\r' || c == '\n') {
                return true;
            }
        }
        return false;
    }
}
