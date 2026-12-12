package dev.minipod.app;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;

import org.junit.Test;

public class DiagnosticLogRedactorTest {

    @Test
    public void redact_coversAllSecretClassesAndIsStrictlyIdempotent() {
        String[][] cases = new String[][] {
            { "WIFI:T:WPA;S:StudioNet;P:Super\\;Secret99;;", "WIFI:T:WPA;S:StudioNet;P:<redacted>;;" },
            { "WIFI:P:LeadSecret;T:WPA;S:Home;;", "WIFI:P:<redacted>;T:WPA;S:Home;;" },
            { "Authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.abc", "Authorization: Bearer <redacted>" },
            { "Authorization: Basic dXNlcjpwYXNzMTIz", "Authorization: Basic <redacted>" },
            { "Bearer abcdef1234567890 failed", "Bearer <redacted> failed" },
            { "Basic Zm9vOmJhcg== rejected", "Basic <redacted> rejected" },
            { "https://alice:hunter2@dav.example.org/sync.json", "https://alice:<redacted>@dav.example.org/sync.json" },
            { "webdavs://bob:p@ss@cloud.example.com/a", "webdavs://bob:<redacted>@cloud.example.com/a" },
            { "wss://u:sec99@relay.example.net/ws", "wss://u:<redacted>@relay.example.net/ws" },
            {
                "{\"password\":\"p1\",\"ftp_password\":\"p2\",\"webdav_password\":\"p3\",\"api_key\":\"k1\",\"client_secret\":\"s1\",\"access_token\":\"at1\",\"refresh_token\":\"rt1\",\"id_token\":\"it1\",\"pin\":\"4321\"}",
                "{\"password\":\"<redacted>\",\"ftp_password\":\"<redacted>\",\"webdav_password\":\"<redacted>\",\"api_key\":\"<redacted>\",\"client_secret\":\"<redacted>\",\"access_token\":\"<redacted>\",\"refresh_token\":\"<redacted>\",\"id_token\":\"<redacted>\",\"pin\":\"<redacted>\"}"
            },
            {
                "x-goog-api-key: AIzaSyAbCdEfGhIjKlMnOpQrStUvWxYz1234 x-api-key=secret_key_99",
                "x-goog-api-key: <redacted> x-api-key=<redacted>"
            },
            {
                "https://api.example.com/v1?key=mySecretKey&code=oauthCode123&refresh_token=rt999&safe=ok",
                "https://api.example.com/v1?key=<redacted>&code=<redacted>&refresh_token=<redacted>&safe=ok"
            },
            { "leaked AIzaSyD0123456789abcdefghijklmno in response", "leaked <redacted> in response" },
            { "{\"tok\":\"abcdef1234\",\"token\":\"1234\"}", "{\"tok\":\"abcd\u2026\",\"token\":\"\u2026\"}" },
            { "join tok=xyzw9876 token=ab", "join tok=xyzw\u2026 token=\u2026" },
            { "dollar secret password=$1\\secret$9", "dollar secret password=<redacted>" },
            { "user.password=dotPw", "user.password=<redacted>" },
            { "{'password': 'singlePw'}", "{'password':'<redacted>'}" },
            { "access-token: hypToken99", "access-token: <redacted>" },
            { "err\\npassword=nlPw\\nnext", "err\\npassword=<redacted>\\nnext" },
            { "err\\napi_key=nlApiKey99", "err\\napi_key=<redacted>" },
            { "err\\nBearer abcdefghijkl", "err\\nBearer <redacted>" },
            { "err\\nBasic dXNlcjpwYXNzMTIz", "err\\nBasic <redacted>" },
            { "err\\ntoken=nlTok12345\\nmore", "err\\ntoken=nlTo\u2026\\nmore" },
            { "err\\nhttps://u:pw@dav.example.org/p", "err\\nhttps://u:<redacted>@dav.example.org/p" },
            { "err\\nAIzaSyAbCdEfGhIjKlMnOpQrStUvWxYz1234\\nend", "err\\n<redacted>\\nend" },
        };

        for (String[] tc : cases) {
            String once = DiagnosticLogRedactor.redact(tc[0]);
            assertEquals("input: " + tc[0], tc[1], once);
            assertEquals("idempotent: " + once, once, DiagnosticLogRedactor.redact(once));
        }

        // Large 4 KiB JSON secret must not overflow JVM regex stack.
        StringBuilder hugeVal = new StringBuilder(4096);
        for (int i = 0; i < 4096; i++) hugeVal.append('a');
        assertEquals("{\"secret\":\"<redacted>\"}", DiagnosticLogRedactor.redact("{\"secret\":\"" + hugeVal + "\"}"));
    }

    @Test
    public void truncateCharsSafe_neverSplitsSurrogatePairs() {
        String emoji = "\uD83D\uDE00"; // 2 UTF-16 code units
        String input = "abc" + emoji + "def";
        String out = DiagnosticLogRedactor.truncateCharsSafe(input, 4);
        assertEquals("abc\u2026", out);
        assertFalse(Character.isHighSurrogate(out.charAt(out.length() - 2)));
    }
}
