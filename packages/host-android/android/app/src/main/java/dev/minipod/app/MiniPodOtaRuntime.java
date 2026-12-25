package dev.minipod.app;

import android.app.Activity;
import android.content.Context;
import android.content.SharedPreferences;
import androidx.annotation.Nullable;
import com.getcapacitor.plugin.WebView;
import dev.minipod.app.ota.VibeOtaManager;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * Process-scoped OTA coordinator shared between {@link MainActivity} and {@link MiniPodOtaPlugin}.
 * Runs {@link VibeOtaManager#prepareLaunch()} once per process so Activity recreations never
 * mutate boot-attempt counters or promote staged bundles mid-session, while always returning the
 * manager's live {@link VibeOtaManager#currentLaunchDecision()} after confirmations or watchdog
 * rollbacks. Also owns the background sync executor so Activity teardown never interrupts an
 * in-flight bundle commit.
 */
final class MiniPodOtaRuntime {
    private static final Object LOCK = new Object();
    private static final ExecutorService SYNC_EXECUTOR = Executors.newSingleThreadExecutor(r -> {
        Thread t = new Thread(r, "minipod-ota-sync");
        t.setDaemon(true);
        return t;
    });
    @Nullable private static VibeOtaManager manager;
    private static boolean launchPrepared = false;
    @Nullable private static Runnable readyCallback;

    private MiniPodOtaRuntime() {}

    static VibeOtaManager getManager(Context context) {
        synchronized (LOCK) {
            if (manager == null) {
                manager = MiniPodOtaConfig.createManager(context);
            }
            return manager;
        }
    }

    static ExecutorService syncExecutor() {
        return SYNC_EXECUTOR;
    }

    static VibeOtaManager.LaunchDecision prepareLaunchOnce(Context context) {
        synchronized (LOCK) {
            VibeOtaManager mgr = getManager(context);
            if (!launchPrepared) {
                clearCapacitorPersistedServerPath(context);
                VibeOtaManager.LaunchDecision decision = mgr.prepareLaunch();
                launchPrepared = true;
                return decision;
            }
            return mgr.currentLaunchDecision();
        }
    }

    private static void clearCapacitorPersistedServerPath(Context context) {
        // Ensure Capacitor's own persisted server path cannot override our managed root.
        SharedPreferences prefs = context.getApplicationContext()
            .getSharedPreferences(WebView.WEBVIEW_PREFS_NAME, Activity.MODE_PRIVATE);
        if (prefs.contains(WebView.CAP_SERVER_PATH)) {
            prefs.edit().remove(WebView.CAP_SERVER_PATH).apply();
        }
    }

    static void setOnAppReadyCallback(@Nullable Runnable callback) {
        synchronized (LOCK) {
            readyCallback = callback;
        }
    }

    static void clearOnAppReadyCallback(@Nullable Runnable expected) {
        synchronized (LOCK) {
            if (expected != null && readyCallback == expected) {
                readyCallback = null;
            }
        }
    }

    static VibeOtaManager.Status notifyAppReady(Context context) {
        Runnable cb;
        VibeOtaManager.Status status;
        synchronized (LOCK) {
            status = getManager(context).notifyAppReady();
            cb = readyCallback;
            readyCallback = null;
        }
        if (cb != null) {
            cb.run();
        }
        return status;
    }

    static VibeOtaManager.RollbackResult rollbackUnconfirmedLaunch(Context context, String reason) {
        synchronized (LOCK) {
            VibeOtaManager.RollbackResult result =
                getManager(context).rollbackUnconfirmedLaunch(reason);
            if (!result.needsConfirmation) {
                readyCallback = null;
            }
            return result;
        }
    }

    static void resetToBundled(Context context) {
        Runnable cb;
        synchronized (LOCK) {
            getManager(context).resetToBundled();
            cb = readyCallback;
            readyCallback = null;
        }
        if (cb != null) {
            cb.run();
        }
    }
}
