package dev.minipod.app;

import android.accounts.Account;
import android.accounts.AccountManager;
import android.app.Activity;
import android.content.ActivityNotFoundException;
import android.content.ClipData;
import android.content.ContentResolver;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageInfo;
import android.content.pm.PackageManager;
import android.content.pm.ResolveInfo;
import android.database.Cursor;
import android.net.Uri;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.os.ParcelFileDescriptor;
import android.os.SystemClock;
import android.provider.DocumentsContract;
import android.provider.OpenableColumns;
import android.provider.Settings;
import android.util.Base64;
import androidx.activity.result.ActivityResult;
import androidx.annotation.Nullable;
import androidx.appcompat.app.AppCompatDelegate;
import androidx.core.content.FileProvider;
import androidx.core.content.pm.PackageInfoCompat;
import androidx.core.os.LocaleListCompat;
import androidx.documentfile.provider.DocumentFile;
import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.ActivityCallback;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.google.android.gms.auth.GoogleAuthException;
import com.google.android.gms.auth.GoogleAuthUtil;
import com.google.android.gms.auth.UserRecoverableAuthException;
import com.google.android.gms.auth.api.signin.GoogleSignIn;
import com.google.android.gms.auth.api.signin.GoogleSignInAccount;
import com.google.android.gms.auth.api.signin.GoogleSignInClient;
import com.google.android.gms.auth.api.signin.GoogleSignInOptions;
import com.google.android.gms.common.ConnectionResult;
import com.google.android.gms.common.GoogleApiAvailability;
import com.google.android.gms.common.api.ApiException;
import com.google.android.gms.common.api.CommonStatusCodes;
import com.google.android.gms.common.api.Scope;
import com.google.android.gms.tasks.Tasks;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileNotFoundException;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.io.RandomAccessFile;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.ByteBuffer;
import java.nio.channels.FileChannel;
import java.nio.charset.Charset;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Collections;
import java.util.HashMap;
import java.util.HashSet;
import java.util.Iterator;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.TimeZone;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import okhttp3.Call;
import okhttp3.Credentials;
import okhttp3.Headers;
import okhttp3.HttpUrl;
import okhttp3.MediaType;
import okhttp3.OkHttpClient;
import okhttp3.Request;
import okhttp3.RequestBody;
import okhttp3.Response;
import okhttp3.ResponseBody;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

/**
 * Capacitor native bridge `MiniPod` (`ARCHITECTURE.md §3.2`, `§3.3`, `§8.2`, `§10`):
 *   - `http`: OkHttp manual redirect loop recording `chain: [{status, url, location}]`,
 *     Basic Auth retry (`ISO-8859-1` -> `UTF-8`) + cross-host redirect re-injection, `Range`, `maxBodyBytes`.
 *   - `httpToFile` / `cancelDownload` / `cancelAllDownloads` / `getDownloadSnapshot` /
 *     `ackDownloadResults` / `deleteLocalFile` / `readLocalFileRange`: episode downloads (native
 *     3-slot FIFO queue + auto-retry + `EpisodeDownloadService`, see {@link EpisodeDownloadManager}).
 *   - `safPick` / `safStat` / `safRead` / `safReadRange` / `safWrite` (`rw` + `truncate` + `fsync`) / `safListTree`.
 *   - `media*`: Media3 `PlaybackService` control, marathon queue, sleep timer, and native journal reconciliation.
 *   - `authStatus` / `authGoogleSignIn` / `authClearGoogleAccount`: Google Drive OAuth2 token acquisition.
 */
@CapacitorPlugin(name = "MiniPod")
public class MiniPodPlugin extends Plugin {
    private static final int DEFAULT_MAX_REDIRECTS = 10;
    private static final int DEFAULT_MAX_BODY_BYTES = 25 * 1024 * 1024;
    private static final long DOWNLOAD_PROGRESS_THROTTLE_MS = 250L;
    private static final String AUTH_PREFS_NAME = "minipod_auth";
    private static final String AUTH_PREFS_ACCOUNT_EMAIL = "google_account_email";
    private static final String UPDATER_PREFS = "minipod_updater";
    private static final String KEY_PENDING_APK_PATH = "pending_apk_path";
    private static final String KEY_PENDING_APK_SAVED_AT = "pending_apk_saved_at";
    private static final long PENDING_APK_TTL_MS = 30L * 60L * 1000L;

    private static final ExecutorService STATIC_IO = Executors.newCachedThreadPool();
    private static final DirectInstallCoordinator DIRECT_INSTALL = new DirectInstallCoordinator();
    private static final AtomicBoolean APK_DOWNLOAD_IN_FLIGHT = new AtomicBoolean(false);
    @Nullable private static volatile JSObject pendingLaunchIntent;
    @Nullable private static volatile MiniPodPlugin activeInstance;

    private final DriveAuthCoordinator driveAuthCoordinator = new DriveAuthCoordinator();
    private final ExecutorService ioPool = Executors.newCachedThreadPool();
    private final Handler mainHandler = new Handler(Looper.getMainLooper());
    @Nullable private volatile MiniPodSecretStore secretStore;
    /** Forwards native download events (`download-state` / `download-progress`) to the WebView. */
    private final EpisodeDownloadManager.EventSink downloadSink = this::notifyListeners;

    private final OkHttpClient okHttp = new OkHttpClient.Builder()
        .followRedirects(false)
        .followSslRedirects(false)
        .connectTimeout(20, TimeUnit.SECONDS)
        .readTimeout(30, TimeUnit.SECONDS)
        .writeTimeout(30, TimeUnit.SECONDS)
        .build();

    private final PlaybackService.ServiceEventListener serviceListener =
        new PlaybackService.ServiceEventListener() {
            @Override
            public void onMediaState(JSObject state) {
                notifyListeners("media-state", state);
            }

            @Override
            public void onMediaEnded(JSObject ended) {
                notifyListeners("media-ended", ended);
            }

            @Override
            public void onMediaError(JSObject error) {
                MiniPodDiagLog.shared().record(
                    "PLAYBACK",
                    "media-error " + (error != null ? error.toString() : "unknown")
                );
                notifyListeners("media-error", error);
            }

            @Override
            public void onSleepTimerState(JSObject sleepState) {
                notifyListeners("sleep-timer-state", sleepState);
            }
        };

    @Override
    public void load() {
        super.load();
        activeInstance = this;
        MiniPodDiagLog.shared().record("APP", "MiniPodPlugin loaded");
        PlaybackService.addEventListener(serviceListener);
        EpisodeDownloadManager.get(getContext()).addSink(downloadSink);
    }

    @Override
    protected void handleOnResume() {
        super.handleOnResume();
        // Back in the foreground: Android 15+ resets the `dataSync` FGS budget, so a queue that
        // kept running best-effort after `onTimeout` is promoted again.
        EpisodeDownloadManager.get(getContext()).onAppForeground();
    }

    @Override
    protected void handleOnDestroy() {
        PlaybackService.removeEventListener(serviceListener);
        EpisodeDownloadManager manager = EpisodeDownloadManager.peek();
        if (manager != null) {
            // Downloads keep running natively; results are journaled for the next WebView.
            manager.removeSink(downloadSink);
        }
        if (activeInstance == this) {
            activeInstance = null;
        }
        super.handleOnDestroy();
    }

    // -------------------------------------------------------------------------
    // Launch & Live Intent Routing (`MainActivity` -> JS `'deep-link'`)
    // -------------------------------------------------------------------------

    public static void recordLaunchIntent(@Nullable Intent intent) {
        JSObject parsed = parseIncomingIntent(intent);
        if (parsed != null) {
            pendingLaunchIntent = parsed;
        }
    }

    public static void deliverNewIntent(@Nullable Intent intent) {
        JSObject parsed = parseIncomingIntent(intent);
        if (parsed == null) return;
        MiniPodPlugin plugin = activeInstance;
        if (plugin != null) {
            plugin.notifyListeners("deep-link", parsed, true);
        } else {
            pendingLaunchIntent = parsed;
        }
    }

    @Nullable
    private static JSObject parseIncomingIntent(@Nullable Intent intent) {
        if (intent == null || intent.getAction() == null) return null;
        String action = intent.getAction();
        if (Intent.ACTION_SEND.equals(action)) {
            String text = intent.getStringExtra(Intent.EXTRA_TEXT);
            Uri stream = intent.getParcelableExtra(Intent.EXTRA_STREAM);
            if ((text == null || text.trim().isEmpty()) && stream == null) return null;
            JSObject out = new JSObject();
            out.put("action", "send");
            if (text != null) out.put("text", text);
            if (stream != null) out.put("uri", stream.toString());
            if (intent.getType() != null) out.put("mimeType", intent.getType());
            return out;
        }
        if (Intent.ACTION_VIEW.equals(action)) {
            Uri data = intent.getData();
            if (data == null) return null;
            JSObject out = new JSObject();
            out.put("action", "view");
            out.put("uri", data.toString());
            if (intent.getType() != null) out.put("mimeType", intent.getType());
            return out;
        }
        return null;
    }

    @PluginMethod
    public void getLaunchIntent(PluginCall call) {
        JSObject pending = pendingLaunchIntent;
        pendingLaunchIntent = null;
        JSObject res = new JSObject();
        if (pending == null) {
            res.put("hasIntent", false);
        } else {
            res.put("hasIntent", true);
            if (pending.has("action")) res.put("action", pending.getString("action"));
            if (pending.has("uri")) res.put("uri", pending.getString("uri"));
            if (pending.has("mimeType")) res.put("mimeType", pending.getString("mimeType"));
            if (pending.has("text")) res.put("text", pending.getString("text"));
        }
        call.resolve(res);
    }

    @PluginMethod
    public void openExternal(PluginCall call) {
        String url = call.getString("url");
        if (url == null || url.trim().isEmpty()) {
            call.reject("Missing URL", "invalid-url");
            return;
        }
        try {
            Uri uri = Uri.parse(url.trim());
            String scheme = uri.getScheme();
            if (scheme != null && "mailto".equalsIgnoreCase(scheme)) {
                try {
                    Intent sendToIntent = new Intent(Intent.ACTION_SENDTO, uri);
                    sendToIntent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                    getContext().startActivity(sendToIntent);
                    call.resolve();
                    return;
                } catch (ActivityNotFoundException ignored) {
                    // Fall back to ACTION_VIEW when no SENDTO handler is registered
                }
            }
            Intent intent = new Intent(Intent.ACTION_VIEW, uri);
            intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            getContext().startActivity(intent);
            call.resolve();
        } catch (ActivityNotFoundException e) {
            call.reject("No application can open URL: " + url, "unsupported", e);
        } catch (Exception e) {
            call.reject("Failed to open external URL: " + e.getMessage(), "invalid-url", e);
        }
    }

    private static final long FEEDBACK_CACHE_TTL_MS = 24L * 60L * 60_000L;

    private static final class StagedAttachment {
        final Uri uri;
        final String mimeType;

        StagedAttachment(Uri uri, String mimeType) {
            this.uri = uri;
            this.mimeType = mimeType;
        }
    }

    /**
     * Agent Feedback email supporting 0 attachments ({@code mailto:}), 1 attachment (image OR
     * {@code text/plain} diagnostic log via {@code ACTION_SEND}), and 2+ attachments (image +
     * diagnostic log via {@code ACTION_SEND_MULTIPLE}). Preserves sibling files in
     * {@code cache/feedback/} (only purging entries older than 24 hours).
     */
    @PluginMethod
    public void sendFeedbackEmail(PluginCall call) {
        final String to = call.getString("to", "").trim();
        final String subject = call.getString("subject", "");
        final String body = call.getString("body", "");
        final String attachmentBase64 = call.getString("attachmentBase64");
        final String attachmentName = call.getString("attachmentName");
        final String attachmentMimeType = call.getString("attachmentMimeType");
        final boolean includeLogs = Boolean.TRUE.equals(call.getBoolean("includeLogs", false));
        final String webLogText = call.getString("webLogText");
        final Context context = getContext();

        final boolean hasImage = attachmentBase64 != null && !attachmentBase64.trim().isEmpty();
        MiniPodDiagLog.shared().record(
            "FEEDBACK",
            "sendFeedbackEmail hasImage=" + hasImage + " includeLogs=" + includeLogs
        );

        if (!hasImage && !includeLogs) {
            Uri mailto = Uri.parse(
                "mailto:" + to + "?subject=" + Uri.encode(subject) + "&body=" + Uri.encode(body)
            );
            try {
                Intent sendToIntent = new Intent(Intent.ACTION_SENDTO, mailto);
                sendToIntent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                context.startActivity(sendToIntent);
                JSObject res = new JSObject();
                res.put("ok", true);
                res.put("mode", "mailto");
                call.resolve(res);
            } catch (ActivityNotFoundException e) {
                call.reject("No email application available", "unsupported", e);
            } catch (Exception e) {
                call.reject("Failed to open email app: " + e.getMessage(), "io", e);
            }
            return;
        }

        ioPool.execute(() -> {
            final List<StagedAttachment> staged = new ArrayList<>(2);
            final long nowMs = System.currentTimeMillis();
            try {
                File dir = new File(context.getCacheDir(), "feedback");
                if (!dir.isDirectory() && !dir.mkdirs()) {
                    throw new IOException("Cannot create feedback cache directory");
                }
                purgeStaleFeedbackFiles(dir, nowMs);

                if (hasImage) {
                    String imageMime = FeedbackAttachmentNames.normalizeMime(attachmentMimeType);
                    byte[] bytes = Base64.decode(
                        FeedbackAttachmentNames.stripDataUrlPrefix(attachmentBase64),
                        Base64.DEFAULT
                    );
                    String safeName = FeedbackAttachmentNames.sanitize(attachmentName, imageMime);
                    File outFile = uniqueFeedbackFile(dir, safeName, nowMs);
                    try (FileOutputStream fos = new FileOutputStream(outFile)) {
                        fos.write(bytes);
                    }
                    Uri imageUri = FileProvider.getUriForFile(
                        context,
                        context.getPackageName() + ".fileprovider",
                        outFile
                    );
                    staged.add(new StagedAttachment(imageUri, imageMime));
                }

                if (includeLogs) {
                    List<String> logcatLines = AndroidLogcatReader.shared().readRecent(
                        android.os.Process.myPid(),
                        ProcessLogcatReader.DEFAULT_WINDOW_MS,
                        ProcessLogcatReader.DEFAULT_MAX_LINES,
                        ProcessLogcatReader.DEFAULT_TIMEOUT_MS
                    );
                    MiniPodDiagLog.ExportOptions opts = buildDiagExportOptions(
                        context,
                        subject,
                        body,
                        webLogText,
                        logcatLines
                    );
                    String report = MiniPodDiagLog.shared().buildExport(opts, nowMs);
                    String logName = MiniPodDiagLog.buildAttachmentFileName(
                        "minipod",
                        nowMs,
                        TimeZone.getDefault()
                    );
                    File logFile = uniqueFeedbackFile(dir, logName, nowMs);
                    try (FileOutputStream fos = new FileOutputStream(logFile)) {
                        fos.write(report.getBytes(StandardCharsets.UTF_8));
                    }
                    Uri logUri = FileProvider.getUriForFile(
                        context,
                        context.getPackageName() + ".fileprovider",
                        logFile
                    );
                    staged.add(new StagedAttachment(logUri, "text/plain"));
                }
            } catch (IllegalArgumentException e) {
                call.reject("Invalid feedback attachment: " + e.getMessage(), "invalid-attachment", e);
                return;
            } catch (Exception e) {
                call.reject("Failed to prepare feedback attachment: " + e.getMessage(), "io", e);
                return;
            }

            new Handler(Looper.getMainLooper()).post(
                () -> launchFeedbackEmail(call, context, to, subject, body, staged)
            );
        });
    }

    private static void purgeStaleFeedbackFiles(File dir, long nowMs) {
        File[] existing = dir.listFiles();
        if (existing == null) return;
        for (File f : existing) {
            if (f.isFile() && nowMs - f.lastModified() > FEEDBACK_CACHE_TTL_MS) {
                //noinspection ResultOfMethodCallIgnored
                f.delete();
            }
        }
    }

    private static File uniqueFeedbackFile(File dir, String fileName, long nowMs) {
        File candidate = new File(dir, fileName);
        if (!candidate.exists()) return candidate;
        int dot = fileName.lastIndexOf('.');
        String stem = dot > 0 ? fileName.substring(0, dot) : fileName;
        String ext = dot > 0 ? fileName.substring(dot) : "";
        return new File(dir, stem + "_" + (nowMs % 100000L) + ext);
    }

    private static MiniPodDiagLog.ExportOptions buildDiagExportOptions(
        Context context,
        String subject,
        String body,
        @Nullable String webLogText,
        List<String> logcatLines
    ) {
        MiniPodDiagLog.ExportOptions opts = new MiniPodDiagLog.ExportOptions();
        opts.appDisplayName = "Podcasts";
        opts.projectAlias = "minipod";
        opts.subject = subject != null ? subject : "";
        opts.userTitle = extractTitleFromSubject(subject);
        opts.userDescription = body != null ? body : "";
        opts.osInfo = "Android " + Build.VERSION.RELEASE + " (API " + Build.VERSION.SDK_INT + ")";
        opts.deviceInfo = Build.MANUFACTURER + " " + Build.MODEL;
        opts.locale = Locale.getDefault().toLanguageTag();
        opts.uptimeMs = SystemClock.elapsedRealtime();
        opts.crashFile = CrashLogRecorder.crashFile(context);
        opts.webLogText = webLogText;
        opts.logcatLines = logcatLines;
        try {
            PackageInfo info = context.getPackageManager().getPackageInfo(context.getPackageName(), 0);
            opts.appVersion = info.versionName != null ? info.versionName : "";
            opts.versionCode = PackageInfoCompat.getLongVersionCode(info);
        } catch (Exception ignored) {
            // Leave defaults when PackageInfo unavailable.
        }
        return opts;
    }

    private static String extractTitleFromSubject(@Nullable String subject) {
        if (subject == null) return "";
        String trimmed = subject.trim();
        int bracketEnd = trimmed.indexOf(']');
        if (bracketEnd >= 0 && bracketEnd + 1 < trimmed.length()) {
            return trimmed.substring(bracketEnd + 1).trim();
        }
        return trimmed;
    }

    private void launchFeedbackEmail(
        PluginCall call,
        Context context,
        String to,
        String subject,
        String body,
        List<StagedAttachment> staged
    ) {
        List<String> mimes = new ArrayList<>(staged.size());
        for (StagedAttachment att : staged) {
            mimes.add(att.mimeType);
        }
        List<FeedbackEmailIntentBuilder.SendTarget> targets;
        try {
            targets = resolveFeedbackEmailTargets(context, to, mimes);
        } catch (Exception e) {
            targets = new ArrayList<>();
        }
        List<FeedbackEmailIntentBuilder.Spec> plan =
            FeedbackEmailIntentBuilder.planForAttachments(targets, to, mimes);
        Exception lastError = null;
        for (FeedbackEmailIntentBuilder.Spec spec : plan) {
            Intent send = buildFeedbackSendIntent(context, spec, to, subject, body, staged);
            Intent toStart = send;
            if (spec.strategy == FeedbackEmailIntentBuilder.Strategy.CHOOSER) {
                toStart = Intent.createChooser(
                    send,
                    subject.isEmpty() ? context.getString(R.string.feedback_chooser_title) : subject
                );
                toStart.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_GRANT_READ_URI_PERMISSION);
            }
            try {
                if (spec.packageName != null) {
                    for (StagedAttachment att : staged) {
                        context.grantUriPermission(
                            spec.packageName,
                            att.uri,
                            Intent.FLAG_GRANT_READ_URI_PERMISSION
                        );
                    }
                }
                context.startActivity(toStart);
                JSObject res = new JSObject();
                res.put("ok", true);
                res.put(
                    "mode",
                    spec.strategy == FeedbackEmailIntentBuilder.Strategy.CHOOSER
                        ? "chooser"
                        : (spec.strategy == FeedbackEmailIntentBuilder.Strategy.SENDTO ? "mailto" : "email")
                );
                call.resolve(res);
                return;
            } catch (ActivityNotFoundException | SecurityException e) {
                lastError = e;
            } catch (Exception e) {
                lastError = e;
            }
        }
        if (lastError instanceof ActivityNotFoundException) {
            call.reject("No application can send feedback email", "unsupported", lastError);
        } else {
            call.reject(
                "Failed to open email app: " + (lastError == null ? "unknown" : lastError.getMessage()),
                "io",
                lastError
            );
        }
    }

    /**
     * Resolves concrete email apps from a {@code mailto:} {@code ACTION_SENDTO} probe and queries
     * {@code ACTION_SEND} (1 attachment) or {@code ACTION_SEND_MULTIPLE} (2+ attachments) per app.
     */
    private List<FeedbackEmailIntentBuilder.SendTarget> resolveFeedbackEmailTargets(
        Context context,
        String to,
        List<String> attachmentMimes
    ) {
        PackageManager pm = context.getPackageManager();
        Intent mailtoProbe = new Intent(Intent.ACTION_SENDTO, Uri.parse(FeedbackEmailIntentBuilder.mailtoUri(to)));

        String defaultPackage = null;
        String defaultActivity = null;
        ResolveInfo defaultInfo = pm.resolveActivity(mailtoProbe, PackageManager.MATCH_DEFAULT_ONLY);
        if (defaultInfo != null && defaultInfo.activityInfo != null) {
            defaultPackage = defaultInfo.activityInfo.packageName;
            defaultActivity = defaultInfo.activityInfo.name;
        }

        List<String> candidates = new ArrayList<>();
        Set<String> mailtoActivityNames = new HashSet<>();
        addResolvedPackages(candidates, mailtoActivityNames, pm.queryIntentActivities(mailtoProbe, PackageManager.MATCH_DEFAULT_ONLY));
        addResolvedPackages(candidates, mailtoActivityNames, pm.queryIntentActivities(mailtoProbe, 0));

        List<String> packages = FeedbackEmailIntentBuilder.orderEmailPackages(
            defaultPackage,
            defaultActivity,
            candidates,
            context.getPackageName(),
            true
        );

        return FeedbackEmailIntentBuilder.resolveTargets(
            packages,
            mailtoActivityNames,
            attachmentMimes,
            (pkg, action, probeType) -> {
                Intent probe = new Intent(action);
                probe.setType(probeType);
                probe.setPackage(pkg);
                List<ResolveInfo> sendActivities = pm.queryIntentActivities(probe, PackageManager.MATCH_DEFAULT_ONLY);
                if (sendActivities == null || sendActivities.isEmpty()) {
                    return Collections.emptyList();
                }
                List<String> names = new ArrayList<>(sendActivities.size());
                for (ResolveInfo info : sendActivities) {
                    if (info != null && info.activityInfo != null && pkg.equals(info.activityInfo.packageName)) {
                        names.add(info.activityInfo.name);
                    }
                }
                return names;
            }
        );
    }

    private static void addResolvedPackages(
        List<String> out,
        Set<String> activityNames,
        @Nullable List<ResolveInfo> infos
    ) {
        if (infos == null) return;
        for (ResolveInfo info : infos) {
            if (info != null && info.activityInfo != null && info.activityInfo.packageName != null) {
                String pkg = info.activityInfo.packageName;
                if (!FeedbackEmailIntentBuilder.isConcreteEmailApp(pkg, info.activityInfo.name, null)) continue;
                if (info.activityInfo.name != null) activityNames.add(info.activityInfo.name);
                if (!out.contains(pkg)) out.add(pkg);
            }
        }
    }

    /** Converts a {@link FeedbackEmailIntentBuilder.Spec} into the concrete Android Intent. */
    private static Intent buildFeedbackSendIntent(
        Context context,
        FeedbackEmailIntentBuilder.Spec spec,
        String to,
        String subject,
        String body,
        List<StagedAttachment> staged
    ) {
        if (spec.strategy == FeedbackEmailIntentBuilder.Strategy.SENDTO) {
            Uri mailto = Uri.parse(
                "mailto:" + to + "?subject=" + Uri.encode(subject) + "&body=" + Uri.encode(body)
            );
            Intent sendTo = new Intent(Intent.ACTION_SENDTO, mailto);
            sendTo.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            return sendTo;
        }
        Intent send = new Intent(spec.action);
        if (spec.type != null) send.setType(spec.type);
        if (!to.isEmpty()) send.putExtra(Intent.EXTRA_EMAIL, new String[] { to });
        send.putExtra(Intent.EXTRA_SUBJECT, subject);
        send.putExtra(Intent.EXTRA_TEXT, body);
        if (staged.size() >= 2 || FeedbackEmailIntentBuilder.ACTION_SEND_MULTIPLE.equals(spec.action)) {
            ArrayList<Uri> uris = new ArrayList<>(staged.size());
            for (StagedAttachment att : staged) {
                uris.add(att.uri);
            }
            send.putParcelableArrayListExtra(Intent.EXTRA_STREAM, uris);
            if (!uris.isEmpty()) {
                ClipData clip = ClipData.newRawUri("feedback_attachments", uris.get(0));
                for (int i = 1; i < uris.size(); i++) {
                    clip.addItem(new ClipData.Item(uris.get(i)));
                }
                send.setClipData(clip);
            }
        } else if (staged.size() == 1) {
            Uri uri = staged.get(0).uri;
            send.putExtra(Intent.EXTRA_STREAM, uri);
            send.setClipData(ClipData.newRawUri("feedback_attachments", uri));
        }
        send.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_ACTIVITY_NEW_TASK);
        if (spec.className != null) {
            send.setClassName(spec.packageName, spec.className);
        } else if (spec.packageName != null) {
            send.setPackage(spec.packageName);
        }
        if (spec.hasSelector() && spec.selectorMailto != null) {
            send.setSelector(new Intent(Intent.ACTION_SENDTO, Uri.parse(spec.selectorMailto)));
        }
        return send;
    }

    // -------------------------------------------------------------------------
    // HTTP Client (`MiniPodPlugin.http` + `httpToFile`)
    // -------------------------------------------------------------------------

    private static final class ExecutedHttp {
        final int status;
        final Headers headers;
        final String finalUrl;
        final JSArray chain;
        final byte[] body;

        ExecutedHttp(int status, Headers headers, String finalUrl, JSArray chain, byte[] body) {
            this.status = status;
            this.headers = headers;
            this.finalUrl = finalUrl;
            this.chain = chain;
            this.body = body;
        }
    }

    @PluginMethod
    public void http(PluginCall call) {
        ioPool.execute(() -> {
            String rawUrl = call.getString("url");
            if (rawUrl == null || rawUrl.trim().isEmpty()) {
                call.reject("URL is required", "invalid-url");
                return;
            }

            String method = call.getString("method", "GET");
            if (method == null) method = "GET";
            method = method.toUpperCase(Locale.US);

            int maxRedirects = safeInt(call, "maxRedirects", DEFAULT_MAX_REDIRECTS);
            int maxBodyBytes = safeInt(call, "maxBodyBytes", DEFAULT_MAX_BODY_BYTES);
            int timeoutMs = safeInt(call, "timeoutMs", 30_000);

            Map<String, String> reqHeaders = jsonObjectToMap(call.getObject("headers"));

            JSObject rangeObj = call.getObject("range");
            if (rangeObj != null && rangeObj.has("start")) {
                long start = rangeObj.optLong("start", 0L);
                if (rangeObj.has("end") && !rangeObj.isNull("end")) {
                    long end = rangeObj.optLong("end", 0L);
                    reqHeaders.put("Range", "bytes=" + start + "-" + end);
                } else {
                    reqHeaders.put("Range", "bytes=" + start + "-");
                }
            }

            byte[] reqBodyBytes = null;
            String bodyB64 = call.getString("bodyBase64");
            if (bodyB64 != null && !bodyB64.isEmpty()) {
                reqBodyBytes = Base64.decode(bodyB64, Base64.DEFAULT);
            }

            HttpUrl parsedInitial = HttpUrl.parse(rawUrl.trim());
            if (parsedInitial == null) {
                call.reject("Invalid HTTP URL: " + rawUrl, "invalid-url");
                return;
            }

            String urlUser = !parsedInitial.username().isEmpty() ? parsedInitial.username() : null;
            String urlPass = !parsedInitial.password().isEmpty() ? parsedInitial.password() : "";
            HttpUrl cleanInitialUrl = urlUser != null
                ? parsedInitial.newBuilder().username("").password("").build()
                : parsedInitial;

            String authUser = urlUser;
            String authPass = urlPass;
            JSObject authObj = call.getObject("auth");
            if (authUser == null && authObj != null && authObj.has("username")) {
                authUser = authObj.optString("username", "");
                authPass = authObj.optString("password", "");
            }

            OkHttpClient client = timeoutMs != 30_000
                ? okHttp.newBuilder()
                    .readTimeout(Math.max(1_000, timeoutMs), TimeUnit.MILLISECONDS)
                    .build()
                : okHttp;

            try {
                JSArray fullChain = new JSArray();
                List<HttpUrl> hopLocations = new ArrayList<>();
                ExecutedHttp first = executeRedirectChain(
                    client,
                    cleanInitialUrl,
                    method,
                    reqHeaders,
                    reqBodyBytes,
                    maxRedirects,
                    maxBodyBytes,
                    fullChain,
                    hopLocations
                );

                ExecutedHttp result = first;

                // Basic Auth retry on 401: ISO-8859-1 first, then UTF-8 (`BasicAuthorizationInterceptor` port).
                // Caller-supplied explicit Authorization headers (e.g. Bearer/PAT/WebDAV) are NEVER
                // re-attached across origins or after an HTTPS -> HTTP downgrade.
                if (first.status == 401) {
                    String explicitAuth = findHeaderIgnoreCase(reqHeaders, "Authorization");
                    HttpUrl retryTarget = HttpUrl.parse(first.finalUrl);
                    if (retryTarget == null) retryTarget = cleanInitialUrl;

                    if (explicitAuth != null) {
                        if (MiniPodHttpAuthGuard.canRetryExplicitAuth401(
                            cleanInitialUrl, retryTarget, hopLocations
                        )) {
                            Map<String, String> reattached = new HashMap<>(reqHeaders);
                            removeHeaderIgnoreCase(reattached, "Authorization");
                            reattached.put("Authorization", explicitAuth);
                            result = executeRedirectChain(
                                client,
                                retryTarget,
                                method,
                                reattached,
                                reqBodyBytes,
                                maxRedirects,
                                maxBodyBytes,
                                fullChain,
                                hopLocations
                            );
                        }
                    } else if (authUser != null) {
                        String wwwAuth = String.join(", ", first.headers.values("WWW-Authenticate"));
                        if (MiniPodHttpAuthGuard.canRetryBasicAuth401(
                            cleanInitialUrl, retryTarget, hopLocations, wwwAuth
                        )) {
                            String isoHeader = Credentials.basic(authUser, authPass, StandardCharsets.ISO_8859_1);
                            String utf8Header = Credentials.basic(authUser, authPass, StandardCharsets.UTF_8);

                            Map<String, String> isoHeaders = new HashMap<>(reqHeaders);
                            removeHeaderIgnoreCase(isoHeaders, "Authorization");
                            isoHeaders.put("Authorization", isoHeader);
                            int hopsBeforeIso = hopLocations.size();
                            result = executeRedirectChain(
                                client,
                                retryTarget,
                                method,
                                isoHeaders,
                                reqBodyBytes,
                                maxRedirects,
                                maxBodyBytes,
                                fullChain,
                                hopLocations
                            );

                            if (result.status == 401 && !utf8Header.equals(isoHeader)) {
                                HttpUrl utf8Target = HttpUrl.parse(result.finalUrl);
                                if (utf8Target == null) utf8Target = retryTarget;
                                boolean isoRedirected =
                                    hopLocations.size() > hopsBeforeIso
                                        || !utf8Target.toString().equals(retryTarget.toString());
                                boolean canRetryUtf8 = !isoRedirected
                                    || MiniPodHttpAuthGuard.canRetryBasicAuth401(
                                        cleanInitialUrl,
                                        utf8Target,
                                        hopLocations,
                                        String.join(", ", result.headers.values("WWW-Authenticate"))
                                    );
                                if (canRetryUtf8) {
                                    Map<String, String> utf8Headers = new HashMap<>(reqHeaders);
                                    removeHeaderIgnoreCase(utf8Headers, "Authorization");
                                    utf8Headers.put("Authorization", utf8Header);
                                    result = executeRedirectChain(
                                        client,
                                        utf8Target,
                                        method,
                                        utf8Headers,
                                        reqBodyBytes,
                                        maxRedirects,
                                        maxBodyBytes,
                                        fullChain,
                                        hopLocations
                                    );
                                }
                            }
                        }
                    }
                }

                JSObject respHeaders = new JSObject();
                for (int i = 0; i < result.headers.size(); i++) {
                    respHeaders.put(
                        result.headers.name(i).toLowerCase(Locale.US),
                        result.headers.value(i)
                    );
                }

                JSObject out = new JSObject();
                out.put("status", result.status);
                out.put("headers", respHeaders);
                out.put("finalUrl", result.finalUrl);
                out.put("chain", fullChain);
                out.put("bodyBase64", Base64.encodeToString(result.body, Base64.NO_WRAP));
                if (result.status >= 400) {
                    MiniPodDiagLog.shared().record(
                        "HTTP",
                        method + " " + cleanInitialUrl + " -> status=" + result.status
                    );
                }
                call.resolve(out);
            } catch (BodyTooLargeException e) {
                MiniPodDiagLog.shared().record("HTTP", "body too large: " + cleanInitialUrl);
                call.reject(e.getMessage(), "invalid-argument", e);
            } catch (Exception e) {
                MiniPodDiagLog.shared().record(
                    "HTTP",
                    method + " " + cleanInitialUrl + " failed: " + e.getMessage()
                );
                call.reject(
                    e.getMessage() != null ? e.getMessage() : "HTTP request failed",
                    "network",
                    e
                );
            }
        });
    }

    private static final class BodyTooLargeException extends IOException {
        BodyTooLargeException(String message) {
            super(message);
        }
    }

    private ExecutedHttp executeRedirectChain(
        OkHttpClient client,
        HttpUrl startUrl,
        String initialMethod,
        Map<String, String> baseHeaders,
        @Nullable byte[] initialBody,
        int maxRedirects,
        int maxBodyBytes,
        JSArray chainSink,
        List<HttpUrl> hopLocationsSink
    ) throws IOException {
        HttpUrl currentUrl = startUrl;
        String currentMethod = initialMethod;
        byte[] currentBody = initialBody;
        Map<String, String> currentHeaders = new HashMap<>(baseHeaders);

        for (int hop = 0; hop <= Math.max(0, maxRedirects); hop++) {
            Request.Builder rb = new Request.Builder().url(currentUrl);
            for (Map.Entry<String, String> entry : currentHeaders.entrySet()) {
                rb.header(entry.getKey(), entry.getValue());
            }

            RequestBody okBody = null;
            if (!"GET".equals(currentMethod) && !"HEAD".equals(currentMethod)) {
                String ct = findHeaderIgnoreCase(currentHeaders, "Content-Type");
                MediaType mt = ct != null ? MediaType.parse(ct) : null;
                okBody = RequestBody.create(currentBody != null ? currentBody : new byte[0], mt);
            }
            rb.method(currentMethod, okBody);

            try (Response resp = client.newCall(rb.build()).execute()) {
                int code = resp.code();
                String location = resp.header("Location");
                boolean isRedirect =
                    (code == 301 || code == 302 || code == 303 || code == 307 || code == 308)
                        && location != null
                        && !location.trim().isEmpty();

                if (isRedirect && hop < maxRedirects) {
                    HttpUrl nextUrl = currentUrl.resolve(location.trim());
                    if (nextUrl == null) {
                        throw new IOException("Invalid redirect Location: " + location);
                    }

                    JSObject hopObj = new JSObject();
                    hopObj.put("status", code);
                    hopObj.put("url", currentUrl.toString());
                    hopObj.put("location", nextUrl.toString());
                    chainSink.put(hopObj);
                    hopLocationsSink.add(nextUrl);

                    // Strip Authorization on cross-host or HTTPS -> HTTP downgrade redirects
                    if (!sameOriginHostPort(currentUrl, nextUrl)) {
                        removeHeaderIgnoreCase(currentHeaders, "Authorization");
                    }

                    if (code == 303 || ((code == 301 || code == 302) && "POST".equals(currentMethod))) {
                        currentMethod = "GET";
                        currentBody = null;
                        removeHeaderIgnoreCase(currentHeaders, "Content-Length");
                        removeHeaderIgnoreCase(currentHeaders, "Content-Type");
                    }

                    currentUrl = nextUrl;
                    continue;
                }

                byte[] bodyBytes = "HEAD".equals(currentMethod)
                    ? new byte[0]
                    : readBoundedBody(resp.body(), maxBodyBytes);
                return new ExecutedHttp(
                    code,
                    resp.headers(),
                    currentUrl.toString(),
                    chainSink,
                    bodyBytes
                );
            }
        }

        throw new IOException("Maximum redirects (" + maxRedirects + ") exceeded");
    }

    private static byte[] readBoundedBody(@Nullable ResponseBody body, int maxBytes) throws IOException {
        if (body == null) return new byte[0];
        long declared = body.contentLength();
        if (declared > maxBytes) {
            throw new BodyTooLargeException(
                "Response content-length (" + declared + ") exceeds maxBodyBytes (" + maxBytes + ")"
            );
        }
        try (InputStream in = body.byteStream();
             ByteArrayOutputStream out = new ByteArrayOutputStream(
                 declared > 0 ? (int) Math.min(declared, 65_536) : 8_192
             )) {
            byte[] buf = new byte[8_192];
            int total = 0;
            int n;
            while ((n = in.read(buf)) != -1) {
                total += n;
                if (total > maxBytes) {
                    throw new BodyTooLargeException(
                        "Response body exceeds maxBodyBytes (" + maxBytes + ")"
                    );
                }
                out.write(buf, 0, n);
            }
            return out.toByteArray();
        }
    }

    /**
     * Enqueues an episode download into the process-wide native FIFO queue
     * ({@link EpisodeDownloadManager}: max {@value DownloadQueue#MAX_CONCURRENT_DOWNLOADS} running,
     * automatic Range-resuming retries, `dataSync` foreground service while active) and resolves
     * `{path, size, mime?}` once that episode finishes; rejects `cancelled` on stop or `network`
     * when retries are exhausted. A key already QUEUED / RUNNING joins the existing task (used by
     * the WebView to re-attach after a cold reconnect) instead of restarting the transfer.
     */
    @PluginMethod
    public void httpToFile(PluginCall call) {
        String episodeKey = call.getString("episodeKey");
        String rawUrl = call.getString("url");
        String destPath = call.getString("destPath");
        if (episodeKey == null || rawUrl == null || destPath == null) {
            call.reject("episodeKey, url, and destPath are required", "invalid-argument");
            return;
        }
        File filesDir = getContext().getFilesDir();
        File finalFile = resolveSafeChild(filesDir, destPath);
        if (finalFile == null) {
            call.reject("Invalid destPath outside filesDir", "invalid-argument");
            return;
        }
        Map<String, String> headers = jsonObjectToMap(call.getObject("headers"));
        JSObject authObj = call.getObject("auth");
        String authUser = authObj != null && authObj.has("username")
            ? authObj.optString("username", "")
            : null;
        String authPass = authObj != null ? authObj.optString("password", "") : "";
        String title = call.getString("title");
        // Capacitor gotcha: numbers via `opt()` + `instanceof Number`, never `call.getLong`.
        long enclosureSize = safeLong(call, "enclosureSize", -1L);

        EpisodeDownloadManager.Spec spec = new EpisodeDownloadManager.Spec(
            episodeKey, rawUrl, finalFile, headers, authUser, authPass, title, enclosureSize
        );
        DownloadQueue.Waiter<DownloadTransfer.Result> waiter =
            new DownloadQueue.Waiter<DownloadTransfer.Result>() {
                @Override
                public void onSuccess(DownloadTransfer.Result result) {
                    JSObject res = new JSObject();
                    res.put("path", finalFile.getAbsolutePath());
                    res.put("size", result.size);
                    if (result.contentType != null) res.put("mime", result.contentType);
                    call.resolve(res);
                }

                @Override
                public void onFailure(Throwable error, boolean cancelled) {
                    if (cancelled) {
                        call.reject("Download cancelled", "cancelled");
                        return;
                    }
                    String msg = error != null && error.getMessage() != null
                        ? error.getMessage()
                        : "Episode download failed";
                    String code = error instanceof EpisodeDownloadManager.NotActiveException
                        ? "not-found"
                        : "network";
                    MiniPodDiagLog.shared().record(
                        "DOWNLOAD",
                        "failed ep=" + episodeKey + " code=" + code + " msg=" + msg
                    );
                    call.reject(msg, code, error instanceof Exception ? (Exception) error : null);
                }
            };
        EpisodeDownloadManager manager = EpisodeDownloadManager.get(getContext());
        Boolean attachOnly = call.getBoolean("attachOnly", false);
        if (attachOnly != null && attachOnly) {
            // WebView re-attach after a cold reconnect: never (re)start a finished transfer.
            manager.attach(episodeKey, waiter);
        } else {
            MiniPodDiagLog.shared().record("DOWNLOAD", "enqueue ep=" + episodeKey);
            manager.enqueue(spec, waiter);
        }
    }

    @PluginMethod
    public void cancelDownload(PluginCall call) {
        String episodeKey = call.getString("episodeKey");
        if (episodeKey != null) {
            EpisodeDownloadManager.get(getContext()).cancel(episodeKey);
        }
        call.resolve();
    }

    /** Queue `停止全部`: stops every RUNNING and QUEUED native download. */
    @PluginMethod
    public void cancelAllDownloads(PluginCall call) {
        EpisodeDownloadManager.get(getContext()).cancelAll();
        call.resolve();
    }

    /**
     * Native download state for WebView reconciliation (`visibilitychange` / cold reconnect):
     * active QUEUED / RUNNING entries plus un-acked terminal DONE {path} / FAILED results.
     */
    @PluginMethod
    public void getDownloadSnapshot(PluginCall call) {
        call.resolve(EpisodeDownloadManager.get(getContext()).snapshot());
    }

    @PluginMethod
    public void ackDownloadResults(PluginCall call) {
        List<String> keys = new ArrayList<>();
        JSArray arr = call.getArray("episodeKeys");
        if (arr != null) {
            for (int i = 0; i < arr.length(); i++) {
                Object k = arr.opt(i);
                if (k instanceof String) keys.add((String) k);
            }
        }
        EpisodeDownloadManager.get(getContext()).ack(keys);
        call.resolve();
    }

    @PluginMethod
    public void deleteLocalFile(PluginCall call) {
        String path = call.getString("path");
        if (path == null || path.isEmpty()) {
            call.resolve();
            return;
        }
        ioPool.execute(() -> {
            File target = resolveAllowedLocalFile(path);
            if (target != null && target.exists() && !MiniPodFileAccessGuard.isSymbolicLink(target)) {
                //noinspection ResultOfMethodCallIgnored
                target.delete();
            }
            call.resolve();
        });
    }

    @PluginMethod
    public void readLocalFileRange(PluginCall call) {
        ioPool.execute(() -> {
            String path = call.getString("path");
            long start = safeLong(call, "start", 0L);
            int length = safeInt(call, "length", 262_144);
            if (path == null || length < 0) {
                call.reject("Invalid path or length", "invalid-argument");
                return;
            }
            File file = resolveAllowedLocalFile(path);
            if (file == null || !file.exists()) {
                call.reject("Local file not found: " + path, "not-found");
                return;
            }
            try (RandomAccessFile raf = new RandomAccessFile(file, "r")) {
                long fileLen = raf.length();
                if (start >= fileLen || length == 0) {
                    JSObject empty = new JSObject();
                    empty.put("base64", "");
                    call.resolve(empty);
                    return;
                }
                int toRead = (int) Math.min((long) length, fileLen - start);
                byte[] buf = new byte[toRead];
                raf.seek(start);
                int offset = 0;
                while (offset < toRead) {
                    int n = raf.read(buf, offset, toRead - offset);
                    if (n < 0) break;
                    offset += n;
                }
                byte[] actual = offset == toRead ? buf : java.util.Arrays.copyOf(buf, offset);
                JSObject res = new JSObject();
                res.put("base64", Base64.encodeToString(actual, Base64.NO_WRAP));
                call.resolve(res);
            } catch (IOException e) {
                call.reject("Failed to read local file slice: " + e.getMessage(), "internal", e);
            }
        });
    }

    // -------------------------------------------------------------------------
    // Storage Access Framework (`saf.*`)
    // -------------------------------------------------------------------------

    @PluginMethod
    public void safPick(PluginCall call) {
        String mode = call.getString("mode", "open");
        String mime = call.getString("mime", "*/*");
        String suggestedName = call.getString("suggestedName", "minipod-sync-v1.json");

        Intent intent;
        if ("tree".equals(mode)) {
            intent = new Intent(Intent.ACTION_OPEN_DOCUMENT_TREE);
            intent.addFlags(
                Intent.FLAG_GRANT_READ_URI_PERMISSION
                    | Intent.FLAG_GRANT_WRITE_URI_PERMISSION
                    | Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION
                    | Intent.FLAG_GRANT_PREFIX_URI_PERMISSION
            );
        } else if ("create".equals(mode)) {
            intent = new Intent(Intent.ACTION_CREATE_DOCUMENT);
            intent.addCategory(Intent.CATEGORY_OPENABLE);
            intent.setType(mime != null ? mime : "application/json");
            intent.putExtra(Intent.EXTRA_TITLE, suggestedName);
            intent.addFlags(
                Intent.FLAG_GRANT_READ_URI_PERMISSION
                    | Intent.FLAG_GRANT_WRITE_URI_PERMISSION
                    | Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION
            );
        } else {
            intent = new Intent(Intent.ACTION_OPEN_DOCUMENT);
            intent.addCategory(Intent.CATEGORY_OPENABLE);
            intent.setType(mime != null ? mime : "application/json");
            intent.addFlags(
                Intent.FLAG_GRANT_READ_URI_PERMISSION
                    | Intent.FLAG_GRANT_WRITE_URI_PERMISSION
                    | Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION
            );
        }

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            String initialUri = call.getString("initialUri");
            boolean preferGoogleDrive = Boolean.TRUE.equals(call.getBoolean("preferGoogleDrive", false));
            if (initialUri != null && !initialUri.isEmpty()) {
                intent.putExtra(DocumentsContract.EXTRA_INITIAL_URI, Uri.parse(initialUri));
            } else if (preferGoogleDrive) {
                intent.putExtra(
                    DocumentsContract.EXTRA_INITIAL_URI,
                    Uri.parse("content://com.google.android.apps.docs.storage/root")
                );
            }
        }

        startActivityForResult(call, intent, "onSafPickResult");
    }

    @ActivityCallback
    private void onSafPickResult(PluginCall call, ActivityResult result) {
        if (call == null) return;
        Intent data = result.getData();
        if (result.getResultCode() != Activity.RESULT_OK || data == null || data.getData() == null) {
            JSObject cancelled = new JSObject();
            cancelled.put("cancelled", true);
            call.resolve(cancelled);
            return;
        }

        Uri uri = data.getData();
        int takeFlags = data.getFlags()
            & (Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_GRANT_WRITE_URI_PERMISSION);
        if (takeFlags == 0) {
            takeFlags = Intent.FLAG_GRANT_READ_URI_PERMISSION;
        }
        try {
            getContext().getContentResolver().takePersistableUriPermission(uri, takeFlags);
        } catch (SecurityException ignored) {
            // Some one-shot providers don't support persistable grants; proceed with session grant
        }

        String mode = call.getString("mode", "open");
        String displayName = resolveSafDisplayName(uri, "tree".equals(mode));

        JSObject out = new JSObject();
        out.put("cancelled", false);
        out.put("uri", uri.toString());
        out.put("displayName", displayName);
        call.resolve(out);
    }

    @PluginMethod
    public void safStat(PluginCall call) {
        ioPool.execute(() -> {
            String rawUri = call.getString("uri");
            if (rawUri == null || rawUri.isEmpty()) {
                call.reject("uri is required", "invalid-argument");
                return;
            }
            Uri uri = parseAllowedSafUri(rawUri);
            if (uri == null) {
                call.reject("Unsupported or disallowed SAF URI", "invalid-argument");
                return;
            }
            try {
                String[] projection = new String[] {
                    DocumentsContract.Document.COLUMN_SIZE,
                    DocumentsContract.Document.COLUMN_LAST_MODIFIED,
                    OpenableColumns.DISPLAY_NAME
                };
                try (Cursor cursor = getContext().getContentResolver()
                    .query(uri, projection, null, null, null)) {
                    JSObject res = new JSObject();
                    if (cursor == null || !cursor.moveToFirst()) {
                        res.put("exists", false);
                        call.resolve(res);
                        return;
                    }
                    int sizeIdx = cursor.getColumnIndex(DocumentsContract.Document.COLUMN_SIZE);
                    int mtimeIdx = cursor.getColumnIndex(DocumentsContract.Document.COLUMN_LAST_MODIFIED);
                    int nameIdx = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME);

                    res.put("exists", true);
                    res.put("size", sizeIdx >= 0 && !cursor.isNull(sizeIdx) ? cursor.getLong(sizeIdx) : 0L);
                    res.put("mtimeMs", mtimeIdx >= 0 && !cursor.isNull(mtimeIdx) ? cursor.getLong(mtimeIdx) : 0L);
                    if (nameIdx >= 0 && !cursor.isNull(nameIdx)) {
                        res.put("displayName", cursor.getString(nameIdx));
                    }
                    call.resolve(res);
                }
            } catch (SecurityException se) {
                call.reject("SecurityException: " + se.getMessage(), "sync-auth", se);
            } catch (Exception e) {
                JSObject res = new JSObject();
                res.put("exists", false);
                call.resolve(res);
            }
        });
    }

    @PluginMethod
    public void safRead(PluginCall call) {
        ioPool.execute(() -> {
            String rawUri = call.getString("uri");
            if (rawUri == null || rawUri.isEmpty()) {
                call.reject("uri is required", "invalid-argument");
                return;
            }
            Uri uri = parseAllowedSafUri(rawUri);
            if (uri == null) {
                call.reject("Unsupported or disallowed SAF URI", "invalid-argument");
                return;
            }
            try (InputStream in = getContext().getContentResolver().openInputStream(uri)) {
                if (in == null) {
                    call.reject("FileNotFoundException: stream null for " + rawUri, "not-found");
                    return;
                }
                ByteArrayOutputStream out = new ByteArrayOutputStream(16_384);
                byte[] buf = new byte[8_192];
                int n;
                while ((n = in.read(buf)) != -1) {
                    out.write(buf, 0, n);
                }
                JSObject res = new JSObject();
                res.put("base64", Base64.encodeToString(out.toByteArray(), Base64.NO_WRAP));
                call.resolve(res);
            } catch (SecurityException se) {
                call.reject("SecurityException: " + se.getMessage(), "sync-auth", se);
            } catch (Exception e) {
                call.reject("SAF read failed: " + e.getMessage(), "network", e);
            }
        });
    }

    @PluginMethod
    public void safReadRange(PluginCall call) {
        ioPool.execute(() -> {
            String rawUri = call.getString("uri");
            long start = safeLong(call, "start", 0L);
            int length = safeInt(call, "length", 262_144);
            if (rawUri == null || rawUri.isEmpty() || length < 0) {
                call.reject("Invalid SAF readRange arguments", "invalid-argument");
                return;
            }
            Uri uri = parseAllowedSafUri(rawUri);
            if (uri == null) {
                call.reject("Unsupported or disallowed SAF URI", "invalid-argument");
                return;
            }
            ContentResolver resolver = getContext().getContentResolver();

            try {
                byte[] slice = readSafSlice(resolver, uri, Math.max(0L, start), length);
                JSObject res = new JSObject();
                res.put("base64", Base64.encodeToString(slice, Base64.NO_WRAP));
                call.resolve(res);
            } catch (SecurityException se) {
                call.reject("SecurityException: " + se.getMessage(), "sync-auth", se);
            } catch (Exception e) {
                call.reject("SAF readRange failed: " + e.getMessage(), "network", e);
            }
        });
    }

    private static byte[] readSafSlice(
        ContentResolver resolver,
        Uri uri,
        long start,
        int length
    ) throws IOException {
        if (length == 0) return new byte[0];
        try (ParcelFileDescriptor pfd = resolver.openFileDescriptor(uri, "r")) {
            if (pfd != null && pfd.getStatSize() >= 0) {
                try (FileInputStream fis = new FileInputStream(pfd.getFileDescriptor());
                     FileChannel channel = fis.getChannel()) {
                    long total = channel.size();
                    if (start >= total) return new byte[0];
                    int toRead = (int) Math.min((long) length, total - start);
                    ByteBuffer buf = ByteBuffer.allocate(toRead);
                    channel.position(start);
                    while (buf.hasRemaining()) {
                        int n = channel.read(buf);
                        if (n < 0) break;
                    }
                    int readBytes = buf.position();
                    return readBytes == toRead ? buf.array() : java.util.Arrays.copyOf(buf.array(), readBytes);
                }
            }
        } catch (IOException ignored) {
            // Fall through to stream skip for virtual DocumentsProviders
        }

        try (InputStream in = resolver.openInputStream(uri)) {
            if (in == null) return new byte[0];
            long remainingSkip = start;
            while (remainingSkip > 0) {
                long skipped = in.skip(remainingSkip);
                if (skipped <= 0) {
                    if (in.read() < 0) return new byte[0];
                    remainingSkip -= 1;
                } else {
                    remainingSkip -= skipped;
                }
            }
            byte[] buf = new byte[length];
            int offset = 0;
            while (offset < length) {
                int n = in.read(buf, offset, length - offset);
                if (n < 0) break;
                offset += n;
            }
            return offset == length ? buf : java.util.Arrays.copyOf(buf, offset);
        }
    }

    /**
     * Truncating full-file SAF write (`ARCHITECTURE.md §8.2`) compatible with both local
     * `ExternalStorageProvider` and cloud `DocumentsProvider`s (Google Drive, OneDrive, Nextcloud).
     */
    @PluginMethod
    public void safWrite(PluginCall call) {
        ioPool.execute(() -> {
            String rawUri = call.getString("uri");
            String base64 = call.getString("base64", "");
            if (rawUri == null || rawUri.isEmpty()) {
                call.reject("uri is required", "invalid-argument");
                return;
            }
            Uri uri = parseAllowedSafUri(rawUri);
            if (uri == null) {
                call.reject("Unsupported or disallowed SAF URI", "invalid-argument");
                return;
            }
            byte[] bytes = Base64.decode(base64 != null ? base64 : "", Base64.DEFAULT);

            try {
                writeSafBytes(getContext().getContentResolver(), uri, bytes);
                call.resolve();
            } catch (SecurityException se) {
                MiniPodDiagLog.shared().record("SYNC", "safWrite security error: " + se.getMessage());
                call.reject("SecurityException: " + se.getMessage(), "sync-auth", se);
            } catch (FileNotFoundException fnfe) {
                MiniPodDiagLog.shared().record("SYNC", "safWrite missing file: " + fnfe.getMessage());
                call.reject("FileNotFoundException: " + fnfe.getMessage(), "sync-auth", fnfe);
            } catch (Exception e) {
                MiniPodDiagLog.shared().record("SYNC", "safWrite error: " + e.getMessage());
                call.reject("SAF write failed: " + e.getMessage(), "network", e);
            }
        });
    }

    private static void writeSafBytes(
        ContentResolver resolver,
        Uri uri,
        byte[] bytes
    ) throws IOException {
        OutputStream openedStream = null;
        IOException lastOpenErr = null;
        String[] modes = new String[] { "wt", "rwt", "w", null };
        for (String mode : modes) {
            try {
                openedStream = mode != null
                    ? resolver.openOutputStream(uri, mode)
                    : resolver.openOutputStream(uri);
                if (openedStream != null) {
                    break;
                }
            } catch (SecurityException se) {
                throw se;
            } catch (IllegalArgumentException | FileNotFoundException e) {
                lastOpenErr = new IOException(e.getMessage(), e);
            }
        }

        if (openedStream != null) {
            try (OutputStream out = openedStream) {
                if (out instanceof FileOutputStream) {
                    try {
                        FileChannel ch = ((FileOutputStream) out).getChannel();
                        ch.position(0L);
                        ch.truncate(0L);
                    } catch (Exception ignored) {
                        // Cloud DocumentsProviders may back FileOutputStream with a non-seekable pipe
                    }
                }
                out.write(bytes);
                out.flush();
                if (out instanceof FileOutputStream) {
                    try {
                        FileOutputStream fos = (FileOutputStream) out;
                        fos.getChannel().truncate(bytes.length);
                        fos.getChannel().force(true);
                        fos.getFD().sync();
                    } catch (Exception ignored) {
                        // Cloud DocumentsProviders commit on close() and may not support truncate/fsync
                    }
                }
            }
            return;
        }

        try (ParcelFileDescriptor pfd = resolver.openFileDescriptor(uri, "rw")) {
            if (pfd == null) {
                if (lastOpenErr != null) throw lastOpenErr;
                throw new FileNotFoundException("openOutputStream and openFileDescriptor returned null");
            }
            try (FileOutputStream fos = new FileOutputStream(pfd.getFileDescriptor());
                 FileChannel channel = fos.getChannel()) {
                try {
                    channel.position(0L);
                } catch (Exception ignored) {
                }
                ByteBuffer buffer = ByteBuffer.wrap(bytes);
                while (buffer.hasRemaining()) {
                    channel.write(buffer);
                }
                try {
                    channel.truncate(bytes.length);
                    channel.force(true);
                    pfd.getFileDescriptor().sync();
                } catch (Exception ignored) {
                }
            }
        }
    }

    @PluginMethod
    public void safListTree(PluginCall call) {
        ioPool.execute(() -> {
            String rawTreeUri = call.getString("treeUri");
            if (rawTreeUri == null || rawTreeUri.isEmpty()) {
                call.reject("treeUri is required", "invalid-argument");
                return;
            }
            Uri treeUri = parseAllowedSafUri(rawTreeUri);
            if (treeUri == null) {
                call.reject("Unsupported or disallowed SAF URI", "invalid-argument");
                return;
            }
            try {
                DocumentFile root = DocumentFile.fromTreeUri(getContext(), treeUri);
                if (root == null || !root.exists()) {
                    call.reject("SAF folder does not exist or permission was revoked", "not-found");
                    return;
                }

                JSArray entries = new JSArray();
                for (DocumentFile child : root.listFiles()) {
                    String name = child.getName();
                    if (name == null) continue;
                    JSObject item = new JSObject();
                    item.put("uri", child.getUri().toString());
                    item.put("name", name);
                    item.put("mime", child.getType() != null ? child.getType() : "");
                    item.put("size", child.length());
                    item.put("mtimeMs", child.lastModified());
                    item.put("isDirectory", child.isDirectory());
                    entries.put(item);
                }

                JSObject res = new JSObject();
                res.put("entries", entries);
                call.resolve(res);
            } catch (SecurityException se) {
                call.reject("SecurityException: " + se.getMessage(), "sync-auth", se);
            } catch (Exception e) {
                call.reject("safListTree failed: " + e.getMessage(), "not-found", e);
            }
        });
    }

    // -------------------------------------------------------------------------
    // Media3 PlaybackService Controls (`media.*`)
    // -------------------------------------------------------------------------

    @PluginMethod
    public void mediaLoad(PluginCall call) {
        PlaybackService.TrackSpec spec = parseTrackSpec(call.getData(), true);
        if (spec == null) {
            call.reject("Invalid mediaLoad payload", "invalid-argument");
            return;
        }
        MiniPodDiagLog.shared().record("PLAYBACK", "mediaLoad ep=" + spec.episodeKey);
        PlaybackService.execute(getContext(), true, svc -> {
            JSObject state = svc.loadTrack(spec);
            call.resolve(state);
        });
    }

    @PluginMethod
    public void mediaSetQueue(PluginCall call) {
        JSArray arr = call.getArray("items");
        List<PlaybackService.TrackSpec> specs = new ArrayList<>();
        if (arr != null) {
            for (int i = 0; i < arr.length(); i++) {
                JSONObject raw = arr.optJSONObject(i);
                if (raw != null) {
                    PlaybackService.TrackSpec spec = parseTrackSpec(raw, false);
                    if (spec != null) {
                        specs.add(spec);
                    }
                }
            }
        }
        PlaybackService svc = PlaybackService.peekInstance();
        if (svc == null) {
            // Service stopped (paused in the background / process restarted): keep the persisted
            // queue current for a headless headset / Bluetooth resume (bc737679).
            final Context appCtx = getContext().getApplicationContext();
            ioPool.execute(() -> PlaybackService.persistQueue(appCtx, specs));
            call.resolve();
            return;
        }
        PlaybackService.execute(getContext(), false, s -> {
            s.setQueueTracks(specs);
            call.resolve();
        });
    }

    @PluginMethod
    public void mediaPlay(PluginCall call) {
        MiniPodDiagLog.shared().record("PLAYBACK", "mediaPlay");
        PlaybackService.execute(getContext(), true, svc -> {
            svc.play();
            call.resolve(svc.buildStateObject());
        });
    }

    @PluginMethod
    public void mediaPause(PluginCall call) {
        PlaybackService svc = PlaybackService.peekInstance();
        if (svc == null) {
            call.resolve();
            return;
        }
        PlaybackService.execute(getContext(), false, s -> {
            s.pause();
            call.resolve();
        });
    }

    @PluginMethod
    public void mediaSeekTo(PluginCall call) {
        long pos = safeLong(call, "positionMs", 0L);
        PlaybackService svc = PlaybackService.peekInstance();
        if (svc == null) {
            call.resolve();
            return;
        }
        PlaybackService.execute(getContext(), false, s -> {
            s.seekToMs(pos);
            call.resolve();
        });
    }

    @PluginMethod
    public void mediaSetSpeed(PluginCall call) {
        Double sp = call.getDouble("speed", 1.0);
        float speed = sp != null ? sp.floatValue() : 1.0f;
        PlaybackService svc = PlaybackService.peekInstance();
        if (svc == null) {
            call.resolve();
            return;
        }
        PlaybackService.execute(getContext(), false, s -> {
            s.setSpeed(speed);
            call.resolve();
        });
    }

    @PluginMethod
    public void mediaSetSleepTimer(PluginCall call) {
        String mode = call.getString("mode", "off");
        if (mode == null) mode = "off";
        int minutes = safeInt(call, "minutes", 0);
        long chapterEndMs = safeLong(call, "chapterEndMs", 0L);
        final String resolvedMode = mode;
        PlaybackService svc = PlaybackService.peekInstance();
        if (svc == null) {
            call.resolve();
            return;
        }
        PlaybackService.execute(getContext(), false, s -> {
            s.setSleepTimer(resolvedMode, minutes, chapterEndMs);
            call.resolve();
        });
    }

    @PluginMethod
    public void mediaStop(PluginCall call) {
        PlaybackService svc = PlaybackService.peekInstance();
        if (svc == null) {
            // Nothing running, but a headset / Bluetooth Play could still resume the persisted
            // episode via `MediaButtonReceiver` (bc737679): forget it, like `stopPlayback()`.
            final Context appCtx = getContext().getApplicationContext();
            ioPool.execute(() -> PlaybackService.clearResumeState(appCtx));
            call.resolve();
            return;
        }
        PlaybackService.execute(getContext(), false, s -> {
            s.stopPlayback();
            call.resolve();
        });
    }

    @PluginMethod
    public void mediaGetState(PluginCall call) {
        PlaybackService svc = PlaybackService.peekInstance();
        if (svc == null) {
            // Service was stopped while paused in the background: report the saved paused
            // episode/position instead of wiping the UI back to 0:00.
            JSObject saved = PlaybackService.readSavedIdleState(getContext());
            if (saved != null) {
                call.resolve(saved);
                return;
            }
            JSObject idle = new JSObject();
            idle.put("playing", false);
            idle.put("buffering", false);
            idle.put("positionMs", 0);
            idle.put("speed", 1.0);
            call.resolve(idle);
            return;
        }
        PlaybackService.execute(getContext(), false, s -> call.resolve(s.buildStateObjectForQuery()));
    }

    @PluginMethod
    public void mediaReadJournal(PluginCall call) {
        ioPool.execute(() -> call.resolve(PlaybackService.readJournal(getContext())));
    }

    @PluginMethod
    public void mediaClearJournal(PluginCall call) {
        long upTo = safeLong(call, "upToWallMs", System.currentTimeMillis());
        ioPool.execute(() -> {
            PlaybackService.clearJournal(getContext(), upTo);
            call.resolve();
        });
    }

    @PluginMethod
    public void mediaAckFlush(PluginCall call) {
        PlaybackService.ackFlushStatic();
        call.resolve();
    }

    // -------------------------------------------------------------------------
    // Google Sign-In (`auth.*`) for Google Drive Sync
    // -------------------------------------------------------------------------

    @Nullable
    private String getSavedGoogleAccountEmail() {
        try {
            SharedPreferences prefs =
                getContext().getSharedPreferences(AUTH_PREFS_NAME, Context.MODE_PRIVATE);
            String saved = prefs.getString(AUTH_PREFS_ACCOUNT_EMAIL, null);
            return saved != null && !saved.trim().isEmpty() ? saved.trim() : null;
        } catch (Exception ignored) {
            return null;
        }
    }

    private void saveGoogleAccountEmail(@Nullable String email) {
        if (email == null || email.trim().isEmpty()) return;
        try {
            getContext()
                .getSharedPreferences(AUTH_PREFS_NAME, Context.MODE_PRIVATE)
                .edit()
                .putString(AUTH_PREFS_ACCOUNT_EMAIL, email.trim())
                .apply();
        } catch (Exception ignored) {
            // ignore
        }
    }

    private void clearSavedGoogleAccountEmail() {
        try {
            getContext()
                .getSharedPreferences(AUTH_PREFS_NAME, Context.MODE_PRIVATE)
                .edit()
                .clear()
                .apply();
        } catch (Exception ignored) {
            // ignore
        }
    }

    private GoogleSignInClient buildGoogleSignInClient(List<String> scopes) {
        GoogleSignInOptions.Builder gsoBuilder =
            new GoogleSignInOptions.Builder(GoogleSignInOptions.DEFAULT_SIGN_IN)
                .requestEmail();
        for (String s : scopes) {
            gsoBuilder.requestScopes(new Scope(s));
        }
        return GoogleSignIn.getClient(getContext(), gsoBuilder.build());
    }

    private static void rejectAuthError(PluginCall call, @Nullable DriveAuthCoordinator.AuthError err) {
        if (err == null) {
            call.reject("Google Drive authorization failed", "sync-auth");
            return;
        }
        Exception causeEx = err.cause instanceof Exception ? (Exception) err.cause : null;
        if (causeEx != null) {
            call.reject(err.message, err.code, causeEx);
        } else {
            call.reject(err.message, err.code);
        }
    }

    private static List<String> extractOAuthScopes(PluginCall call) {
        JSArray scopesArr = call.getArray("scopes");
        List<String> scopes = new ArrayList<>();
        if (scopesArr != null) {
            for (int i = 0; i < scopesArr.length(); i++) {
                String s = scopesArr.optString(i, "");
                if (!s.isEmpty()) scopes.add(s);
            }
        }
        if (scopes.isEmpty()) {
            scopes.add("https://www.googleapis.com/auth/drive.appdata");
        }
        return scopes;
    }

    @SuppressWarnings("deprecation")
    private void launchGoogleAccountChooser(
        PluginCall call,
        @Nullable GoogleSignInClient fallbackSignInClient
    ) {
        try {
            Intent chooseIntent = AccountManager.newChooseAccountIntent(
                null,
                null,
                new String[] { "com.google" },
                null,
                null,
                null,
                null
            );
            startActivityForResult(call, chooseIntent, "onGoogleAccountPickedResult");
        } catch (ActivityNotFoundException e) {
            if (fallbackSignInClient != null) {
                startActivityForResult(call, fallbackSignInClient.getSignInIntent(), "onGoogleSignInResult");
            } else {
                launchGoogleDriveSafFallback(call);
            }
        } catch (Exception e) {
            launchGoogleDriveSafFallback(call);
        }
    }

    @PluginMethod
    public void authStatus(PluginCall call) {
        int code = GoogleApiAvailability.getInstance()
            .isGooglePlayServicesAvailable(getContext());
        JSObject res = new JSObject();
        res.put("available", code == ConnectionResult.SUCCESS);
        call.resolve(res);
    }

    @PluginMethod
    public void authClearGoogleAccount(PluginCall call) {
        clearSavedGoogleAccountEmail();
        driveAuthCoordinator.clearAll();

        int gmsStatus = GoogleApiAvailability.getInstance()
            .isGooglePlayServicesAvailable(getContext());
        if (gmsStatus != ConnectionResult.SUCCESS) {
            call.resolve();
            return;
        }

        ioPool.execute(() -> {
            try {
                GoogleSignInOptions gso =
                    new GoogleSignInOptions.Builder(GoogleSignInOptions.DEFAULT_SIGN_IN)
                        .requestEmail()
                        .build();
                GoogleSignInClient signInClient = GoogleSignIn.getClient(getContext(), gso);
                Tasks.await(signInClient.signOut(), 5, TimeUnit.SECONDS);
            } catch (Exception ignored) {
                // Best-effort signOut; saved account preferences and coordinator state are already cleared.
            }
            call.resolve();
        });
    }

    @PluginMethod
    public void authGoogleSignIn(PluginCall call) {
        int gmsStatus = GoogleApiAvailability.getInstance()
            .isGooglePlayServicesAvailable(getContext());
        if (gmsStatus != ConnectionResult.SUCCESS) {
            JSObject unsupported = new JSObject();
            unsupported.put("supported", false);
            call.resolve(unsupported);
            return;
        }

        List<String> scopes = extractOAuthScopes(call);
        Boolean interactiveObj = call.getBoolean("interactive");
        DriveAuthCoordinator.InteractiveMode mode =
            DriveAuthCoordinator.InteractiveMode.fromNullable(interactiveObj);
        String rawHint = call.getString("accountHint");
        String savedEmail = getSavedGoogleAccountEmail();
        DriveAuthCoordinator.AccountResolutionPlan plan =
            DriveAuthCoordinator.planAccountResolution(mode, rawHint, savedEmail);

        if (plan.action == DriveAuthCoordinator.AccountResolutionAction.USE_ACCOUNT
            && plan.accountEmail != null) {
            Account hintedAccount = new Account(plan.accountEmail, "com.google");
            ioPool.execute(() -> resolveAccessTokenForAccount(call, hintedAccount, scopes, mode));
            return;
        }

        GoogleSignInClient signInClient = buildGoogleSignInClient(scopes);
        if (plan.action == DriveAuthCoordinator.AccountResolutionAction.LAUNCH_ACCOUNT_CHOOSER) {
            Activity activity = getActivity();
            if (activity == null) {
                call.reject("Sign-in required in foreground", "sync-auth");
                return;
            }
            activity.runOnUiThread(() -> launchGoogleAccountChooser(call, signInClient));
            return;
        }

        ioPool.execute(() -> {
            try {
                GoogleSignInAccount account = Tasks.await(signInClient.silentSignIn());
                if (account != null && account.getAccount() != null) {
                    resolveAccessTokenForAccount(call, account.getAccount(), scopes, mode);
                    return;
                }
                resolveAccessTokenForAccount(call, account, scopes, mode);
            } catch (Exception silentErr) {
                Throwable cause = DriveAuthCoordinator.unwrapCause(silentErr);
                if (cause instanceof InterruptedException) {
                    Thread.currentThread().interrupt();
                }
                Integer apiStatusCode = (cause instanceof ApiException)
                    ? ((ApiException) cause).getStatusCode()
                    : null;
                Activity activity = getActivity();
                DriveAuthCoordinator.SilentSignInFallbackPlan fallback =
                    DriveAuthCoordinator.onSilentSignInFailed(
                        mode,
                        getSavedGoogleAccountEmail(),
                        activity != null,
                        cause,
                        apiStatusCode
                    );
                if (fallback.action == DriveAuthCoordinator.SilentSignInFallbackAction.USE_SAVED_ACCOUNT
                    && fallback.savedEmail != null) {
                    Account savedAccount = new Account(fallback.savedEmail, "com.google");
                    resolveAccessTokenForAccount(call, savedAccount, scopes, mode);
                    return;
                }
                if (fallback.action == DriveAuthCoordinator.SilentSignInFallbackAction.LAUNCH_ACCOUNT_CHOOSER
                    && activity != null) {
                    activity.runOnUiThread(() -> launchGoogleAccountChooser(call, signInClient));
                    return;
                }
                rejectAuthError(call, fallback.error);
            }
        });
    }

    @ActivityCallback
    private void onGoogleAccountPickedResult(PluginCall call, ActivityResult result) {
        if (call == null) return;
        Intent data = result.getData();
        if (result.getResultCode() != Activity.RESULT_OK || data == null) {
            call.reject("Google Sign-In cancelled", "cancelled");
            return;
        }
        String accountName = data.getStringExtra(AccountManager.KEY_ACCOUNT_NAME);
        String accountType = data.getStringExtra(AccountManager.KEY_ACCOUNT_TYPE);
        if (accountName == null || accountName.trim().isEmpty()) {
            call.reject("No Google account selected", "sync-auth");
            return;
        }
        String cleanEmail = accountName.trim();
        String cleanType = (accountType != null && !accountType.trim().isEmpty())
            ? accountType.trim()
            : "com.google";
        saveGoogleAccountEmail(cleanEmail);
        Account account = new Account(cleanEmail, cleanType);
        List<String> scopes = extractOAuthScopes(call);
        DriveAuthCoordinator.InteractiveMode mode =
            DriveAuthCoordinator.InteractiveMode.fromNullable(call.getBoolean("interactive"));
        ioPool.execute(() -> resolveAccessTokenForAccount(call, account, scopes, mode));
    }

    @ActivityCallback
    private void onGoogleSignInResult(PluginCall call, ActivityResult result) {
        if (call == null) return;
        DriveAuthCoordinator.InteractiveMode mode =
            DriveAuthCoordinator.InteractiveMode.fromNullable(call.getBoolean("interactive"));
        Intent data = result.getData();
        if (data == null) {
            if (result.getResultCode() == Activity.RESULT_CANCELED) {
                call.reject("Google Sign-In cancelled", "cancelled");
            } else if (mode.allowsSafFallback()) {
                Activity activity = getActivity();
                if (activity != null) {
                    activity.runOnUiThread(() -> launchGoogleDriveSafFallback(call));
                } else {
                    call.reject("Google Sign-In failed", "sync-auth");
                }
            } else {
                call.reject("Google Sign-In failed", "sync-auth");
            }
            return;
        }

        List<String> scopes = extractOAuthScopes(call);

        ioPool.execute(() -> {
            try {
                GoogleSignInAccount account =
                    GoogleSignIn.getSignedInAccountFromIntent(data).getResult(ApiException.class);
                resolveAccessTokenForAccount(call, account, scopes, mode);
            } catch (ApiException e) {
                int statusCode = e.getStatusCode();
                if (DriveAuthCoordinator.isTransientNetworkStatusCode(statusCode)) {
                    rejectAuthError(
                        call,
                        DriveAuthCoordinator.classifyApiException(statusCode, e.getMessage(), e)
                    );
                    return;
                }
                if (DriveAuthCoordinator.isCancelledStatusCode(statusCode)) {
                    call.reject("Google Sign-In cancelled", "cancelled", e);
                    return;
                }
                if ((statusCode == CommonStatusCodes.DEVELOPER_ERROR || statusCode == 12500)
                    && mode.allowsUi()) {
                    Activity activity = getActivity();
                    if (activity != null) {
                        activity.runOnUiThread(() -> launchGoogleAccountChooser(call, null));
                        return;
                    }
                }
                rejectAuthError(
                    call,
                    DriveAuthCoordinator.classifyApiException(statusCode, e.getMessage(), e)
                );
            } catch (Exception e) {
                if (result.getResultCode() == Activity.RESULT_CANCELED) {
                    call.reject("Google Sign-In cancelled", "cancelled", e);
                    return;
                }
                rejectAuthError(call, DriveAuthCoordinator.classifyTokenFailure(e));
            }
        });
    }

    private void launchGoogleDriveSafFallback(PluginCall call) {
        String safMode = call.getString("safMode", "create");
        boolean isOpen = "open".equalsIgnoreCase(safMode);
        Intent intent = new Intent(isOpen ? Intent.ACTION_OPEN_DOCUMENT : Intent.ACTION_CREATE_DOCUMENT);
        intent.addCategory(Intent.CATEGORY_OPENABLE);
        intent.setType("application/json");
        if (!isOpen) {
            intent.putExtra(Intent.EXTRA_TITLE, "minipod-sync-v1.json");
        }
        intent.addFlags(
            Intent.FLAG_GRANT_READ_URI_PERMISSION
                | Intent.FLAG_GRANT_WRITE_URI_PERMISSION
                | Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION
        );
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            intent.putExtra(
                DocumentsContract.EXTRA_INITIAL_URI,
                Uri.parse("content://com.google.android.apps.docs.storage/root")
            );
        }
        startActivityForResult(call, intent, "onGoogleDriveSafFallbackResult");
    }

    @ActivityCallback
    private void onGoogleDriveSafFallbackResult(PluginCall call, ActivityResult result) {
        if (call == null) return;
        Intent data = result.getData();
        if (result.getResultCode() != Activity.RESULT_OK || data == null || data.getData() == null) {
            call.reject("Google Drive file selection cancelled", "cancelled");
            return;
        }

        Uri uri = data.getData();
        int takeFlags = data.getFlags()
            & (Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_GRANT_WRITE_URI_PERMISSION);
        if (takeFlags == 0) {
            takeFlags = Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_GRANT_WRITE_URI_PERMISSION;
        }
        try {
            getContext().getContentResolver().takePersistableUriPermission(uri, takeFlags);
        } catch (SecurityException ignored) {
            // Proceed with session grant if provider does not support persistable URI permissions
        }

        String displayName = resolveSafDisplayName(uri, false);
        JSObject out = new JSObject();
        out.put("supported", true);
        out.put("safUri", uri.toString());
        out.put("displayName", displayName);
        call.resolve(out);
    }

    private void resolveAccessTokenForAccount(
        PluginCall call,
        @Nullable GoogleSignInAccount account,
        List<String> scopes,
        DriveAuthCoordinator.InteractiveMode mode
    ) {
        Account androidAccount = account != null ? account.getAccount() : null;
        if (androidAccount == null
            && account != null
            && account.getEmail() != null
            && !account.getEmail().trim().isEmpty()) {
            androidAccount = new Account(account.getEmail().trim(), "com.google");
        }
        if (androidAccount == null) {
            call.reject("Signed-in Google account has no Android Account handle", "sync-auth");
            return;
        }
        resolveAccessTokenForAccount(call, androidAccount, scopes, mode);
    }

    private void resolveAccessTokenForAccount(
        PluginCall call,
        Account androidAccount,
        List<String> scopes,
        DriveAuthCoordinator.InteractiveMode mode
    ) {
        boolean forceRefresh = Boolean.TRUE.equals(call.getBoolean("forceRefresh", false));
        String failedToken = call.getString("previousToken");
        String oauthScope = "oauth2:" + String.join(" ", scopes);
        try {
            DriveAuthCoordinator.TokenResult result = driveAuthCoordinator.acquireToken(
                androidAccount.name,
                oauthScope,
                forceRefresh,
                failedToken,
                new DriveAuthCoordinator.TokenOps() {
                    @Override
                    public String getToken(String email, String scope) throws Exception {
                        return GoogleAuthUtil.getToken(getContext(), androidAccount, scope);
                    }

                    @Override
                    public void clearToken(String token) throws Exception {
                        GoogleAuthUtil.clearToken(getContext(), token);
                    }
                }
            );
            if (result.stateCurrent) {
                saveGoogleAccountEmail(androidAccount.name);
            }
            JSObject out = new JSObject();
            out.put("supported", true);
            out.put("accessToken", result.accessToken);
            out.put("expiresAt", result.expiresAtMs);
            if (androidAccount.name != null && !androidAccount.name.isEmpty()) {
                out.put("accountEmail", androidAccount.name);
            }
            call.resolve(out);
        } catch (UserRecoverableAuthException recoverable) {
            if (!mode.allowsUi()) {
                call.reject("User consent required for Google Drive", "sync-auth", recoverable);
                return;
            }
            Activity activity = getActivity();
            Intent recoverIntent = recoverable.getIntent();
            if (activity == null || recoverIntent == null) {
                call.reject("User consent required for Google Drive", "sync-auth", recoverable);
                return;
            }
            String callId = call.getCallbackId();
            if (!driveAuthCoordinator.tryBeginConsent(callId, androidAccount.name, androidAccount.type, scopes)) {
                call.reject("Google Drive consent is already in progress", "busy", recoverable);
                return;
            }
            activity.runOnUiThread(() -> {
                try {
                    startActivityForResult(call, recoverIntent, "onGoogleConsentResult");
                } catch (Exception launchErr) {
                    driveAuthCoordinator.cancelConsent(callId);
                    call.reject("User consent required for Google Drive", "sync-auth", launchErr);
                }
            });
        } catch (IOException ioErr) {
            rejectAuthError(call, DriveAuthCoordinator.classifyIoException(ioErr));
        } catch (GoogleAuthException | SecurityException authErr) {
            if (mode.allowsSafFallback()) {
                Activity activity = getActivity();
                if (activity != null) {
                    activity.runOnUiThread(() -> launchGoogleDriveSafFallback(call));
                    return;
                }
            }
            call.reject("Failed to obtain Google OAuth token: " + authErr.getMessage(), "sync-auth", authErr);
        } catch (Exception e) {
            rejectAuthError(call, DriveAuthCoordinator.classifyTokenFailure(e));
        }
    }

    @ActivityCallback
    private void onGoogleConsentResult(PluginCall call, ActivityResult result) {
        if (call == null) return;
        DriveAuthCoordinator.PendingConsent pending =
            driveAuthCoordinator.completeConsent(call.getCallbackId());
        if (result.getResultCode() != Activity.RESULT_OK) {
            call.reject("Google Drive consent denied", "sync-auth");
            return;
        }
        Account account = null;
        List<String> scopes;
        if (pending != null) {
            account = new Account(pending.accountEmail, pending.accountType);
            scopes = pending.scopes;
        } else {
            scopes = extractOAuthScopes(call);
            String rawHint = call.getString("accountHint");
            String fallbackEmail = (rawHint != null && !rawHint.trim().isEmpty())
                ? rawHint.trim()
                : getSavedGoogleAccountEmail();
            if (fallbackEmail != null) {
                account = new Account(fallbackEmail, "com.google");
            }
        }
        if (account != null) {
            final Account targetAccount = account;
            final List<String> targetScopes = scopes;
            final DriveAuthCoordinator.InteractiveMode mode =
                DriveAuthCoordinator.InteractiveMode.fromNullable(call.getBoolean("interactive"));
            ioPool.execute(() -> resolveAccessTokenForAccount(call, targetAccount, targetScopes, mode));
            return;
        }
        call.reject("Google Drive sign-in account state lost during consent", "sync-auth");
    }

    // -------------------------------------------------------------------------
    // Native In-App APK Auto-Download & Installer (`downloadAndInstallApk`)
    // -------------------------------------------------------------------------

    /**
     * Streams a GitHub Release APK into {@code <cacheDir>/updates/minipod-<version>.apk} via
     * atomic unique-{@code .tmp} rename under a single-flight guard, following up to 5 HTTPS
     * redirects on allowlisted GitHub hosts, emitting thread-safe {@code apkDownloadProgress}
     * events, verifying ZIP/APK structure + optional {@code SHA256SUMS.txt} + packageName /
     * versionCode + installed signing certificate match, and launching the system installer on the
     * main thread (or persisting pending resume across backgrounding / Android 11+ permission
     * process death).
     */
    @PluginMethod
    public void downloadAndInstallApk(PluginCall call) {
        final String rawUrl = call.getString("url", "");
        final String version = call.getString("version", "latest");
        final long expectedSize = safeLong(call, "expectedSize", -1L);
        final String sha256SumsUrl = call.getString("sha256SumsUrl");
        final String apkName = call.getString("apkName");
        if (rawUrl == null || rawUrl.trim().isEmpty()) {
            call.reject("Missing APK download URL", "invalid-argument");
            return;
        }
        if (!APK_DOWNLOAD_IN_FLIGHT.compareAndSet(false, true)) {
            call.reject("An APK update download is already in progress", "in-progress");
            return;
        }

        final Context appCtx = getContext().getApplicationContext();
        ioPool.execute(() -> {
            try {
                MiniPodDiagLog.shared().record("UPDATE", "downloading APK v=" + version);
                File updatesDir = new File(appCtx.getCacheDir(), "updates");
                ApkUpdaterSupport support = new ApkUpdaterSupport();
                ApkUpdaterSupport.DownloadResult res = support.downloadAndVerifyApk(
                    updatesDir,
                    rawUrl.trim(),
                    version,
                    expectedSize,
                    null,
                    sha256SumsUrl,
                    apkName,
                    tmpFile -> ApkSignatureValidator.validate(appCtx, tmpFile),
                    (downloadedBytes, totalBytes, percent) -> {
                        JSObject progress = new JSObject();
                        progress.put("downloadedBytes", downloadedBytes);
                        progress.put("totalBytes", totalBytes);
                        progress.put("percent", percent);
                        notifyListenersSafe("apkDownloadProgress", progress);
                    }
                );

                mainHandler.post(() -> {
                    try {
                        InstallLaunchOutcome outcome =
                            launchApkInstallerOnMainThread(appCtx, getActivity(), res.apkFile);
                        MiniPodDiagLog.shared().record(
                            "UPDATE",
                            "verified APK bytes=" + res.sizeBytes
                                + " launched=" + outcome.installerLaunched
                                + " needsPermission=" + outcome.needsPermission
                                + " pendingResume=" + outcome.pendingResume
                        );
                        JSObject ret = new JSObject();
                        ret.put("filePath", res.apkFile.getAbsolutePath());
                        ret.put("sizeBytes", res.sizeBytes);
                        ret.put("sha256", res.sha256Hex);
                        ret.put("installerLaunched", outcome.installerLaunched);
                        ret.put("installed", outcome.installerLaunched);
                        ret.put("needsPermission", outcome.needsPermission);
                        ret.put("pendingResume", outcome.pendingResume);
                        call.resolve(ret);
                    } catch (Exception e) {
                        MiniPodDiagLog.shared().record("UPDATE", "installer launch failed: " + e.getMessage());
                        call.reject("Failed to launch APK installer: " + e.getMessage(), "update-failed", e);
                    }
                });
            } catch (Exception e) {
                MiniPodDiagLog.shared().record("UPDATE", "downloadAndInstallApk failed: " + e.getMessage());
                call.reject("APK download failed: " + e.getMessage(), "update-failed", e);
            } finally {
                APK_DOWNLOAD_IN_FLIGHT.set(false);
            }
        });
    }

    /**
     * Re-triggers the Android package installer for an already-downloaded cached APK inside
     * {@code <cacheDir>/updates/}, re-verifying canonical path confinement and signing certs.
     */
    @PluginMethod
    public void installApkFile(PluginCall call) {
        final String filePath = call.getString("filePath", "");
        if (filePath == null || filePath.trim().isEmpty()) {
            call.reject("Missing filePath", "invalid-argument");
            return;
        }
        final Context appCtx = getContext().getApplicationContext();
        ioPool.execute(() -> {
            try {
                File updatesDir = new File(appCtx.getCacheDir(), "updates");
                File apkFile = ApkUpdaterSupport.resolveSafeCachedApk(updatesDir, filePath);
                if (apkFile == null) {
                    call.reject("APK file not found in updates cache", "not-found");
                    return;
                }
                ApkSignatureValidator.validate(appCtx, apkFile);
                mainHandler.post(() -> {
                    try {
                        InstallLaunchOutcome outcome =
                            launchApkInstallerOnMainThread(appCtx, getActivity(), apkFile);
                        JSObject ret = new JSObject();
                        ret.put("filePath", apkFile.getAbsolutePath());
                        ret.put("sizeBytes", apkFile.length());
                        ret.put("installerLaunched", outcome.installerLaunched);
                        ret.put("installed", outcome.installerLaunched);
                        ret.put("needsPermission", outcome.needsPermission);
                        ret.put("pendingResume", outcome.pendingResume);
                        call.resolve(ret);
                    } catch (Exception e) {
                        MiniPodDiagLog.shared().record("UPDATE", "installApkFile launch failed: " + e.getMessage());
                        call.reject("Failed to launch APK installer: " + e.getMessage(), "update-failed", e);
                    }
                });
            } catch (Exception e) {
                MiniPodDiagLog.shared().record("UPDATE", "installApkFile failed: " + e.getMessage());
                call.reject("Failed to launch APK installer: " + e.getMessage(), "update-failed", e);
            }
        });
    }

    /**
     * Called from {@code MainActivity.onResume()} so returning from the "Install unknown apps"
     * settings screen (even after Android 11+ permission-change process restart) or returning to
     * foreground after a backgrounded download automatically launches the system installer without
     * blocking the UI thread.
     */
    public static void resumePendingApkInstall(Activity activity) {
        final Context appCtx = activity.getApplicationContext();
        if (!DIRECT_INSTALL.hasPending()) {
            String persisted = readFreshPersistedPendingApk(appCtx);
            if (persisted != null) {
                DIRECT_INSTALL.restorePendingIfEmpty(persisted);
            }
        }
        if (!DIRECT_INSTALL.hasPending()) {
            return;
        }
        boolean canInstall = canRequestPackageInstallsCompat(appCtx);
        final String consumedPath = DIRECT_INSTALL.consumePendingIfReady(
            canInstall,
            path -> new File(path).isFile()
        );
        if (consumedPath == null) {
            if (canInstall) {
                clearPersistedPendingApk(appCtx);
            }
            return;
        }
        clearPersistedPendingApk(appCtx);

        STATIC_IO.execute(() -> {
            try {
                File updatesDir = new File(appCtx.getCacheDir(), "updates");
                File safeFile = ApkUpdaterSupport.resolveSafeCachedApk(updatesDir, consumedPath);
                if (safeFile == null) {
                    emitApkInstallResumed(consumedPath, false);
                    return;
                }
                ApkSignatureValidator.validate(appCtx, safeFile);
                new Handler(Looper.getMainLooper()).post(() -> {
                    if (activity.isFinishing() || activity.isDestroyed()
                        || (activity instanceof MainActivity && !((MainActivity) activity).isActivityResumed())) {
                        // Activity backgrounded again before validation finished: re-queue cleanly
                        DIRECT_INSTALL.queuePending(safeFile.getAbsolutePath());
                        persistPendingApk(appCtx, safeFile.getAbsolutePath());
                        return;
                    }
                    try {
                        startPackageInstallViewIntent(activity, safeFile);
                        MiniPodDiagLog.shared().record("UPDATE", "auto-resumed APK installer on foreground");
                        emitApkInstallResumed(safeFile.getAbsolutePath(), true);
                    } catch (Exception e) {
                        MiniPodDiagLog.shared().record(
                            "UPDATE",
                            "resumePendingApkInstall start failed: " + e.getMessage()
                        );
                        emitApkInstallResumed(safeFile.getAbsolutePath(), false);
                    }
                });
            } catch (Exception e) {
                MiniPodDiagLog.shared().record(
                    "UPDATE",
                    "resumePendingApkInstall verify failed: " + e.getMessage()
                );
                emitApkInstallResumed(consumedPath, false);
            }
        });
    }

    /**
     * Background startup cleanup of orphaned {@code .apk.tmp} files and already-installed cached
     * APKs ({@code versionCode <= installedVersionCode}) while preserving any active pending APK.
     */
    public static void cleanupStaleUpdateFiles(Context context) {
        final Context appCtx = context.getApplicationContext();
        STATIC_IO.execute(() -> {
            if (APK_DOWNLOAD_IN_FLIGHT.get()) {
                return;
            }
            File updatesDir = new File(appCtx.getCacheDir(), "updates");
            if (!updatesDir.isDirectory()) {
                return;
            }
            String pendingInMem = DIRECT_INSTALL.getPendingApkPath();
            String pendingOnDisk = readFreshPersistedPendingApk(appCtx);
            long installedVersionCode = -1L;
            try {
                PackageInfo pi = appCtx.getPackageManager().getPackageInfo(appCtx.getPackageName(), 0);
                installedVersionCode = PackageInfoCompat.getLongVersionCode(pi);
            } catch (Exception ignored) {}

            synchronized (ApkUpdaterSupport.UPDATES_DIR_LOCK) {
                if (APK_DOWNLOAD_IN_FLIGHT.get()) {
                    return;
                }
                File[] files = updatesDir.listFiles();
                if (files == null) return;
                for (File f : files) {
                    if (f == null || !f.isFile()) continue;
                    String path = f.getAbsolutePath();
                    if (path.equals(pendingInMem) || path.equals(pendingOnDisk)) {
                        continue;
                    }
                    String name = f.getName().toLowerCase(Locale.ROOT);
                    if (name.endsWith(".apk.tmp")) {
                        //noinspection ResultOfMethodCallIgnored
                        f.delete();
                        continue;
                    }
                    if (name.endsWith(".apk") && installedVersionCode > 0) {
                        try {
                            PackageInfo arch = appCtx.getPackageManager().getPackageArchiveInfo(path, 0);
                            if (arch == null
                                || PackageInfoCompat.getLongVersionCode(arch) <= installedVersionCode) {
                                //noinspection ResultOfMethodCallIgnored
                                f.delete();
                            }
                        } catch (Exception ignored) {}
                    }
                }
            }
        });
    }

    private static final class InstallLaunchOutcome {
        final boolean installerLaunched;
        final boolean needsPermission;
        final boolean pendingResume;

        InstallLaunchOutcome(boolean installerLaunched, boolean needsPermission, boolean pendingResume) {
            this.installerLaunched = installerLaunched;
            this.needsPermission = needsPermission;
            this.pendingResume = pendingResume;
        }
    }

    private static InstallLaunchOutcome launchApkInstallerOnMainThread(
        Context appCtx,
        @Nullable Activity activity,
        File apkFile
    ) {
        boolean foregrounded = activity != null
            && !activity.isFinishing()
            && !activity.isDestroyed()
            && (!(activity instanceof MainActivity) || ((MainActivity) activity).isActivityResumed());

        boolean canInstall = canRequestPackageInstallsCompat(appCtx);
        if (!foregrounded) {
            // Avoid silent Android 10+ Background Activity Launch (BAL) drops: queue for onResume.
            DIRECT_INSTALL.queuePending(apkFile.getAbsolutePath());
            persistPendingApk(appCtx, apkFile.getAbsolutePath());
            return new InstallLaunchOutcome(false, !canInstall, true);
        }

        DirectInstallCoordinator.Action action =
            DIRECT_INSTALL.onApkReady(apkFile.getAbsolutePath(), canInstall);
        if (action == DirectInstallCoordinator.Action.REQUEST_PERMISSION) {
            persistPendingApk(appCtx, apkFile.getAbsolutePath());
            try {
                Intent permIntent = new Intent(
                    Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                    Uri.parse("package:" + appCtx.getPackageName())
                );
                try {
                    activity.startActivity(permIntent);
                } catch (ActivityNotFoundException fallbackErr) {
                    Intent fallback = new Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES);
                    activity.startActivity(fallback);
                }
            } catch (RuntimeException e) {
                DIRECT_INSTALL.clearPending();
                clearPersistedPendingApk(appCtx);
                throw e;
            }
            return new InstallLaunchOutcome(false, true, false);
        }
        clearPersistedPendingApk(appCtx);
        startPackageInstallViewIntent(activity, apkFile);
        return new InstallLaunchOutcome(true, false, false);
    }

    private static boolean canRequestPackageInstallsCompat(Context context) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) {
            return true;
        }
        return context.getPackageManager().canRequestPackageInstalls();
    }

    private static void startPackageInstallViewIntent(Context launchContext, File apkFile) {
        Uri apkUri = FileProvider.getUriForFile(
            launchContext,
            launchContext.getPackageName() + ".fileprovider",
            apkFile
        );
        Intent installIntent = new Intent(Intent.ACTION_VIEW);
        installIntent.setDataAndType(apkUri, "application/vnd.android.package-archive");
        int flags = Intent.FLAG_GRANT_READ_URI_PERMISSION;
        if (!(launchContext instanceof Activity)) {
            flags |= Intent.FLAG_ACTIVITY_NEW_TASK;
        }
        installIntent.addFlags(flags);
        launchContext.startActivity(installIntent);
    }

    private void notifyListenersSafe(String eventName, JSObject payload) {
        if (getBridge() != null) {
            getBridge().execute(() -> {
                try {
                    notifyListeners(eventName, payload);
                } catch (Throwable ignored) {}
            });
        }
    }

    private static void emitApkInstallResumed(String filePath, boolean installerLaunched) {
        MiniPodPlugin plugin = activeInstance;
        if (plugin == null) return;
        JSObject ev = new JSObject();
        ev.put("filePath", filePath);
        ev.put("installerLaunched", installerLaunched);
        ev.put("installed", installerLaunched);
        plugin.notifyListenersSafe("apkInstallResumed", ev);
    }

    private static void persistPendingApk(Context appCtx, String apkPath) {
        appCtx.getSharedPreferences(UPDATER_PREFS, Context.MODE_PRIVATE)
            .edit()
            .putString(KEY_PENDING_APK_PATH, apkPath)
            .putLong(KEY_PENDING_APK_SAVED_AT, System.currentTimeMillis())
            .apply();
    }

    @Nullable
    private static String readFreshPersistedPendingApk(Context appCtx) {
        SharedPreferences prefs = appCtx.getSharedPreferences(UPDATER_PREFS, Context.MODE_PRIVATE);
        String path = prefs.getString(KEY_PENDING_APK_PATH, null);
        long savedAt = prefs.getLong(KEY_PENDING_APK_SAVED_AT, 0L);
        if (path == null || path.trim().isEmpty()) {
            return null;
        }
        long age = System.currentTimeMillis() - savedAt;
        if (age < 0L || age > PENDING_APK_TTL_MS) {
            clearPersistedPendingApk(appCtx);
            return null;
        }
        return path;
    }

    private static void clearPersistedPendingApk(Context appCtx) {
        appCtx.getSharedPreferences(UPDATER_PREFS, Context.MODE_PRIVATE)
            .edit()
            .remove(KEY_PENDING_APK_PATH)
            .remove(KEY_PENDING_APK_SAVED_AT)
            .apply();
    }

    // -------------------------------------------------------------------------
    // Utility helpers
    // -------------------------------------------------------------------------

    @Nullable
    private static PlaybackService.TrackSpec parseTrackSpec(JSONObject obj, boolean hasSpeed) {
        String episodeKey = obj.optString("episodeKey", "");
        JSONObject source = obj.optJSONObject("source");
        if (episodeKey.isEmpty() || source == null) return null;

        String kind = source.optString("kind", "url");
        String uriOrPath = "file".equals(kind)
            ? source.optString("path", "")
            : source.optString("url", "");
        if (uriOrPath.isEmpty()) return null;

        String mime = source.has("mime") && !source.isNull("mime") ? source.optString("mime") : null;
        Map<String, String> headers = jsonObjectToMap(source.optJSONObject("headers"));
        long startMs = obj.optLong("startMs", 0L);
        float speed = hasSpeed ? (float) obj.optDouble("speed", 1.0) : 1.0f;
        boolean playWhenReady = obj.optBoolean("playWhenReady", false);

        JSONObject meta = obj.optJSONObject("metadata");
        String title = meta != null ? meta.optString("title", "") : "";
        String artist = meta != null && meta.has("artist") && !meta.isNull("artist")
            ? meta.optString("artist")
            : null;
        String album = meta != null && meta.has("album") && !meta.isNull("album")
            ? meta.optString("album")
            : null;
        String artworkUrl = meta != null && meta.has("artworkUrl") && !meta.isNull("artworkUrl")
            ? meta.optString("artworkUrl")
            : null;
        long durationMs = meta != null ? meta.optLong("durationMs", 0L) : 0L;

        return new PlaybackService.TrackSpec(
            episodeKey,
            kind,
            uriOrPath,
            mime,
            headers,
            startMs,
            speed,
            title,
            artist,
            album,
            artworkUrl,
            durationMs,
            playWhenReady
        );
    }

    private String resolveSafDisplayName(Uri uri, boolean isTree) {
        if (isTree) {
            DocumentFile tree = DocumentFile.fromTreeUri(getContext(), uri);
            if (tree != null && tree.getName() != null) {
                return tree.getName();
            }
            return uri.getLastPathSegment() != null ? uri.getLastPathSegment() : uri.toString();
        }
        try (Cursor c = getContext().getContentResolver().query(
            uri,
            new String[] { OpenableColumns.DISPLAY_NAME },
            null,
            null,
            null
        )) {
            if (c != null && c.moveToFirst()) {
                int idx = c.getColumnIndex(OpenableColumns.DISPLAY_NAME);
                if (idx >= 0 && !c.isNull(idx)) {
                    return c.getString(idx);
                }
            }
        } catch (Exception ignored) {
            // ignore
        }
        return uri.getLastPathSegment() != null ? uri.getLastPathSegment() : uri.toString();
    }

    @Nullable
    private Uri parseAllowedSafUri(@Nullable String rawUri) {
        if (rawUri == null || rawUri.trim().isEmpty()) {
            return null;
        }
        String trimmed = rawUri.trim();
        String pkg = getContext().getPackageName();
        if (!MiniPodFileAccessGuard.isAllowedSafUriString(trimmed, pkg)) {
            return null;
        }
        Uri uri = Uri.parse(trimmed);
        if (uri == null || !ContentResolver.SCHEME_CONTENT.equalsIgnoreCase(uri.getScheme())) {
            return null;
        }
        if (!MiniPodFileAccessGuard.isAllowedSafUri(uri.getScheme(), uri.getAuthority(), pkg)) {
            return null;
        }
        if (uri.getHost() != null
            && !MiniPodFileAccessGuard.isAllowedSafUri(uri.getScheme(), uri.getHost(), pkg)) {
            return null;
        }
        return uri;
    }

    @Nullable
    private File resolveSafeChild(File baseDir, String relativePath) {
        return MiniPodFileAccessGuard.resolveSafeChild(baseDir, relativePath);
    }

    @Nullable
    private File resolveAllowedLocalFile(String pathOrRel) {
        return MiniPodFileAccessGuard.resolveAllowedLocalFile(getContext().getFilesDir(), pathOrRel);
    }

    private static Map<String, String> jsonObjectToMap(@Nullable JSONObject obj) {
        if (obj == null) return new HashMap<>();
        Map<String, String> out = new HashMap<>();
        Iterator<String> it = obj.keys();
        while (it.hasNext()) {
            String k = it.next();
            if (!obj.isNull(k)) {
                out.put(k, obj.optString(k, ""));
            }
        }
        return out;
    }

    @Nullable
    private static String findHeaderIgnoreCase(Map<String, String> headers, String target) {
        for (Map.Entry<String, String> e : headers.entrySet()) {
            if (e.getKey().equalsIgnoreCase(target)) {
                return e.getValue();
            }
        }
        return null;
    }

    private static void removeHeaderIgnoreCase(Map<String, String> headers, String target) {
        Iterator<String> it = headers.keySet().iterator();
        while (it.hasNext()) {
            if (it.next().equalsIgnoreCase(target)) {
                it.remove();
            }
        }
    }

    private static int safeInt(PluginCall call, String key, int fallback) {
        JSObject data = call.getData();
        if (data == null || !data.has(key) || data.isNull(key)) {
            return fallback;
        }
        Object raw = data.opt(key);
        if (raw instanceof Number) {
            return ((Number) raw).intValue();
        }
        if (raw instanceof String) {
            try {
                return (int) Math.round(Double.parseDouble(((String) raw).trim()));
            } catch (NumberFormatException ignored) {
                return fallback;
            }
        }
        return data.optInt(key, fallback);
    }

    private static long safeLong(PluginCall call, String key, long fallback) {
        JSObject data = call.getData();
        if (data == null || !data.has(key) || data.isNull(key)) {
            return fallback;
        }
        Object raw = data.opt(key);
        if (raw instanceof Number) {
            return ((Number) raw).longValue();
        }
        if (raw instanceof String) {
            try {
                return Math.round(Double.parseDouble(((String) raw).trim()));
            } catch (NumberFormatException ignored) {
                return fallback;
            }
        }
        return data.optLong(key, fallback);
    }

    private static boolean sameOriginHostPort(HttpUrl a, HttpUrl b) {
        return MiniPodHttpAuthGuard.sameOriginHostPort(a, b);
    }

    private MiniPodSecretStore getSecretStore() {
        MiniPodSecretStore existing = secretStore;
        if (existing != null) {
            return existing;
        }
        synchronized (this) {
            if (secretStore == null) {
                secretStore = MiniPodSecretStore.createDefault(getContext());
            }
            return secretStore;
        }
    }

    @PluginMethod
    public void secretGet(PluginCall call) {
        String key = call.getString("key");
        if (!MiniPodSecretStore.isSecretKey(key)) {
            call.reject("Secret key must start with " + MiniPodSecretStore.KEY_PREFIX, "invalid-argument");
            return;
        }
        ioPool.execute(() -> {
            try {
                String value = getSecretStore().get(key);
                JSObject ret = new JSObject();
                ret.put("value", value == null ? JSObject.NULL : value);
                call.resolve(ret);
            } catch (Exception e) {
                call.reject("Encrypted secret read failed: " + e.getMessage(), "secret-store", e);
            }
        });
    }

    @PluginMethod
    public void secretSet(PluginCall call) {
        String key = call.getString("key");
        if (!MiniPodSecretStore.isSecretKey(key)) {
            call.reject("Secret key must start with " + MiniPodSecretStore.KEY_PREFIX, "invalid-argument");
            return;
        }
        String value = call.getString("value", "");
        ioPool.execute(() -> {
            try {
                getSecretStore().set(key, value);
                call.resolve();
            } catch (Exception e) {
                call.reject("Encrypted secret write failed: " + e.getMessage(), "secret-store", e);
            }
        });
    }

    @PluginMethod
    public void secretRemove(PluginCall call) {
        String key = call.getString("key");
        if (!MiniPodSecretStore.isSecretKey(key)) {
            call.reject("Secret key must start with " + MiniPodSecretStore.KEY_PREFIX, "invalid-argument");
            return;
        }
        ioPool.execute(() -> {
            try {
                getSecretStore().remove(key);
                call.resolve();
            } catch (Exception e) {
                call.reject("Encrypted secret remove failed: " + e.getMessage(), "secret-store", e);
            }
        });
    }

    @PluginMethod
    public void setUiLanguage(PluginCall call) {
        String language = call.getString("language", "system");
        String tags = UiLanguageLocale.toLanguageTags(language);
        LocaleListCompat desired = tags.isEmpty()
            ? LocaleListCompat.getEmptyLocaleList()
            : LocaleListCompat.forLanguageTags(tags);
        new Handler(Looper.getMainLooper()).post(() -> {
            try {
                LocaleListCompat current = AppCompatDelegate.getApplicationLocales();
                if (!desired.toLanguageTags().equals(current.toLanguageTags())) {
                    AppCompatDelegate.setApplicationLocales(desired);
                }
                call.resolve();
            } catch (Exception e) {
                call.reject("Failed to apply UI language: " + e.getMessage(), "internal", e);
            }
        });
    }
}
