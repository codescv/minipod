package dev.minipod.app;

import androidx.annotation.Nullable;
import java.util.List;
import java.util.regex.Pattern;
import okhttp3.HttpUrl;

/**
 * Pure-JVM credential redirect and HTTP 401 retry guard shared by {@link MiniPodPlugin#http}.
 *
 * <ul>
 *   <li>Same-origin / safe upgrade: identical host + scheme + effective port, or same-host
 *       {@code http -> https} upgrade (default {@code 80 -> 443} or identical explicit port).</li>
 *   <li>Blocks all {@code https -> http} downgrades across redirect hops and 401 retries (even for
 *       paid-feed Basic Auth).</li>
 *   <li>Blocks cross-origin and downgraded 401 re-attachment of caller-supplied
 *       {@code Authorization} headers ({@code Bearer}, PAT, WebDAV).</li>
 *   <li>Preserves the AntennaPod paid-feed Basic Auth contract (explicit {@code auth} / URL
 *       {@code userInfo}) across non-downgrade cross-origin redirects ONLY when the destination
 *       explicitly challenges with {@code WWW-Authenticate: Basic}.</li>
 * </ul>
 */
final class MiniPodHttpAuthGuard {
    private static final Pattern BASIC_CHALLENGE_PATTERN =
        Pattern.compile("(?:^|,\\s*)Basic(?:\\s|$)", Pattern.CASE_INSENSITIVE);

    private MiniPodHttpAuthGuard() {}

    static boolean sameOriginHostPort(@Nullable HttpUrl a, @Nullable HttpUrl b) {
        if (a == null || b == null) return false;
        if (!a.host().equalsIgnoreCase(b.host())) return false;
        if (a.port() != b.port()) {
            return "http".equals(a.scheme()) && a.port() == 80
                && "https".equals(b.scheme()) && b.port() == 443;
        }
        return a.scheme().equals(b.scheme())
            || ("http".equals(a.scheme()) && "https".equals(b.scheme()));
    }

    static boolean isHttpsDowngrade(@Nullable HttpUrl from, @Nullable HttpUrl to) {
        if (from == null || to == null) return true;
        String toScheme = to.scheme();
        if (!"http".equals(toScheme) && !"https".equals(toScheme)) return true;
        return "https".equals(from.scheme()) && !"https".equals(toScheme);
    }

    static boolean chainHasHttpsDowngrade(
        @Nullable HttpUrl initialUrl,
        @Nullable HttpUrl finalUrl,
        @Nullable List<HttpUrl> hopLocations
    ) {
        if (isHttpsDowngrade(initialUrl, finalUrl)) return true;
        boolean sawHttps = initialUrl != null && "https".equals(initialUrl.scheme());
        if (hopLocations != null) {
            for (HttpUrl next : hopLocations) {
                if (next == null) return true;
                String scheme = next.scheme();
                if (!"http".equals(scheme) && !"https".equals(scheme)) return true;
                if (sawHttps && !"https".equals(scheme)) return true;
                if ("https".equals(scheme)) sawHttps = true;
            }
        }
        return sawHttps && (finalUrl == null || !"https".equals(finalUrl.scheme()));
    }

    static boolean chainStaysSameOriginOrUpgrade(
        @Nullable HttpUrl initialUrl,
        @Nullable HttpUrl finalUrl,
        @Nullable List<HttpUrl> hopLocations
    ) {
        if (!sameOriginHostPort(initialUrl, finalUrl)) return false;
        HttpUrl current = initialUrl;
        if (hopLocations != null) {
            for (HttpUrl next : hopLocations) {
                if (!sameOriginHostPort(current, next)) return false;
                current = next;
            }
        }
        return sameOriginHostPort(current, finalUrl);
    }

    static boolean hasBasicAuthChallenge(@Nullable String wwwAuthenticate) {
        if (wwwAuthenticate == null) return false;
        String trimmed = wwwAuthenticate.trim();
        if (trimmed.isEmpty()) return false;
        return BASIC_CHALLENGE_PATTERN.matcher(trimmed).find();
    }

    /**
     * Explicit {@code Authorization} headers (e.g. {@code Bearer} OAuth / GitHub PAT / WebDAV)
     * may NEVER be re-attached on 401 across origins or after an {@code https -> http} downgrade.
     */
    static boolean canRetryExplicitAuth401(
        @Nullable HttpUrl initialUrl,
        @Nullable HttpUrl finalUrl,
        @Nullable List<HttpUrl> hopLocations
    ) {
        if (initialUrl == null || finalUrl == null) return false;
        if (finalUrl.toString().equals(initialUrl.toString())) return false;
        return !chainHasHttpsDowngrade(initialUrl, finalUrl, hopLocations)
            && chainStaysSameOriginOrUpgrade(initialUrl, finalUrl, hopLocations);
    }

    /**
     * Explicit paid-feed Basic Auth credentials ({@code auth} / URL {@code userInfo}) may retry
     * on 401 only when no {@code https -> http} downgrade occurred, and cross-origin retries
     * require an explicit {@code WWW-Authenticate: Basic} challenge.
     */
    static boolean canRetryBasicAuth401(
        @Nullable HttpUrl initialUrl,
        @Nullable HttpUrl finalUrl,
        @Nullable List<HttpUrl> hopLocations,
        @Nullable String wwwAuthenticate
    ) {
        if (initialUrl == null || finalUrl == null) return false;
        if (chainHasHttpsDowngrade(initialUrl, finalUrl, hopLocations)) return false;
        if (chainStaysSameOriginOrUpgrade(initialUrl, finalUrl, hopLocations)) return true;
        return hasBasicAuthChallenge(wwwAuthenticate);
    }
}
