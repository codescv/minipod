package dev.minipod.app;

import android.content.Context;
import android.content.SharedPreferences;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;
import androidx.annotation.Nullable;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.security.KeyStore;
import java.util.Arrays;
import java.util.Base64;
import java.util.Collections;
import java.util.HashSet;
import java.util.Map;
import java.util.Set;
import javax.crypto.Cipher;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;

/**
 * Encrypted secret store backed by {@code minipod_secrets} {@link SharedPreferences} using
 * native Android Keystore {@code AES/GCM/NoPadding} ({@code v1:<base64(iv||ct)>}, API 26+).
 *
 * <ul>
 *   <li>Restricts keys strictly to {@code minipod.secret.*} ({@code minipod.secret.webdav},
 *       {@code minipod.secret.gist}, {@code minipod.secret.feed.*}).</li>
 *   <li>Lazily migrates legacy plaintext entries from {@code CapacitorStorage.xml} on first read
 *       and immediately removes the migrated plaintext key from {@code CapacitorStorage}.</li>
 *   <li>Fails closed on encryption/migration/write errors: never falls back to persisting or
 *       silently returning unencrypted plaintext when the cipher fails.</li>
 *   <li>Injectable {@link BackingStore} and {@link SecretCipher} seams for pure-JVM JUnit tests.</li>
 * </ul>
 */
final class MiniPodSecretStore {
    static final String PREFS_NAME = "minipod_secrets";
    static final String LEGACY_PREFS_NAME = "CapacitorStorage";
    static final String KEY_PREFIX = "minipod.secret.";
    static final String V1_PREFIX = "v1:";
    static final int GCM_IV_BYTES = 12;
    static final int GCM_TAG_BITS = 128;
    private static final String ANDROID_KEYSTORE = "AndroidKeyStore";
    private static final String KEY_ALIAS = "dev.minipod.app.secrets.aes_gcm.v1";
    private static final String TRANSFORMATION = "AES/GCM/NoPadding";

    interface SecretCipher {
        byte[] encrypt(String name, byte[] plaintext) throws Exception;

        byte[] decrypt(String name, byte[] ivAndCiphertext) throws Exception;
    }

    interface BackingStore {
        @Nullable
        String getRaw(String key);

        boolean putRaw(String key, String value);

        boolean removeRaw(String key);

        Set<String> listKeys();
    }

    private final BackingStore primaryStore;
    @Nullable private final BackingStore legacyStore;
    private final SecretCipher cipher;

    MiniPodSecretStore(
        BackingStore primaryStore,
        @Nullable BackingStore legacyStore,
        SecretCipher cipher
    ) {
        this.primaryStore = primaryStore;
        this.legacyStore = legacyStore;
        this.cipher = cipher;
    }

    static MiniPodSecretStore createDefault(Context context) {
        Context appCtx = context.getApplicationContext();
        SharedPreferences primary = appCtx.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE);
        SharedPreferences legacy = appCtx.getSharedPreferences(LEGACY_PREFS_NAME, Context.MODE_PRIVATE);
        return new MiniPodSecretStore(
            new SharedPreferencesBackingStore(primary),
            new SharedPreferencesBackingStore(legacy),
            new AndroidKeystoreCipher()
        );
    }

    static boolean isSecretKey(@Nullable String name) {
        if (name == null) return false;
        String trimmed = name.trim();
        return trimmed.startsWith(KEY_PREFIX) && trimmed.length() > KEY_PREFIX.length();
    }

    synchronized void set(String name, @Nullable String value) throws IOException {
        String key = requireSecretKey(name);
        if (value == null || value.isEmpty()) {
            remove(key);
            return;
        }
        final String encoded;
        try {
            byte[] ivAndCt = cipher.encrypt(key, value.getBytes(StandardCharsets.UTF_8));
            if (ivAndCt == null || ivAndCt.length < GCM_IV_BYTES + (GCM_TAG_BITS / 8)) {
                throw new IOException("Encrypted secret payload is invalid");
            }
            encoded = V1_PREFIX + Base64.getEncoder().encodeToString(ivAndCt);
        } catch (IOException e) {
            throw e;
        } catch (Exception e) {
            throw new IOException("Failed to encrypt secret", e);
        }
        if (!primaryStore.putRaw(key, encoded)) {
            throw new IOException("Failed to persist encrypted secret");
        }
        if (legacyStore != null) {
            legacyStore.removeRaw(key);
        }
    }

    @Nullable
    synchronized String get(String name) throws IOException {
        String key = requireSecretKey(name);
        String raw = primaryStore.getRaw(key);
        if (raw != null && !raw.isEmpty()) {
            if (raw.startsWith(V1_PREFIX)) {
                if (legacyStore != null && legacyStore.getRaw(key) != null) {
                    legacyStore.removeRaw(key);
                }
                String b64 = raw.substring(V1_PREFIX.length());
                try {
                    byte[] ivAndCt = Base64.getDecoder().decode(b64);
                    if (ivAndCt.length < GCM_IV_BYTES + (GCM_TAG_BITS / 8)) {
                        return null;
                    }
                    byte[] plaintext = cipher.decrypt(key, ivAndCt);
                    if (plaintext == null || plaintext.length == 0) {
                        return null;
                    }
                    return new String(plaintext, StandardCharsets.UTF_8);
                } catch (Exception e) {
                    MiniPodDiagLog.shared().record(
                        "SECRETS",
                        "decrypt failed for entry (" + e.getClass().getSimpleName() + ")"
                    );
                    return null;
                }
            }
            // Legacy unencrypted entry inside primary store: re-encrypt fail-closed.
            set(key, raw);
            return raw;
        }

        if (legacyStore != null) {
            String legacyVal = legacyStore.getRaw(key);
            if (legacyVal != null && !legacyVal.isEmpty()) {
                // Lazy migration: encrypt into primary store first; only after durable encrypted
                // commit is the legacy plaintext key immediately deleted from CapacitorStorage.
                set(key, legacyVal);
                return legacyVal;
            }
        }
        return null;
    }

    synchronized void remove(String name) {
        String key = requireSecretKey(name);
        primaryStore.removeRaw(key);
        if (legacyStore != null) {
            legacyStore.removeRaw(key);
        }
    }

    private static String requireSecretKey(@Nullable String name) {
        if (!isSecretKey(name)) {
            throw new IllegalArgumentException(
                "Secret key must start with " + KEY_PREFIX
            );
        }
        return name.trim();
    }

    static final class SharedPreferencesBackingStore implements BackingStore {
        private final SharedPreferences prefs;

        SharedPreferencesBackingStore(SharedPreferences prefs) {
            this.prefs = prefs;
        }

        @Override
        @Nullable
        public String getRaw(String key) {
            return prefs.getString(key, null);
        }

        @Override
        public boolean putRaw(String key, String value) {
            return prefs.edit().putString(key, value).commit();
        }

        @Override
        public boolean removeRaw(String key) {
            return prefs.edit().remove(key).commit();
        }

        @Override
        public Set<String> listKeys() {
            Map<String, ?> all = prefs.getAll();
            return all != null ? new HashSet<>(all.keySet()) : Collections.emptySet();
        }
    }

    static final class AndroidKeystoreCipher implements SecretCipher {
        private synchronized SecretKey getOrCreateKey() throws Exception {
            KeyStore ks = KeyStore.getInstance(ANDROID_KEYSTORE);
            ks.load(null);
            if (ks.containsAlias(KEY_ALIAS)) {
                KeyStore.Entry entry = ks.getEntry(KEY_ALIAS, null);
                if (entry instanceof KeyStore.SecretKeyEntry) {
                    SecretKey existing = ((KeyStore.SecretKeyEntry) entry).getSecretKey();
                    if (existing != null) {
                        return existing;
                    }
                }
            }
            KeyGenerator kg = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, ANDROID_KEYSTORE);
            kg.init(
                new KeyGenParameterSpec.Builder(
                    KEY_ALIAS,
                    KeyProperties.PURPOSE_ENCRYPT | KeyProperties.PURPOSE_DECRYPT
                )
                    .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                    .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                    .setKeySize(256)
                    .setRandomizedEncryptionRequired(true)
                    .build()
            );
            return kg.generateKey();
        }

        @Override
        public byte[] encrypt(String name, byte[] plaintext) throws Exception {
            Cipher cipher = Cipher.getInstance(TRANSFORMATION);
            cipher.init(Cipher.ENCRYPT_MODE, getOrCreateKey());
            cipher.updateAAD(name.getBytes(StandardCharsets.UTF_8));
            byte[] iv = cipher.getIV();
            if (iv == null || iv.length != GCM_IV_BYTES) {
                throw new IOException("Unexpected GCM IV length");
            }
            byte[] ct = cipher.doFinal(plaintext);
            byte[] out = new byte[iv.length + ct.length];
            System.arraycopy(iv, 0, out, 0, iv.length);
            System.arraycopy(ct, 0, out, iv.length, ct.length);
            return out;
        }

        @Override
        public byte[] decrypt(String name, byte[] ivAndCiphertext) throws Exception {
            if (ivAndCiphertext.length < GCM_IV_BYTES + (GCM_TAG_BITS / 8)) {
                throw new IOException("Truncated GCM ciphertext");
            }
            byte[] iv = Arrays.copyOfRange(ivAndCiphertext, 0, GCM_IV_BYTES);
            byte[] ct = Arrays.copyOfRange(ivAndCiphertext, GCM_IV_BYTES, ivAndCiphertext.length);
            Cipher cipher = Cipher.getInstance(TRANSFORMATION);
            cipher.init(Cipher.DECRYPT_MODE, getOrCreateKey(), new GCMParameterSpec(GCM_TAG_BITS, iv));
            cipher.updateAAD(name.getBytes(StandardCharsets.UTF_8));
            return cipher.doFinal(ct);
        }
    }
}
