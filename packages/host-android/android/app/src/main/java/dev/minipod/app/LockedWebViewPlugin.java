package dev.minipod.app;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

/**
 * Overrides Capacitor's built-in {@code WebView} plugin (registered before
 * {@code super.onCreate} in {@link MainActivity}) so untrusted WebView JS cannot redirect
 * {@code WebViewLocalServer} to arbitrary filesystem directories via {@code setServerBasePath} /
 * {@code setServerAssetPath} / {@code persistServerBasePath} or inspect internal {@code vibe_ota}
 * paths via {@code getServerBasePath}.
 */
@CapacitorPlugin(name = "WebView")
public class LockedWebViewPlugin extends Plugin {
    static final String DISABLED_CODE = "disabled";
    static final String DISABLED_MESSAGE = "WebView server path modification is disabled";

    @PluginMethod
    public void setServerAssetPath(PluginCall call) {
        call.reject(DISABLED_MESSAGE, DISABLED_CODE);
    }

    @PluginMethod
    public void setServerBasePath(PluginCall call) {
        call.reject(DISABLED_MESSAGE, DISABLED_CODE);
    }

    @PluginMethod
    public void persistServerBasePath(PluginCall call) {
        call.reject(DISABLED_MESSAGE, DISABLED_CODE);
    }

    @PluginMethod
    public void getServerBasePath(PluginCall call) {
        JSObject ret = new JSObject();
        ret.put("path", safeServerBasePath());
        call.resolve(ret);
    }

    static String safeServerBasePath() {
        return "";
    }
}
