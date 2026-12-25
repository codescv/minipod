package dev.minipod.app;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import dev.minipod.app.ota.VibeOtaManager;

/**
 * Capacitor plugin exposing silent next-launch web bundle OTA controls ({@code MiniPodOta}):
 * <ul>
 *   <li>{@link #notifyAppReady(PluginCall)}: confirms the active bundle booted cleanly and cancels
 *       the startup rollback watchdog.</li>
 *   <li>{@link #sync(PluginCall)}: silently checks the signed manifest, downloads &amp; verifies
 *       any newer compatible bundle, and stages it for the next cold launch without reloading.</li>
 *   <li>{@link #getStatus(PluginCall)}: returns current bundled, active, and pending versions.</li>
 *   <li>{@link #resetToBundled(PluginCall)}: clears OTA state so the next launch uses bundled assets.</li>
 * </ul>
 */
@CapacitorPlugin(name = "MiniPodOta")
public class MiniPodOtaPlugin extends Plugin {
    @PluginMethod
    public void notifyAppReady(PluginCall call) {
        try {
            VibeOtaManager.Status status = MiniPodOtaRuntime.notifyAppReady(getContext());
            JSObject ret = new JSObject();
            ret.put("confirmed", true);
            ret.put("bundledVersion", status.bundledVersion);
            ret.put("activeVersion", status.activeVersion);
            ret.put("isOtaActive", status.isOtaActive);
            ret.put("pendingVersion", status.pendingVersion);
            ret.put("nativeBridgeVersion", status.nativeBridgeVersion);
            call.resolve(ret);
        } catch (Exception e) {
            call.reject("notifyAppReady failed: " + e.getMessage(), "ota-error", e);
        }
    }

    @PluginMethod
    public void sync(PluginCall call) {
        MiniPodOtaRuntime.syncExecutor().execute(() -> {
            try {
                VibeOtaManager.SyncResult res = MiniPodOtaRuntime.getManager(getContext()).sync();
                JSObject ret = new JSObject();
                ret.put("status", res.status);
                ret.put("bundledVersion", res.bundledVersion);
                ret.put("activeVersion", res.activeVersion);
                ret.put("pendingVersion", res.pendingVersion);
                ret.put("latestVersion", res.latestVersion);
                if (res.minNativeBridgeVersion != null) {
                    ret.put("minNativeBridgeVersion", res.minNativeBridgeVersion.intValue());
                }
                ret.put("nativeBridgeVersion", res.nativeBridgeVersion);
                if (res.error != null) {
                    ret.put("error", res.error);
                }
                call.resolve(ret);
            } catch (Exception e) {
                call.reject("OTA sync failed: " + e.getMessage(), "ota-error", e);
            }
        });
    }

    @PluginMethod
    public void getStatus(PluginCall call) {
        try {
            VibeOtaManager.Status status = MiniPodOtaRuntime.getManager(getContext()).getStatus();
            JSObject ret = new JSObject();
            ret.put("bundledVersion", status.bundledVersion);
            ret.put("activeVersion", status.activeVersion);
            ret.put("isOtaActive", status.isOtaActive);
            ret.put("pendingVersion", status.pendingVersion);
            ret.put("nativeBridgeVersion", status.nativeBridgeVersion);
            ret.put("manifestUrl", status.manifestUrl);
            call.resolve(ret);
        } catch (Exception e) {
            call.reject("getStatus failed: " + e.getMessage(), "ota-error", e);
        }
    }

    @PluginMethod
    public void resetToBundled(PluginCall call) {
        try {
            MiniPodOtaRuntime.getManager(getContext()).resetToBundled();
            JSObject ret = new JSObject();
            ret.put("ok", true);
            call.resolve(ret);
        } catch (Exception e) {
            call.reject("resetToBundled failed: " + e.getMessage(), "ota-error", e);
        }
    }
}
