package dev.minipod.app;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotEquals;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;
import static org.junit.Assert.fail;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.security.SecureRandom;
import java.util.Arrays;
import java.util.HashMap;
import java.util.HashSet;
import java.util.Map;
import java.util.Set;
import javax.crypto.Cipher;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;
import org.junit.Before;
import org.junit.Test;

/**
 * Pure-JVM unit tests for {@link MiniPodSecretStore} using a real JCE {@code AES/GCM/NoPadding}
 * cipher and isolated primary ({@code minipod_secrets}) + legacy ({@code CapacitorStorage})
 * in-memory backing stores.
 */
public class MiniPodSecretStoreTest {
    private InMemoryBackingStore primary;
    private InMemoryBackingStore legacy;
    private JceAesGcmCipher cipher;
    private MiniPodSecretStore store;

    private static final class InMemoryBackingStore implements MiniPodSecretStore.BackingStore {
        final Map<String, String> map = new HashMap<>();

        @Override
        public String getRaw(String key) {
            return map.get(key);
        }

        @Override
        public boolean putRaw(String key, String value) {
            map.put(key, value);
            return true;
        }

        @Override
        public boolean removeRaw(String key) {
            map.remove(key);
            return true;
        }

        @Override
        public Set<String> listKeys() {
            return new HashSet<>(map.keySet());
        }
    }

    private static final class JceAesGcmCipher implements MiniPodSecretStore.SecretCipher {
        private final SecretKey key;
        private final SecureRandom rng = new SecureRandom();

        JceAesGcmCipher() throws Exception {
            KeyGenerator kg = KeyGenerator.getInstance("AES");
            kg.init(256);
            this.key = kg.generateKey();
        }

        @Override
        public byte[] encrypt(String name, byte[] plaintext) throws Exception {
            byte[] iv = new byte[MiniPodSecretStore.GCM_IV_BYTES];
            rng.nextBytes(iv);
            Cipher c = Cipher.getInstance("AES/GCM/NoPadding");
            c.init(Cipher.ENCRYPT_MODE, key, new GCMParameterSpec(MiniPodSecretStore.GCM_TAG_BITS, iv));
            c.updateAAD(name.getBytes(StandardCharsets.UTF_8));
            byte[] ct = c.doFinal(plaintext);
            byte[] out = new byte[iv.length + ct.length];
            System.arraycopy(iv, 0, out, 0, iv.length);
            System.arraycopy(ct, 0, out, iv.length, ct.length);
            return out;
        }

        @Override
        public byte[] decrypt(String name, byte[] ivAndCiphertext) throws Exception {
            byte[] iv = Arrays.copyOfRange(ivAndCiphertext, 0, MiniPodSecretStore.GCM_IV_BYTES);
            byte[] ct = Arrays.copyOfRange(
                ivAndCiphertext, MiniPodSecretStore.GCM_IV_BYTES, ivAndCiphertext.length);
            Cipher c = Cipher.getInstance("AES/GCM/NoPadding");
            c.init(Cipher.DECRYPT_MODE, key, new GCMParameterSpec(MiniPodSecretStore.GCM_TAG_BITS, iv));
            c.updateAAD(name.getBytes(StandardCharsets.UTF_8));
            return c.doFinal(ct);
        }
    }

    @Before
    public void setUp() throws Exception {
        primary = new InMemoryBackingStore();
        legacy = new InMemoryBackingStore();
        cipher = new JceAesGcmCipher();
        store = new MiniPodSecretStore(primary, legacy, cipher);
    }

    @Test
    public void encryptsAtRestWithV1PrefixAndRoundTripsAllSecretKeyFamilies() throws Exception {
        store.set("minipod.secret.webdav", "dav-secret-123");
        store.set("minipod.secret.gist", "ghp_synthetic_token_456");
        store.set("minipod.secret.feed.f_paid", "{\"username\":\"alice\",\"password\":\"pw\"}");

        String rawDav = primary.getRaw("minipod.secret.webdav");
        assertNotNull(rawDav);
        assertTrue(rawDav.startsWith(MiniPodSecretStore.V1_PREFIX));
        assertFalse(rawDav.contains("dav-secret-123"));
        assertNull(legacy.getRaw("minipod.secret.webdav"));

        assertEquals("dav-secret-123", store.get("minipod.secret.webdav"));
        assertEquals("ghp_synthetic_token_456", store.get("minipod.secret.gist"));
        assertEquals(
            "{\"username\":\"alice\",\"password\":\"pw\"}",
            store.get("minipod.secret.feed.f_paid")
        );

        // Fresh IV on overwrite.
        store.set("minipod.secret.webdav", "dav-secret-123");
        assertNotEquals(rawDav, primary.getRaw("minipod.secret.webdav"));
        assertEquals("dav-secret-123", store.get("minipod.secret.webdav"));

        // Setting empty value deletes entry.
        store.set("minipod.secret.webdav", "");
        assertNull(primary.getRaw("minipod.secret.webdav"));
        assertNull(store.get("minipod.secret.webdav"));

        // Explicit remove clears both primary and legacy.
        legacy.putRaw("minipod.secret.gist", "stale-plain");
        store.remove("minipod.secret.gist");
        assertNull(primary.getRaw("minipod.secret.gist"));
        assertNull(legacy.getRaw("minipod.secret.gist"));
    }

    @Test
    public void lazilyMigratesFromLegacyCapacitorStorageAndDeletesPlaintextImmediately()
        throws Exception {
        legacy.putRaw("minipod.secret.webdav", "legacy-dav-pw");
        legacy.putRaw("other.unrelated.pref", "untouched");

        assertEquals("legacy-dav-pw", store.get("minipod.secret.webdav"));

        // Plaintext deleted immediately from CapacitorStorage; encrypted entry persisted in primary.
        assertNull(
            "Legacy plaintext key must be removed immediately after migration",
            legacy.getRaw("minipod.secret.webdav")
        );
        String migrated = primary.getRaw("minipod.secret.webdav");
        assertNotNull(migrated);
        assertTrue(migrated.startsWith(MiniPodSecretStore.V1_PREFIX));
        assertFalse(migrated.contains("legacy-dav-pw"));
        assertEquals("legacy-dav-pw", store.get("minipod.secret.webdav"));
        assertEquals("untouched", legacy.getRaw("other.unrelated.pref"));
    }

    @Test
    public void rejectsNonSecretKeysTamperedCiphertextAndFailsClosedWithoutPlaintextFallback()
        throws Exception {
        try {
            store.set("not.a.secret", "val");
            fail("Expected IllegalArgumentException for non-secret key");
        } catch (IllegalArgumentException expected) {
            // expected
        }
        try {
            store.get("minipod.secret.");
            fail("Expected IllegalArgumentException for empty secret key suffix");
        } catch (IllegalArgumentException expected) {
            // expected
        }

        // Cross-key ciphertext swap fails GCM AAD verification.
        store.set("minipod.secret.webdav", "dav-secret");
        primary.putRaw("minipod.secret.gist", primary.getRaw("minipod.secret.webdav"));
        assertNull(store.get("minipod.secret.gist"));

        // Corrupted v1 ciphertext returns null rather than raw string.
        primary.putRaw("minipod.secret.feed.f_bad", "v1:not-valid-base64!!!");
        assertNull(store.get("minipod.secret.feed.f_bad"));

        // Cipher failure fails closed on both set() and legacy migration get() without writing plaintext.
        MiniPodSecretStore failingStore = new MiniPodSecretStore(
            primary,
            legacy,
            new MiniPodSecretStore.SecretCipher() {
                @Override
                public byte[] encrypt(String name, byte[] plaintext) throws Exception {
                    throw new IOException("Keystore unavailable");
                }

                @Override
                public byte[] decrypt(String name, byte[] ivAndCiphertext) throws Exception {
                    throw new IOException("Keystore unavailable");
                }
            }
        );

        try {
            failingStore.set("minipod.secret.feed.f_new", "must-not-write-plain");
            fail("Expected IOException when cipher fails");
        } catch (IOException expected) {
            assertNull(primary.getRaw("minipod.secret.feed.f_new"));
            assertNull(legacy.getRaw("minipod.secret.feed.f_new"));
        }

        legacy.putRaw("minipod.secret.feed.f_legacy", "legacy-pw");
        try {
            failingStore.get("minipod.secret.feed.f_legacy");
            fail("Expected IOException when lazy migration cannot encrypt");
        } catch (IOException expected) {
            assertNull(primary.getRaw("minipod.secret.feed.f_legacy"));
        }
    }
}
