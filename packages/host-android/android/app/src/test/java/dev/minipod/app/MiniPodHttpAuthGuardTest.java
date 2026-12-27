package dev.minipod.app;

import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import java.util.Collections;
import java.util.List;
import okhttp3.HttpUrl;
import org.junit.Test;

/**
 * Pure-JVM tests for {@link MiniPodHttpAuthGuard} covering cross-origin and HTTPS-downgrade
 * 401 credential isolation alongside the intentional AntennaPod paid-feed Basic Auth contract.
 */
public class MiniPodHttpAuthGuardTest {

    @Test
    public void sameOriginHostPort_enforcesSchemeParityAndAllowsHttpToHttpsUpgrade() {
        assertTrue(MiniPodHttpAuthGuard.sameOriginHostPort(
            HttpUrl.get("https://dav.example.com/a"),
            HttpUrl.get("https://DAV.EXAMPLE.COM:443/b")
        ));
        assertTrue(MiniPodHttpAuthGuard.sameOriginHostPort(
            HttpUrl.get("http://dav.example.com/a"),
            HttpUrl.get("https://dav.example.com/b")
        ));
        assertTrue(MiniPodHttpAuthGuard.sameOriginHostPort(
            HttpUrl.get("http://dav.example.com:8443/a"),
            HttpUrl.get("https://dav.example.com:8443/b")
        ));

        // Reject https -> http downgrades (even on same host and same port) and cross-host hops.
        assertFalse(MiniPodHttpAuthGuard.sameOriginHostPort(
            HttpUrl.get("https://dav.example.com/a"),
            HttpUrl.get("http://dav.example.com/b")
        ));
        assertFalse(MiniPodHttpAuthGuard.sameOriginHostPort(
            HttpUrl.get("https://dav.example.com:8080/a"),
            HttpUrl.get("http://dav.example.com:8080/b")
        ));
        assertFalse(MiniPodHttpAuthGuard.sameOriginHostPort(
            HttpUrl.get("https://dav.example.com/a"),
            HttpUrl.get("https://evil.example.net/b")
        ));
    }

    @Test
    public void explicitAuth401_blocksCrossOriginDowngradeAndBounce_allowsSameOriginUpgrade() {
        // Cross-origin 401: NEVER re-attach Bearer / PAT / WebDAV Authorization.
        assertFalse(MiniPodHttpAuthGuard.canRetryExplicitAuth401(
            HttpUrl.get("https://api.example.com/sync"),
            HttpUrl.get("https://attacker.example.net/collect"),
            List.of(HttpUrl.get("https://attacker.example.net/collect"))
        ));

        // Same-host HTTPS -> HTTP downgrade: NEVER re-attach Authorization.
        assertFalse(MiniPodHttpAuthGuard.canRetryExplicitAuth401(
            HttpUrl.get("https://api.example.com/sync"),
            HttpUrl.get("http://api.example.com/sync"),
            List.of(HttpUrl.get("http://api.example.com/sync"))
        ));

        // Intermediate bounce through off-origin host back to original origin: BLOCKED.
        assertFalse(MiniPodHttpAuthGuard.canRetryExplicitAuth401(
            HttpUrl.get("https://api.example.com/start"),
            HttpUrl.get("https://api.example.com/end"),
            List.of(
                HttpUrl.get("https://evil.example.net/bounce"),
                HttpUrl.get("https://api.example.com/end")
            )
        ));

        // Same-origin path redirect or http -> https upgrade: ALLOWED.
        assertTrue(MiniPodHttpAuthGuard.canRetryExplicitAuth401(
            HttpUrl.get("https://dav.example.com/dav"),
            HttpUrl.get("https://dav.example.com/dav/"),
            List.of(HttpUrl.get("https://dav.example.com/dav/"))
        ));
        assertTrue(MiniPodHttpAuthGuard.canRetryExplicitAuth401(
            HttpUrl.get("http://dav.example.com/dav"),
            HttpUrl.get("https://dav.example.com/dav/"),
            List.of(HttpUrl.get("https://dav.example.com/dav/"))
        ));
    }

    @Test
    public void basicAuth401_preservesHttpsCrossOriginBasicChallenge_blocksDowngradeAndNonBasic() {
        // Intentional paid-feed contract: HTTPS -> HTTPS cross-origin + WWW-Authenticate: Basic.
        assertTrue(MiniPodHttpAuthGuard.canRetryBasicAuth401(
            HttpUrl.get("https://paid.example.com/feed.xml"),
            HttpUrl.get("https://cdn.example.net/feed.xml"),
            List.of(HttpUrl.get("https://cdn.example.net/feed.xml")),
            "Basic realm=\"Patreon Feed\""
        ));

        // Multi-challenge WWW-Authenticate header containing Basic.
        assertTrue(MiniPodHttpAuthGuard.canRetryBasicAuth401(
            HttpUrl.get("https://paid.example.com/feed.xml"),
            HttpUrl.get("https://cdn.example.net/feed.xml"),
            List.of(HttpUrl.get("https://cdn.example.net/feed.xml")),
            "Bearer realm=\"api\", Basic realm=\"Paid\""
        ));

        // HTTPS -> HTTP downgrade: BLOCKED even with WWW-Authenticate: Basic!
        assertFalse(MiniPodHttpAuthGuard.canRetryBasicAuth401(
            HttpUrl.get("https://paid.example.com/feed.xml"),
            HttpUrl.get("http://cdn.example.net/feed.xml"),
            List.of(HttpUrl.get("http://cdn.example.net/feed.xml")),
            "Basic realm=\"Trap\""
        ));

        // Same-host HTTPS -> HTTP downgrade: BLOCKED even with WWW-Authenticate: Basic!
        assertFalse(MiniPodHttpAuthGuard.canRetryBasicAuth401(
            HttpUrl.get("https://paid.example.com/feed.xml"),
            HttpUrl.get("http://paid.example.com/feed.xml"),
            List.of(HttpUrl.get("http://paid.example.com/feed.xml")),
            "Basic realm=\"Trap\""
        ));

        // Intermediate HTTPS -> HTTP -> HTTPS downgrade hop in chain: BLOCKED!
        assertFalse(MiniPodHttpAuthGuard.canRetryBasicAuth401(
            HttpUrl.get("https://paid.example.com/feed.xml"),
            HttpUrl.get("https://cdn.example.net/feed.xml"),
            List.of(
                HttpUrl.get("http://mid.example.org/bounce"),
                HttpUrl.get("https://cdn.example.net/feed.xml")
            ),
            "Basic realm=\"Trap\""
        ));

        // Cross-origin 401 WITHOUT WWW-Authenticate: Basic: BLOCKED!
        assertFalse(MiniPodHttpAuthGuard.canRetryBasicAuth401(
            HttpUrl.get("https://paid.example.com/feed.xml"),
            HttpUrl.get("https://other.example.net/feed.xml"),
            List.of(HttpUrl.get("https://other.example.net/feed.xml")),
            "Bearer realm=\"other\""
        ));
        assertFalse(MiniPodHttpAuthGuard.canRetryBasicAuth401(
            HttpUrl.get("https://paid.example.com/feed.xml"),
            HttpUrl.get("https://other.example.net/feed.xml"),
            List.of(HttpUrl.get("https://other.example.net/feed.xml")),
            null
        ));

        // Same-origin 401 (no redirect): ALLOWED even if server omits WWW-Authenticate.
        assertTrue(MiniPodHttpAuthGuard.canRetryBasicAuth401(
            HttpUrl.get("https://paid.example.com/feed.xml"),
            HttpUrl.get("https://paid.example.com/feed.xml"),
            Collections.emptyList(),
            null
        ));
    }
}
