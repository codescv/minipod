package dev.minipod.app;

import androidx.annotation.Nullable;
import java.io.IOException;
import java.util.ArrayList;
import java.util.Collections;
import java.util.HashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ExecutionException;

/**
 * Pure-Java (Android-free, JVM unit-testable) coordinator for Google Drive OAuth2 acquisition:
 *
 * <ul>
 *   <li>Tri-state {@link InteractiveMode}: explicit {@code interactive=false} (strictly silent,
 *       zero UI / SAF launches), explicit {@code interactive=true} (user-initiated, skips saved
 *       account &amp; {@code silentSignIn} when no explicit {@code accountHint} is supplied so
 *       Disconnect -&gt; Reconnect can reliably switch accounts), and omitted/{@code null} (legacy
 *       compatibility preserving the {@code 6f5933d} SAF fallback during setup).</li>
 *   <li>Per-{@code (accountEmail, oauthScope)} single-flight token acquisition &amp; refresh
 *       coalescing so concurrent HTTP 401 retries issue ONE refresh instead of racing.</li>
 *   <li>Stale-token-safe {@code clearToken}: never invalidates a newer token that another
 *       concurrent caller already refreshed past {@code failedToken}.</li>
 *   <li>Serialized per-call interactive consent tracking, eliminating the race where background
 *       silent sync clobbers a single shared {@code pendingConsentAccount}.</li>
 *   <li>Locale-independent ASCII English {@code "network"} classification for {@link IOException}
 *       and transient Play Services {@code CommonStatusCodes}.</li>
 * </ul>
 */
final class DriveAuthCoordinator {

    static final long DEFAULT_TOKEN_TTL_MS = 50L * 60_000L;
    static final long DEFAULT_CACHE_REUSE_BUFFER_MS = 60_000L;
    static final long DEFAULT_CONSENT_TIMEOUT_MS = 5L * 60_000L;

    // Numeric equivalents of Google Play Services CommonStatusCodes / GoogleSignInStatusCodes
    // so this coordinator stays pure-Java without depending on Android stubs.
    static final int STATUS_NETWORK_ERROR = 7;
    static final int STATUS_INTERNAL_ERROR = 8;
    static final int STATUS_DEVELOPER_ERROR = 10;
    static final int STATUS_INTERRUPTED = 14;
    static final int STATUS_TIMEOUT = 15;
    static final int STATUS_CANCELED = 16;
    static final int STATUS_SIGN_IN_FAILED = 12500;
    static final int STATUS_SIGN_IN_CANCELLED = 12501;

    interface Clock {
        long nowMs();
    }

    interface TokenOps {
        String getToken(String accountEmail, String oauthScope) throws Exception;
        void clearToken(String token) throws Exception;
    }

    enum InteractiveMode {
        /** Explicit {@code interactive: false}: strictly silent, never launch any UI or SAF picker. */
        SILENT,
        /** Explicit {@code interactive: true}: user-initiated interactive authorization. */
        INTERACTIVE,
        /** {@code interactive} omitted ({@code null}): legacy compat preserving 6f5933d SAF fallback. */
        LEGACY_UNSPECIFIED;

        static InteractiveMode fromNullable(@Nullable Boolean interactive) {
            if (interactive == null) {
                return LEGACY_UNSPECIFIED;
            }
            return interactive ? INTERACTIVE : SILENT;
        }

        boolean allowsUi() {
            return this != SILENT;
        }

        boolean allowsSafFallback() {
            return this != SILENT;
        }
    }

    enum AccountResolutionAction {
        USE_ACCOUNT,
        TRY_SILENT_SIGN_IN,
        LAUNCH_ACCOUNT_CHOOSER
    }

    static final class AccountResolutionPlan {
        final AccountResolutionAction action;
        @Nullable final String accountEmail;

        AccountResolutionPlan(AccountResolutionAction action, @Nullable String accountEmail) {
            this.action = action;
            this.accountEmail = accountEmail;
        }
    }

    enum SilentSignInFallbackAction {
        USE_SAVED_ACCOUNT,
        LAUNCH_ACCOUNT_CHOOSER,
        REJECT_NETWORK,
        REJECT_CANCELLED,
        REJECT_SYNC_AUTH
    }

    static final class SilentSignInFallbackPlan {
        final SilentSignInFallbackAction action;
        @Nullable final String savedEmail;
        @Nullable final AuthError error;

        SilentSignInFallbackPlan(
            SilentSignInFallbackAction action,
            @Nullable String savedEmail,
            @Nullable AuthError error
        ) {
            this.action = action;
            this.savedEmail = savedEmail;
            this.error = error;
        }
    }

    static final class AuthError {
        final String code;
        final String message;
        @Nullable final Throwable cause;

        AuthError(String code, String message, @Nullable Throwable cause) {
            this.code = code;
            this.message = message;
            this.cause = cause;
        }
    }

    static final class TokenResult {
        final String accessToken;
        final long expiresAtMs;
        final String accountEmail;
        final boolean reusedFromCache;
        /** True iff {@link #clearAll()} did not run while this acquisition was in flight. */
        final boolean stateCurrent;

        TokenResult(
            String accessToken,
            long expiresAtMs,
            String accountEmail,
            boolean reusedFromCache,
            boolean stateCurrent
        ) {
            this.accessToken = accessToken;
            this.expiresAtMs = expiresAtMs;
            this.accountEmail = accountEmail;
            this.reusedFromCache = reusedFromCache;
            this.stateCurrent = stateCurrent;
        }
    }

    static final class PendingConsent {
        final String callId;
        final String accountEmail;
        final String accountType;
        final List<String> scopes;
        final long startedAtMs;

        PendingConsent(
            String callId,
            String accountEmail,
            String accountType,
            List<String> scopes,
            long startedAtMs
        ) {
            this.callId = callId;
            this.accountEmail = accountEmail;
            this.accountType = accountType;
            this.scopes = scopes;
            this.startedAtMs = startedAtMs;
        }
    }

    private static final class CachedTokenEntry {
        final String token;
        final long expiresAtMs;

        CachedTokenEntry(String token, long expiresAtMs) {
            this.token = token;
            this.expiresAtMs = expiresAtMs;
        }
    }

    private static final class InFlightRequest {
        final boolean forceRefresh;
        final CompletableFuture<TokenResult> future = new CompletableFuture<>();

        InFlightRequest(boolean forceRefresh) {
            this.forceRefresh = forceRefresh;
        }
    }

    private final Clock clock;
    private final long tokenTtlMs;
    private final long cacheReuseBufferMs;
    private final long consentTimeoutMs;
    private final Object lock = new Object();

    private final Map<String, CachedTokenEntry> cachedTokens = new HashMap<>();
    private final Map<String, InFlightRequest> inFlight = new HashMap<>();
    @Nullable private PendingConsent activeConsent;
    private long clearEpoch = 0L;

    DriveAuthCoordinator() {
        this(
            System::currentTimeMillis,
            DEFAULT_TOKEN_TTL_MS,
            DEFAULT_CACHE_REUSE_BUFFER_MS,
            DEFAULT_CONSENT_TIMEOUT_MS
        );
    }

    DriveAuthCoordinator(
        Clock clock,
        long tokenTtlMs,
        long cacheReuseBufferMs,
        long consentTimeoutMs
    ) {
        this.clock = clock;
        this.tokenTtlMs = tokenTtlMs;
        this.cacheReuseBufferMs = cacheReuseBufferMs;
        this.consentTimeoutMs = consentTimeoutMs;
    }

    // -------------------------------------------------------------------------
    // Tri-state interactive planning & error classification (pure stateless)
    // -------------------------------------------------------------------------

    static AccountResolutionPlan planAccountResolution(
        InteractiveMode mode,
        @Nullable String rawAccountHint,
        @Nullable String savedAccountEmail
    ) {
        String hint = trimToNull(rawAccountHint);
        if (hint != null) {
            return new AccountResolutionPlan(AccountResolutionAction.USE_ACCOUNT, hint);
        }
        if (mode == InteractiveMode.INTERACTIVE) {
            // Explicit interactive sign-in without an explicit hint must skip saved prefs and
            // silentSignIn() so Disconnect -> Reconnect reliably opens the account chooser.
            return new AccountResolutionPlan(AccountResolutionAction.LAUNCH_ACCOUNT_CHOOSER, null);
        }
        String saved = trimToNull(savedAccountEmail);
        if (saved != null) {
            return new AccountResolutionPlan(AccountResolutionAction.USE_ACCOUNT, saved);
        }
        return new AccountResolutionPlan(AccountResolutionAction.TRY_SILENT_SIGN_IN, null);
    }

    static SilentSignInFallbackPlan onSilentSignInFailed(
        InteractiveMode mode,
        @Nullable String savedAccountEmail,
        boolean hasActivity,
        Throwable error,
        @Nullable Integer apiStatusCode
    ) {
        Throwable cause = unwrapCause(error);
        if (cause instanceof IOException) {
            return new SilentSignInFallbackPlan(
                SilentSignInFallbackAction.REJECT_NETWORK,
                null,
                classifyIoException((IOException) cause)
            );
        }
        if (cause instanceof InterruptedException) {
            return new SilentSignInFallbackPlan(
                SilentSignInFallbackAction.REJECT_NETWORK,
                null,
                new AuthError("network", "Google Drive OAuth network error: interrupted", cause)
            );
        }
        if (apiStatusCode != null) {
            if (isTransientNetworkStatusCode(apiStatusCode)) {
                return new SilentSignInFallbackPlan(
                    SilentSignInFallbackAction.REJECT_NETWORK,
                    null,
                    classifyApiException(apiStatusCode, cause.getMessage(), cause)
                );
            }
            if (isCancelledStatusCode(apiStatusCode)) {
                return new SilentSignInFallbackPlan(
                    SilentSignInFallbackAction.REJECT_CANCELLED,
                    null,
                    classifyApiException(apiStatusCode, cause.getMessage(), cause)
                );
            }
        }

        String saved = trimToNull(savedAccountEmail);
        if (mode == InteractiveMode.SILENT) {
            if (saved != null) {
                return new SilentSignInFallbackPlan(
                    SilentSignInFallbackAction.USE_SAVED_ACCOUNT,
                    saved,
                    null
                );
            }
            return new SilentSignInFallbackPlan(
                SilentSignInFallbackAction.REJECT_SYNC_AUTH,
                null,
                new AuthError(
                    "sync-auth",
                    "Google Drive silent sign-in failed: " + safeDetail(cause),
                    cause
                )
            );
        }

        if (mode == InteractiveMode.LEGACY_UNSPECIFIED && saved != null) {
            return new SilentSignInFallbackPlan(
                SilentSignInFallbackAction.USE_SAVED_ACCOUNT,
                saved,
                null
            );
        }
        if (hasActivity) {
            return new SilentSignInFallbackPlan(
                SilentSignInFallbackAction.LAUNCH_ACCOUNT_CHOOSER,
                null,
                null
            );
        }
        return new SilentSignInFallbackPlan(
            SilentSignInFallbackAction.REJECT_SYNC_AUTH,
            null,
            new AuthError("sync-auth", "Sign-in required in foreground", cause)
        );
    }

    static boolean isTransientNetworkStatusCode(int statusCode) {
        return statusCode == STATUS_NETWORK_ERROR
            || statusCode == STATUS_TIMEOUT
            || statusCode == STATUS_INTERNAL_ERROR
            || statusCode == STATUS_INTERRUPTED;
    }

    static boolean isCancelledStatusCode(int statusCode) {
        return statusCode == STATUS_SIGN_IN_CANCELLED || statusCode == STATUS_CANCELED;
    }

    static AuthError classifyIoException(IOException e) {
        return new AuthError("network", "Google Drive OAuth network error: " + safeDetail(e), e);
    }

    static AuthError classifyApiException(
        int statusCode,
        @Nullable String detail,
        @Nullable Throwable cause
    ) {
        if (isTransientNetworkStatusCode(statusCode)) {
            return new AuthError(
                "network",
                "Google Drive OAuth network error (status " + statusCode + "): "
                    + safeMessage(detail, "transient Play Services error"),
                cause
            );
        }
        if (isCancelledStatusCode(statusCode)) {
            return new AuthError("cancelled", "Google Sign-In cancelled", cause);
        }
        return new AuthError(
            "sync-auth",
            "Google Sign-In failed (code " + statusCode + "): "
                + safeMessage(detail, "authorization failed"),
            cause
        );
    }

    static AuthError classifyTokenFailure(Throwable error) {
        Throwable cause = unwrapCause(error);
        if (cause instanceof IOException) {
            return classifyIoException((IOException) cause);
        }
        if (cause instanceof InterruptedException) {
            return new AuthError("network", "Google Drive OAuth network error: interrupted", cause);
        }
        return new AuthError(
            "sync-auth",
            "Failed to obtain Google OAuth token: " + safeDetail(cause),
            cause
        );
    }

    static Throwable unwrapCause(Throwable error) {
        Throwable cur = error;
        while (cur instanceof ExecutionException && cur.getCause() != null) {
            cur = cur.getCause();
        }
        return cur;
    }

    // -------------------------------------------------------------------------
    // Single-flight token acquisition + stale-token-safe clearToken
    // -------------------------------------------------------------------------

    TokenResult acquireToken(
        String accountEmail,
        String oauthScope,
        boolean forceRefresh,
        @Nullable String failedToken,
        TokenOps ops
    ) throws Exception {
        String key = tokenKey(accountEmail, oauthScope);
        String normalizedFailedToken = trimToNull(failedToken);
        boolean alreadyAwaitedNonForced = false;

        while (true) {
            InFlightRequest toAwait = null;
            InFlightRequest created = null;
            CachedTokenEntry cachedSnapshot = null;
            long startEpoch;

            synchronized (lock) {
                startEpoch = clearEpoch;
                InFlightRequest existing = inFlight.get(key);
                if (existing != null) {
                    toAwait = existing;
                } else {
                    CachedTokenEntry cached = cachedTokens.get(key);
                    long now = clock.nowMs();
                    if (forceRefresh
                        && normalizedFailedToken != null
                        && cached != null
                        && now < cached.expiresAtMs - cacheReuseBufferMs
                        && !cached.token.equals(normalizedFailedToken)) {
                        // A concurrent caller already refreshed past `failedToken`:
                        // return the newer token WITHOUT invalidating it.
                        return new TokenResult(cached.token, cached.expiresAtMs, accountEmail, true, true);
                    }
                    cachedSnapshot = cached;
                    created = new InFlightRequest(forceRefresh);
                    inFlight.put(key, created);
                }
            }

            if (toAwait != null) {
                TokenResult awaited = awaitFuture(toAwait.future);
                if (forceRefresh && !toAwait.forceRefresh && !alreadyAwaitedNonForced) {
                    if (normalizedFailedToken != null && !normalizedFailedToken.equals(awaited.accessToken)) {
                        return awaited;
                    }
                    alreadyAwaitedNonForced = true;
                    continue;
                }
                return awaited;
            }

            // We own `created` and must settle its future and remove it from `inFlight`.
            try {
                String token = executeTokenFetch(
                    accountEmail,
                    oauthScope,
                    forceRefresh,
                    normalizedFailedToken,
                    cachedSnapshot,
                    ops
                );
                long expiresAtMs = clock.nowMs() + tokenTtlMs;
                boolean stateCurrent;
                synchronized (lock) {
                    stateCurrent = (clearEpoch == startEpoch);
                    if (stateCurrent) {
                        cachedTokens.put(key, new CachedTokenEntry(token, expiresAtMs));
                    }
                }
                TokenResult result = new TokenResult(token, expiresAtMs, accountEmail, false, stateCurrent);
                created.future.complete(result);
                return result;
            } catch (Throwable t) {
                if (forceRefresh) {
                    String clearedCandidate = normalizedFailedToken != null
                        ? normalizedFailedToken
                        : (cachedSnapshot != null ? cachedSnapshot.token : null);
                    if (clearedCandidate != null) {
                        synchronized (lock) {
                            CachedTokenEntry cur = cachedTokens.get(key);
                            if (cur != null && cur.token.equals(clearedCandidate)) {
                                cachedTokens.remove(key);
                            }
                        }
                    }
                }
                created.future.completeExceptionally(t);
                rethrowCheckedOrUnchecked(t);
                throw new AssertionError("unreachable");
            } finally {
                synchronized (lock) {
                    if (inFlight.get(key) == created) {
                        inFlight.remove(key);
                    }
                }
            }
        }
    }

    private static String executeTokenFetch(
        String accountEmail,
        String oauthScope,
        boolean forceRefresh,
        @Nullable String failedToken,
        @Nullable CachedTokenEntry cachedSnapshot,
        TokenOps ops
    ) throws Exception {
        if (!forceRefresh) {
            return requireNonEmptyToken(ops.getToken(accountEmail, oauthScope));
        }

        if (failedToken != null) {
            if (cachedSnapshot != null && cachedSnapshot.token.equals(failedToken)) {
                ops.clearToken(failedToken);
            } else {
                // Coordinator cache was cold or expired with a different token: check Play Services
                // first so we never clear if GMS already rotated to a newer token.
                String current = ops.getToken(accountEmail, oauthScope);
                if (current != null && !current.isEmpty() && !current.equals(failedToken)) {
                    return current;
                }
                ops.clearToken(failedToken);
            }
            return requireNonEmptyToken(ops.getToken(accountEmail, oauthScope));
        }

        // Legacy forceRefresh without explicit failedToken: clear known cached token or current GMS token.
        String tokenToClear = cachedSnapshot != null
            ? cachedSnapshot.token
            : ops.getToken(accountEmail, oauthScope);
        if (tokenToClear != null && !tokenToClear.isEmpty()) {
            ops.clearToken(tokenToClear);
        }
        return requireNonEmptyToken(ops.getToken(accountEmail, oauthScope));
    }

    @Nullable
    String getCachedToken(String accountEmail, String oauthScope) {
        String key = tokenKey(accountEmail, oauthScope);
        synchronized (lock) {
            CachedTokenEntry entry = cachedTokens.get(key);
            return entry != null ? entry.token : null;
        }
    }

    // -------------------------------------------------------------------------
    // Per-call serialized interactive consent tracking
    // -------------------------------------------------------------------------

    boolean tryBeginConsent(
        String callId,
        String accountEmail,
        String accountType,
        List<String> scopes
    ) {
        if (callId == null || callId.isEmpty() || accountEmail == null || accountEmail.trim().isEmpty()) {
            return false;
        }
        String cleanEmail = accountEmail.trim();
        String cleanType = (accountType != null && !accountType.trim().isEmpty())
            ? accountType.trim()
            : "com.google";
        List<String> safeScopes = scopes == null
            ? Collections.emptyList()
            : Collections.unmodifiableList(new ArrayList<>(scopes));

        synchronized (lock) {
            long now = clock.nowMs();
            if (activeConsent != null && !activeConsent.callId.equals(callId)) {
                long age = now - activeConsent.startedAtMs;
                if (age >= 0L && age < consentTimeoutMs) {
                    return false;
                }
            }
            activeConsent = new PendingConsent(callId, cleanEmail, cleanType, safeScopes, now);
            return true;
        }
    }

    @Nullable
    PendingConsent completeConsent(@Nullable String callId) {
        if (callId == null || callId.isEmpty()) {
            return null;
        }
        synchronized (lock) {
            if (activeConsent != null && activeConsent.callId.equals(callId)) {
                PendingConsent matched = activeConsent;
                activeConsent = null;
                return matched;
            }
            return null;
        }
    }

    void cancelConsent(@Nullable String callId) {
        if (callId == null || callId.isEmpty()) {
            return;
        }
        synchronized (lock) {
            if (activeConsent != null && activeConsent.callId.equals(callId)) {
                activeConsent = null;
            }
        }
    }

    @Nullable
    PendingConsent getActiveConsent() {
        synchronized (lock) {
            if (activeConsent == null) {
                return null;
            }
            long age = clock.nowMs() - activeConsent.startedAtMs;
            if (age < 0L || age >= consentTimeoutMs) {
                activeConsent = null;
                return null;
            }
            return activeConsent;
        }
    }

    /** Clears all cached tokens, active consent state, and bumps the invalidation epoch. */
    void clearAll() {
        synchronized (lock) {
            clearEpoch++;
            cachedTokens.clear();
            inFlight.clear();
            activeConsent = null;
        }
    }

    // -------------------------------------------------------------------------
    // Helpers
    // -------------------------------------------------------------------------

    private static String tokenKey(String accountEmail, String oauthScope) {
        String email = accountEmail == null ? "" : accountEmail.trim().toLowerCase(Locale.ROOT);
        String scope = oauthScope == null ? "" : oauthScope.trim();
        return email + "\0" + scope;
    }

    @Nullable
    private static String trimToNull(@Nullable String raw) {
        if (raw == null) {
            return null;
        }
        String trimmed = raw.trim();
        return trimmed.isEmpty() ? null : trimmed;
    }

    private static String requireNonEmptyToken(@Nullable String token) {
        if (token == null || token.trim().isEmpty()) {
            throw new IllegalStateException("GoogleAuthUtil returned an empty access token");
        }
        return token;
    }

    private static String safeDetail(@Nullable Throwable t) {
        if (t == null) {
            return "unknown error";
        }
        String msg = t.getMessage();
        if (msg != null && !msg.trim().isEmpty()) {
            return msg.trim();
        }
        return t.getClass().getSimpleName();
    }

    private static String safeMessage(@Nullable String msg, String fallback) {
        if (msg != null && !msg.trim().isEmpty()) {
            return msg.trim();
        }
        return fallback;
    }

    private static TokenResult awaitFuture(CompletableFuture<TokenResult> future) throws Exception {
        try {
            return future.get();
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            throw e;
        } catch (ExecutionException e) {
            Throwable cause = e.getCause();
            if (cause != null) {
                rethrowCheckedOrUnchecked(cause);
            }
            throw e;
        }
    }

    private static void rethrowCheckedOrUnchecked(Throwable t) throws Exception {
        if (t instanceof Exception) {
            throw (Exception) t;
        }
        if (t instanceof Error) {
            throw (Error) t;
        }
        throw new RuntimeException(t);
    }
}
