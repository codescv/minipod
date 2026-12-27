package dev.minipod.app;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertTrue;

import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.io.File;
import java.lang.reflect.Method;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import org.junit.Test;

/**
 * Verifies Android host security configuration invariants:
 * <ul>
 *   <li>{@link LockedWebViewPlugin} shadows Capacitor's built-in {@code WebView} plugin and
 *       exposes locked overrides for all 4 methods without leaking internal paths.</li>
 *   <li>{@code MainActivity} registers {@link LockedWebViewPlugin} before {@code super.onCreate}
 *       and installs a {@code ServiceWorkerController} local-path guard.</li>
 *   <li>{@code file_paths.xml} removes wildcard {@code path="."} grants and keeps only
 *       {@code updates/} and {@code feedback/}.</li>
 *   <li>{@code capacitor.config.ts} disables {@code resolveServiceWorkerRequests}.</li>
 * </ul>
 */
public class MiniPodSecurityConfigTest {
    private static File projectFile(String relPath) {
        File direct = new File(relPath);
        if (direct.isFile()) return direct;
        File fromApp = new File("src/main/" + relPath);
        if (fromApp.isFile()) return fromApp;
        return new File("app/src/main/" + relPath);
    }

    @Test
    public void lockedWebViewPluginShadowsCoreWebViewPluginMethods() throws Exception {
        CapacitorPlugin ann = LockedWebViewPlugin.class.getAnnotation(CapacitorPlugin.class);
        assertNotNull(ann);
        assertEquals("WebView", ann.name());

        for (String methodName : new String[] {
            "setServerAssetPath",
            "setServerBasePath",
            "persistServerBasePath",
            "getServerBasePath"
        }) {
            Method m = LockedWebViewPlugin.class.getDeclaredMethod(methodName, PluginCall.class);
            assertNotNull("Expected @PluginMethod on " + methodName, m.getAnnotation(PluginMethod.class));
        }
        assertEquals("", LockedWebViewPlugin.safeServerBasePath());
    }

    @Test
    public void mainActivityRegistersLockedWebViewPluginBeforeSuperOnCreateAndGuardsServiceWorkers()
        throws Exception {
        File mainActivity = projectFile("java/dev/minipod/app/MainActivity.java");
        assertTrue("Missing MainActivity.java at " + mainActivity.getAbsolutePath(), mainActivity.isFile());
        String src = new String(Files.readAllBytes(mainActivity.toPath()), StandardCharsets.UTF_8);

        int registerIdx = src.indexOf("registerPlugin(LockedWebViewPlugin.class)");
        int superIdx = src.indexOf("super.onCreate(savedInstanceState)");
        assertTrue("MainActivity must register LockedWebViewPlugin", registerIdx >= 0);
        assertTrue("LockedWebViewPlugin must register before super.onCreate", registerIdx < superIdx);
        assertTrue(
            "MainActivity must install ServiceWorkerController guard",
            src.contains("ServiceWorkerController.getInstance().setServiceWorkerClient")
        );
    }

    @Test
    public void filePathsXmlExposesOnlyFeedbackAndUpdatesWithoutWildcardDot() throws Exception {
        File xml = projectFile("res/xml/file_paths.xml");
        assertTrue("Missing file_paths.xml at " + xml.getAbsolutePath(), xml.isFile());
        String content = new String(Files.readAllBytes(xml.toPath()), StandardCharsets.UTF_8);

        assertFalse("file_paths.xml must not expose path=\".\"", content.contains("path=\".\""));
        assertFalse("file_paths.xml must not expose external-path root", content.contains("<external-path"));
        assertTrue(content.contains("name=\"apk_updates\" path=\"updates/\""));
        assertTrue(content.contains("name=\"feedback\" path=\"feedback/\""));
    }

    @Test
    public void capacitorConfigDisablesServiceWorkerRequestResolution() throws Exception {
        File capConfig = new File("../../capacitor.config.ts");
        if (!capConfig.isFile()) {
            capConfig = new File("../capacitor.config.ts");
        }
        assertTrue("Missing capacitor.config.ts at " + capConfig.getAbsolutePath(), capConfig.isFile());
        String ts = new String(Files.readAllBytes(capConfig.toPath()), StandardCharsets.UTF_8);
        assertTrue(ts.contains("resolveServiceWorkerRequests: false"));
    }
}
