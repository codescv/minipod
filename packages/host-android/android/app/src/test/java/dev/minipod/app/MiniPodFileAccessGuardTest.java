package dev.minipod.app;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;

import java.io.File;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import org.junit.Rule;
import org.junit.Test;
import org.junit.rules.TemporaryFolder;

/**
 * Pure-JVM regression tests for {@link MiniPodFileAccessGuard}:
 * <ul>
 *   <li>All 5 {@code saf*} guards enforce {@code content://} and reject {@code file://} and
 *       MiniPod's own {@code <packageName>.fileprovider} authority (including case and
 *       multi-user {@code 0@} variants).</li>
 *   <li>{@code resolveSafeChild} ({@code httpToFile}) and {@code resolveAllowedLocalFile}
 *       ({@code deleteLocalFile} / {@code readLocalFileRange}) reject {@code filesDir/vibe_ota},
 *       traversal into {@code vibe_ota}, and existing/dangling symlinks targeting {@code vibe_ota}
 *       while continuing to allow normal {@code filesDir/downloads/...} paths.</li>
 * </ul>
 */
public class MiniPodFileAccessGuardTest {
    private static final String PKG = "dev.minipod.app";

    @Rule
    public final TemporaryFolder tmp = new TemporaryFolder();

    @Test
    public void safGuard_allowsExternalContentUris() {
        assertTrue(MiniPodFileAccessGuard.isAllowedSafUriString(
            "content://com.android.externalstorage.documents/tree/primary%3APodcasts",
            PKG
        ));
        assertTrue(MiniPodFileAccessGuard.isAllowedSafUriString(
            "content://com.google.android.apps.docs.storage/document/acc%3D1%3Bdoc%3Dencoded",
            PKG
        ));
        assertTrue(MiniPodFileAccessGuard.isAllowedSafUri(
            "content",
            "com.android.providers.downloads.documents",
            PKG
        ));
    }

    @Test
    public void safGuard_rejectsFileUrisAndMissingSchemes() {
        assertFalse(MiniPodFileAccessGuard.isAllowedSafUriString(
            "file:///data/user/0/dev.minipod.app/files/vibe_ota/ota-state.json",
            PKG
        ));
        assertFalse(MiniPodFileAccessGuard.isAllowedSafUriString("FILE:///etc/hosts", PKG));
        assertFalse(MiniPodFileAccessGuard.isAllowedSafUriString(
            "/data/user/0/dev.minipod.app/files/vibe_ota/ota-state.json",
            PKG
        ));
        assertFalse(MiniPodFileAccessGuard.isAllowedSafUriString("http://example.com/a.mp3", PKG));
        assertFalse(MiniPodFileAccessGuard.isAllowedSafUriString("content:///etc/hosts", PKG));
        assertFalse(MiniPodFileAccessGuard.isAllowedSafUri("file", "com.example.docs", PKG));
        assertFalse(MiniPodFileAccessGuard.isAllowedSafUri(null, "com.example.docs", PKG));
    }

    @Test
    public void safGuard_rejectsOwnFileProviderAuthorityAndVariants() {
        assertFalse(MiniPodFileAccessGuard.isAllowedSafUriString(
            "content://dev.minipod.app.fileprovider/my_cache_images/updates/minipod.apk",
            PKG
        ));
        assertFalse(MiniPodFileAccessGuard.isAllowedSafUriString(
            "CONTENT://DEV.MINIPOD.APP.FILEPROVIDER/feedback/log.txt",
            PKG
        ));
        assertFalse(MiniPodFileAccessGuard.isAllowedSafUriString(
            "content://0@dev.minipod.app.fileprovider/my_cache_images/secret.txt",
            PKG
        ));
        assertFalse(MiniPodFileAccessGuard.isAllowedSafUriString(
            "content://10@DEV.MINIPOD.APP.FILEPROVIDER:443/feedback/a.png",
            PKG
        ));
        assertFalse(MiniPodFileAccessGuard.isAllowedSafUriString(
            "content://dev.minipod.app.%66ileprovider/feedback/a.png",
            PKG
        ));
        assertFalse(MiniPodFileAccessGuard.isAllowedSafUri(
            "content",
            "0@dev.minipod.app.fileprovider",
            PKG
        ));
        assertFalse(MiniPodFileAccessGuard.isAllowedSafUri(
            "content",
            "dev.minipod.app.fileprovider",
            PKG
        ));
        assertFalse(MiniPodFileAccessGuard.isAllowedSafUri(
            "content",
            "com.android.externalstorage.documents",
            ""
        ));
    }

    @Test
    public void localFileGuards_rejectVibeOtaAndTraversalAndSymlinks_allowDownloads()
        throws IOException {
        File filesDir = tmp.newFolder("files");
        File downloadsDir = new File(filesDir, "downloads");
        assertTrue(downloadsDir.mkdirs());
        File vibeOtaDir = new File(filesDir, "vibe_ota");
        File bundleDir = new File(vibeOtaDir, "bundles/0.1.61");
        assertTrue(bundleDir.mkdirs());
        File otaState = new File(vibeOtaDir, "ota-state.json");
        Files.write(otaState.toPath(), "{\"schema\":1}".getBytes(StandardCharsets.UTF_8));
        File episodeFile = new File(downloadsDir, "ep1.mp3");
        Files.write(episodeFile.toPath(), new byte[] { 1, 2, 3, 4 });

        File outsideFile = tmp.newFile("outside.txt");

        // Normal filesDir/downloads/... paths remain allowed.
        File safeDownload = MiniPodFileAccessGuard.resolveSafeChild(filesDir, "downloads/ep2.mp3");
        assertNotNull(safeDownload);
        assertEquals(
            new File(downloadsDir, "ep2.mp3").getCanonicalPath(),
            safeDownload.getCanonicalPath()
        );

        File allowedRel = MiniPodFileAccessGuard.resolveAllowedLocalFile(filesDir, "downloads/ep1.mp3");
        assertNotNull(allowedRel);
        assertEquals(episodeFile.getCanonicalPath(), allowedRel.getCanonicalPath());

        File allowedAbs =
            MiniPodFileAccessGuard.resolveAllowedLocalFile(filesDir, episodeFile.getAbsolutePath());
        assertNotNull(allowedAbs);
        assertEquals(episodeFile.getCanonicalPath(), allowedAbs.getCanonicalPath());

        // Direct and traversed vibe_ota paths rejected in both resolveSafeChild & resolveAllowedLocalFile.
        String[] blockedRelative = new String[] {
            "vibe_ota",
            "vibe_ota/ota-state.json",
            "vibe_ota/bundles/0.1.61/index.html",
            "VIBE_OTA/ota-state.json",
            "Vibe_Ota/bundles/0.1.61/index.html",
            "downloads/../vibe_ota/ota-state.json",
            "../vibe_ota/ota-state.json",
            "downloads\\..\\vibe_ota\\ota-state.json",
            "downloads/ep1.mp3\0.txt",
            "../../etc/hosts",
            ".",
            ""
        };
        for (String path : blockedRelative) {
            assertNull("resolveSafeChild must reject: " + path,
                MiniPodFileAccessGuard.resolveSafeChild(filesDir, path));
            assertNull("resolveAllowedLocalFile must reject: " + path,
                MiniPodFileAccessGuard.resolveAllowedLocalFile(filesDir, path));
        }

        // Absolute vibe_ota, outside filesDir, and file:// URIs rejected.
        String[] blockedAbsolute = new String[] {
            otaState.getAbsolutePath(),
            vibeOtaDir.getAbsolutePath(),
            new File(filesDir, "VIBE_OTA/ota-state.json").getAbsolutePath(),
            outsideFile.getAbsolutePath(),
            filesDir.getAbsolutePath(),
            "file://" + episodeFile.getAbsolutePath(),
            "file://" + otaState.getAbsolutePath(),
            "content://com.android.externalstorage.documents/document/1"
        };
        for (String path : blockedAbsolute) {
            assertNull("resolveSafeChild must reject: " + path,
                MiniPodFileAccessGuard.resolveSafeChild(filesDir, path));
            assertNull("resolveAllowedLocalFile must reject: " + path,
                MiniPodFileAccessGuard.resolveAllowedLocalFile(filesDir, path));
        }

        // Symlink inside downloads pointing to existing vibe_ota file/dir is rejected.
        Path otaDirLink = downloadsDir.toPath().resolve("ota-dir-link");
        Files.createSymbolicLink(otaDirLink, vibeOtaDir.toPath());
        assertNull(MiniPodFileAccessGuard.resolveSafeChild(filesDir, "downloads/ota-dir-link/ota-state.json"));
        assertNull(MiniPodFileAccessGuard.resolveSafeChild(filesDir, "downloads/ota-dir-link/bundles/new/index.html"));
        assertNull(MiniPodFileAccessGuard.resolveAllowedLocalFile(
            filesDir, otaDirLink.resolve("ota-state.json").toString()));

        // Dangling symlink inside downloads pointing to non-existent child inside vibe_ota is rejected.
        Path danglingOtaLink = downloadsDir.toPath().resolve("dangling-ota-link");
        Files.createSymbolicLink(danglingOtaLink, Path.of("../vibe_ota/bundles/9.9.9/index.html"));
        assertNull(MiniPodFileAccessGuard.resolveSafeChild(filesDir, "downloads/dangling-ota-link"));
        assertNull(MiniPodFileAccessGuard.resolveAllowedLocalFile(filesDir, danglingOtaLink.toString()));

        // Symlink escaping outside filesDir is rejected.
        Path outsideLink = downloadsDir.toPath().resolve("outside-link");
        Files.createSymbolicLink(outsideLink, outsideFile.toPath());
        assertNull(MiniPodFileAccessGuard.resolveSafeChild(filesDir, "downloads/outside-link"));
        assertNull(MiniPodFileAccessGuard.resolveAllowedLocalFile(filesDir, outsideLink.toString()));
    }

    @Test
    public void webViewLocalPathGuard_blocksEscapesAndAllowsNormalAssets() throws IOException {
        File filesDir = tmp.newFolder("wv_files");
        File downloadsDir = new File(filesDir, "downloads");
        assertTrue(downloadsDir.mkdirs());
        File vibeOtaDir = new File(filesDir, "vibe_ota");
        assertTrue(vibeOtaDir.mkdirs());
        File otaState = new File(vibeOtaDir, "ota-state.json");
        Files.write(otaState.toPath(), "{\"schema\":1}".getBytes(StandardCharsets.UTF_8));
        File episodeFile = new File(downloadsDir, "ep1.mp3");
        Files.write(episodeFile.toPath(), new byte[] { 1, 2, 3 });
        File outsidePrefs = tmp.newFile("CapacitorStorage.xml");
        Path otaLink = downloadsDir.toPath().resolve("ota-link.json");
        Files.createSymbolicLink(otaLink, otaState.toPath());

        // Normal SPA routes, bundled assets, artwork proxy, downloads, and external SAF URIs pass.
        assertTrue(MiniPodFileAccessGuard.isAllowedWebViewLocalPath("/", "/", filesDir, PKG));
        assertTrue(MiniPodFileAccessGuard.isAllowedWebViewLocalPath(
            "/index.html", "/index.html", filesDir, PKG));
        assertTrue(MiniPodFileAccessGuard.isAllowedWebViewLocalPath(
            "/assets/index-abc123.js", "/assets/index-abc123.js", filesDir, PKG));
        assertTrue(MiniPodFileAccessGuard.isAllowedWebViewLocalPath(
            "/api/image-proxy", "/api/image-proxy", filesDir, PKG));
        assertTrue(MiniPodFileAccessGuard.isAllowedWebViewLocalPath(
            "/_capacitor_file_" + episodeFile.getAbsolutePath(),
            "/_capacitor_file_" + episodeFile.getAbsolutePath(),
            filesDir,
            PKG
        ));
        assertTrue(MiniPodFileAccessGuard.isAllowedWebViewLocalPath(
            "/_capacitor_content_/com.android.externalstorage.documents/document/primary%3Aa.mp3",
            "/_capacitor_content_/com.android.externalstorage.documents/document/primary:a.mp3",
            filesDir,
            PKG
        ));

        // /_capacitor_file_ into vibe_ota, shared_prefs/outside, and symlink into vibe_ota blocked.
        assertFalse(MiniPodFileAccessGuard.isAllowedWebViewLocalPath(
            "/_capacitor_file_" + otaState.getAbsolutePath(),
            "/_capacitor_file_" + otaState.getAbsolutePath(),
            filesDir,
            PKG
        ));
        assertFalse(MiniPodFileAccessGuard.isAllowedWebViewLocalPath(
            "/_capacitor_file_" + new File(filesDir, "VIBE_OTA/ota-state.json").getAbsolutePath(),
            "/_capacitor_file_" + new File(filesDir, "VIBE_OTA/ota-state.json").getAbsolutePath(),
            filesDir,
            PKG
        ));
        assertFalse(MiniPodFileAccessGuard.isAllowedWebViewLocalPath(
            "/_capacitor_file_" + outsidePrefs.getAbsolutePath(),
            "/_capacitor_file_" + outsidePrefs.getAbsolutePath(),
            filesDir,
            PKG
        ));
        assertFalse(MiniPodFileAccessGuard.isAllowedWebViewLocalPath(
            "/_capacitor_file_" + otaLink.toString(),
            "/_capacitor_file_" + otaLink.toString(),
            filesDir,
            PKG
        ));
        assertFalse(MiniPodFileAccessGuard.isAllowedWebViewLocalPath(
            "/%5fcapacitor_file_" + outsidePrefs.getAbsolutePath(),
            "/_capacitor_file_" + outsidePrefs.getAbsolutePath(),
            filesDir,
            PKG
        ));
        assertFalse(MiniPodFileAccessGuard.isAllowedWebViewLocalPath(
            "/foo/_capacitor_file_" + outsidePrefs.getAbsolutePath(),
            "/foo/_capacitor_file_" + outsidePrefs.getAbsolutePath(),
            filesDir,
            PKG
        ));

        // /_capacitor_content_ targeting own FileProvider (including user@ and % encoding) blocked.
        assertFalse(MiniPodFileAccessGuard.isAllowedWebViewLocalPath(
            "/_capacitor_content_/dev.minipod.app.fileprovider/my_cache_images/updates/minipod.apk",
            "/_capacitor_content_/dev.minipod.app.fileprovider/my_cache_images/updates/minipod.apk",
            filesDir,
            PKG
        ));
        assertFalse(MiniPodFileAccessGuard.isAllowedWebViewLocalPath(
            "/_capacitor_content_/0@dev.minipod.app.fileprovider/feedback/log.txt",
            "/_capacitor_content_/0@dev.minipod.app.fileprovider/feedback/log.txt",
            filesDir,
            PKG
        ));
        assertFalse(MiniPodFileAccessGuard.isAllowedWebViewLocalPath(
            "/_capacitor_content_/dev.minipod.app.%66ileprovider/feedback/log.txt",
            "/_capacitor_content_/dev.minipod.app.fileprovider/feedback/log.txt",
            filesDir,
            PKG
        ));

        // OTA BASE_PATH traversal and native-bridge.js web asset requests blocked.
        assertFalse(MiniPodFileAccessGuard.isAllowedWebViewLocalPath(
            "/%2e%2e/ota-state.json", "/../ota-state.json", filesDir, PKG));
        assertFalse(MiniPodFileAccessGuard.isAllowedWebViewLocalPath(
            "/%2e%2e/ota-state.json", "/%2e%2e/ota-state.json", filesDir, PKG));
        assertFalse(MiniPodFileAccessGuard.isAllowedWebViewLocalPath(
            "/assets/../../vibe_ota/ota-state.json",
            "/assets/../../vibe_ota/ota-state.json",
            filesDir,
            PKG
        ));
        assertFalse(MiniPodFileAccessGuard.isAllowedWebViewLocalPath(
            "/native-bridge.js", "/native-bridge.js", filesDir, PKG));
        assertFalse(MiniPodFileAccessGuard.isAllowedWebViewLocalPath(
            "/sub/native-bridge.js", "/sub/native-bridge.js", filesDir, PKG));
    }
}
