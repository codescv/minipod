package dev.minipod.app;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;
import static org.junit.Assert.fail;

import com.google.android.gms.common.api.CommonStatusCodes;
import java.io.IOException;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.List;
import java.util.Locale;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicLong;
import java.util.concurrent.atomic.AtomicReference;
import org.junit.After;
import org.junit.Before;
import org.junit.Test;

/**
 * Pure-JVM unit tests for {@link DriveAuthCoordinator}:
 *   - Tri-state {@code interactive} planning (silent, interactive, legacy unspecified)
 *   - Locale-independent {@code IOException} / Play Services {@code CommonStatusCodes} -> {@code network}
 *   - Single-flight token refresh coalescing per {@code (accountEmail, scope)}
 *   - Stale-token-safe {@code clearToken}
 *   - Serialized per-call interactive consent tracking isolated from silent sync
 */
public class DriveAuthCoordinatorTest {

    private static final String SCOPE_APPDATA = "oauth2:https://www.googleapis.com/auth/drive.appdata";
    private static final String SCOPE_FILE = "oauth2:https://www.googleapis.com/auth/drive.file";

    private ExecutorService pool;
    private AtomicLong nowMs;
    private DriveAuthCoordinator coordinator;

    @Before
    public void setUp() {
        pool = Executors.newCachedThreadPool();
        nowMs = new AtomicLong(1_700_000_000_000L);
        coordinator = new DriveAuthCoordinator(
            nowMs::get,
            DriveAuthCoordinator.DEFAULT_TOKEN_TTL_MS,
            DriveAuthCoordinator.DEFAULT_CACHE_REUSE_BUFFER_MS,
            DriveAuthCoordinator.DEFAULT_CONSENT_TIMEOUT_MS
        );
    }

    @After
    public void tearDown() {
        pool.shutdownNow();
    }

    // -------------------------------------------------------------------------
    // 1. Tri-state interactive planning & CommonStatusCodes parity
    // -------------------------------------------------------------------------

    @Test
    public void statusCodeConstants_matchGooglePlayServicesCommonStatusCodes() {
        assertEquals(CommonStatusCodes.NETWORK_ERROR, DriveAuthCoordinator.STATUS_NETWORK_ERROR);
        assertEquals(CommonStatusCodes.INTERNAL_ERROR, DriveAuthCoordinator.STATUS_INTERNAL_ERROR);
        assertEquals(CommonStatusCodes.DEVELOPER_ERROR, DriveAuthCoordinator.STATUS_DEVELOPER_ERROR);
        assertEquals(CommonStatusCodes.INTERRUPTED, DriveAuthCoordinator.STATUS_INTERRUPTED);
        assertEquals(CommonStatusCodes.TIMEOUT, DriveAuthCoordinator.STATUS_TIMEOUT);
        assertEquals(CommonStatusCodes.CANCELED, DriveAuthCoordinator.STATUS_CANCELED);
    }

    @Test
    public void interactiveMode_triStatePolicies() {
        DriveAuthCoordinator.InteractiveMode silent =
            DriveAuthCoordinator.InteractiveMode.fromNullable(Boolean.FALSE);
        assertEquals(DriveAuthCoordinator.InteractiveMode.SILENT, silent);
        assertFalse(silent.allowsUi());
        assertFalse(silent.allowsSafFallback());

        DriveAuthCoordinator.InteractiveMode interactive =
            DriveAuthCoordinator.InteractiveMode.fromNullable(Boolean.TRUE);
        assertEquals(DriveAuthCoordinator.InteractiveMode.INTERACTIVE, interactive);
        assertTrue(interactive.allowsUi());
        assertTrue(interactive.allowsSafFallback());

        DriveAuthCoordinator.InteractiveMode legacy =
            DriveAuthCoordinator.InteractiveMode.fromNullable(null);
        assertEquals(DriveAuthCoordinator.InteractiveMode.LEGACY_UNSPECIFIED, legacy);
        assertTrue(legacy.allowsUi());
        assertTrue(legacy.allowsSafFallback());
    }

    @Test
    public void planAccountResolution_interactiveWithoutHint_skipsSavedAccountAndSilentSignIn() {
        DriveAuthCoordinator.AccountResolutionPlan plan =
            DriveAuthCoordinator.planAccountResolution(
                DriveAuthCoordinator.InteractiveMode.INTERACTIVE,
                null,
                "alice@example.com"
            );
        assertEquals(DriveAuthCoordinator.AccountResolutionAction.LAUNCH_ACCOUNT_CHOOSER, plan.action);
        assertNull(plan.accountEmail);

        // Blank hint also counts as no explicit hint -> launches account chooser
        DriveAuthCoordinator.AccountResolutionPlan blankHintPlan =
            DriveAuthCoordinator.planAccountResolution(
                DriveAuthCoordinator.InteractiveMode.INTERACTIVE,
                "   ",
                "alice@example.com"
            );
        assertEquals(
            DriveAuthCoordinator.AccountResolutionAction.LAUNCH_ACCOUNT_CHOOSER,
            blankHintPlan.action
        );
    }

    @Test
    public void planAccountResolution_explicitHintWinsInAllModes_andSilentUsesSavedOrSilentSignIn() {
        for (DriveAuthCoordinator.InteractiveMode mode : DriveAuthCoordinator.InteractiveMode.values()) {
            DriveAuthCoordinator.AccountResolutionPlan plan =
                DriveAuthCoordinator.planAccountResolution(mode, " bob@example.com ", "alice@example.com");
            assertEquals(DriveAuthCoordinator.AccountResolutionAction.USE_ACCOUNT, plan.action);
            assertEquals("bob@example.com", plan.accountEmail);
        }

        DriveAuthCoordinator.AccountResolutionPlan silentSaved =
            DriveAuthCoordinator.planAccountResolution(
                DriveAuthCoordinator.InteractiveMode.SILENT,
                null,
                "alice@example.com"
            );
        assertEquals(DriveAuthCoordinator.AccountResolutionAction.USE_ACCOUNT, silentSaved.action);
        assertEquals("alice@example.com", silentSaved.accountEmail);

        DriveAuthCoordinator.AccountResolutionPlan silentNoSaved =
            DriveAuthCoordinator.planAccountResolution(
                DriveAuthCoordinator.InteractiveMode.SILENT,
                null,
                null
            );
        assertEquals(DriveAuthCoordinator.AccountResolutionAction.TRY_SILENT_SIGN_IN, silentNoSaved.action);
    }

    @Test
    public void onSilentSignInFailed_strictlySilent_neverLaunchesAccountChooser() {
        DriveAuthCoordinator.SilentSignInFallbackPlan plan =
            DriveAuthCoordinator.onSilentSignInFailed(
                DriveAuthCoordinator.InteractiveMode.SILENT,
                null,
                true, // Activity is in foreground, yet silent MUST NOT pop UI!
                new Exception("SIGN_IN_REQUIRED"),
                CommonStatusCodes.SIGN_IN_REQUIRED
            );
        assertEquals(DriveAuthCoordinator.SilentSignInFallbackAction.REJECT_SYNC_AUTH, plan.action);
        assertNotNull(plan.error);
        assertEquals("sync-auth", plan.error.code);
    }

    @Test
    public void onSilentSignInFailed_legacyUnspecified_launchesChooserWhenForeground() {
        DriveAuthCoordinator.SilentSignInFallbackPlan plan =
            DriveAuthCoordinator.onSilentSignInFailed(
                DriveAuthCoordinator.InteractiveMode.LEGACY_UNSPECIFIED,
                null,
                true,
                new Exception("SIGN_IN_REQUIRED"),
                CommonStatusCodes.SIGN_IN_REQUIRED
            );
        assertEquals(DriveAuthCoordinator.SilentSignInFallbackAction.LAUNCH_ACCOUNT_CHOOSER, plan.action);
    }

    // -------------------------------------------------------------------------
    // 2. Transient IOException & ApiException -> ASCII English "network"
    // -------------------------------------------------------------------------

    @Test
    public void ioException_andTransientApiStatusCodes_classifyAsNetworkWithAsciiKeyword() {
        DriveAuthCoordinator.AuthError ioErr =
            DriveAuthCoordinator.classifyIoException(new IOException("网络不可用"));
        assertEquals("network", ioErr.code);
        assertTrue(ioErr.message.toLowerCase(Locale.US).contains("network"));

        int[] transientCodes = {
            CommonStatusCodes.NETWORK_ERROR,
            CommonStatusCodes.TIMEOUT,
            CommonStatusCodes.INTERNAL_ERROR,
            CommonStatusCodes.INTERRUPTED,
        };
        for (int statusCode : transientCodes) {
            DriveAuthCoordinator.AuthError apiErr =
                DriveAuthCoordinator.classifyApiException(statusCode, "一時的なエラー", null);
            assertEquals("status " + statusCode, "network", apiErr.code);
            assertTrue(
                "status " + statusCode + " must contain ASCII 'network'",
                apiErr.message.toLowerCase(Locale.US).contains("network")
            );

            // Also verify silentSignIn failure with wrapped ExecutionException rejects as network
            // (never launches chooser even in legacy mode with foreground activity)
            DriveAuthCoordinator.SilentSignInFallbackPlan fallback =
                DriveAuthCoordinator.onSilentSignInFailed(
                    DriveAuthCoordinator.InteractiveMode.LEGACY_UNSPECIFIED,
                    null,
                    true,
                    new ExecutionException(new Exception("transient")),
                    statusCode
                );
            assertEquals(DriveAuthCoordinator.SilentSignInFallbackAction.REJECT_NETWORK, fallback.action);
            assertNotNull(fallback.error);
            assertEquals("network", fallback.error.code);
            assertTrue(fallback.error.message.toLowerCase(Locale.US).contains("network"));
        }

        // Wrapped IOException during silentSignIn -> REJECT_NETWORK
        DriveAuthCoordinator.SilentSignInFallbackPlan ioFallback =
            DriveAuthCoordinator.onSilentSignInFailed(
                DriveAuthCoordinator.InteractiveMode.SILENT,
                "alice@example.com",
                true,
                new ExecutionException(new IOException("SERVICE_NOT_AVAILABLE")),
                null
            );
        assertEquals(DriveAuthCoordinator.SilentSignInFallbackAction.REJECT_NETWORK, ioFallback.action);
        assertEquals("network", ioFallback.error.code);
        assertTrue(ioFallback.error.message.toLowerCase(Locale.US).contains("network"));

        // Cancelled status codes -> cancelled
        assertEquals("cancelled", DriveAuthCoordinator.classifyApiException(12501, null, null).code);
        assertEquals(
            "cancelled",
            DriveAuthCoordinator.classifyApiException(CommonStatusCodes.CANCELED, null, null).code
        );
    }

    // -------------------------------------------------------------------------
    // 3. Single-flight token refresh coalescing & stale-token-safe clearToken
    // -------------------------------------------------------------------------

    @Test
    public void concurrentForceRefresh_coalescesToSingleClearAndFetch() throws Exception {
        // Seed initial token "tok-old-1"
        DriveAuthCoordinator.TokenResult initial = coordinator.acquireToken(
            "alice@example.com",
            SCOPE_APPDATA,
            false,
            null,
            new DriveAuthCoordinator.TokenOps() {
                @Override
                public String getToken(String email, String scope) {
                    return "tok-old-1";
                }

                @Override
                public void clearToken(String token) {
                    fail("clearToken must not be called on initial fetch");
                }
            }
        );
        assertEquals("tok-old-1", initial.accessToken);

        CountDownLatch enteredClear = new CountDownLatch(1);
        CountDownLatch releaseRefresh = new CountDownLatch(1);
        AtomicInteger clearCount = new AtomicInteger();
        AtomicInteger getCount = new AtomicInteger();
        List<String> clearedTokens = Collections.synchronizedList(new ArrayList<>());

        DriveAuthCoordinator.TokenOps refreshOps = new DriveAuthCoordinator.TokenOps() {
            @Override
            public String getToken(String email, String scope) {
                getCount.incrementAndGet();
                return "tok-new-2";
            }

            @Override
            public void clearToken(String token) throws Exception {
                clearCount.incrementAndGet();
                clearedTokens.add(token);
                enteredClear.countDown();
                assertTrue(releaseRefresh.await(5, TimeUnit.SECONDS));
            }
        };

        int callers = 5;
        List<Future<DriveAuthCoordinator.TokenResult>> futures = new ArrayList<>();
        // Launch first caller and wait until it enters clearToken
        futures.add(pool.submit(() ->
            coordinator.acquireToken("alice@example.com", SCOPE_APPDATA, true, "tok-old-1", refreshOps)
        ));
        assertTrue(enteredClear.await(5, TimeUnit.SECONDS));

        // Launch 4 concurrent 401 retry callers for the same (account, scope)
        for (int i = 1; i < callers; i++) {
            futures.add(pool.submit(() ->
                coordinator.acquireToken("ALICE@example.com", SCOPE_APPDATA, true, "tok-old-1", refreshOps)
            ));
        }
        // Let waiters park on the single-flight future
        Thread.sleep(40);
        releaseRefresh.countDown();

        for (Future<DriveAuthCoordinator.TokenResult> f : futures) {
            DriveAuthCoordinator.TokenResult res = f.get(5, TimeUnit.SECONDS);
            assertEquals("tok-new-2", res.accessToken);
            assertTrue(res.stateCurrent);
        }
        assertEquals("concurrent 401s must call clearToken exactly once", 1, clearCount.get());
        assertEquals("concurrent 401s must call getToken exactly once", 1, getCount.get());
        assertEquals(Collections.singletonList("tok-old-1"), clearedTokens);
    }

    @Test
    public void staleFailedToken_afterAnotherCallerRefreshed_returnsNewerTokenWithoutClearing() throws Exception {
        AtomicReference<String> gmsToken = new AtomicReference<>("tok-old-1");
        AtomicInteger clearCalls = new AtomicInteger();
        AtomicInteger getCalls = new AtomicInteger();

        DriveAuthCoordinator.TokenOps ops = new DriveAuthCoordinator.TokenOps() {
            @Override
            public String getToken(String email, String scope) {
                getCalls.incrementAndGet();
                return gmsToken.get();
            }

            @Override
            public void clearToken(String token) {
                clearCalls.incrementAndGet();
                if (token.equals(gmsToken.get())) {
                    gmsToken.set("tok-new-2");
                }
            }
        };

        // 1. Both callers originally got "tok-old-1"
        assertEquals("tok-old-1", coordinator.acquireToken("alice@example.com", SCOPE_APPDATA, false, null, ops).accessToken);

        // 2. Caller A gets 401 and refreshes "tok-old-1" -> "tok-new-2"
        DriveAuthCoordinator.TokenResult refreshed =
            coordinator.acquireToken("alice@example.com", SCOPE_APPDATA, true, "tok-old-1", ops);
        assertEquals("tok-new-2", refreshed.accessToken);
        assertFalse(refreshed.reusedFromCache);
        assertEquals(1, clearCalls.get());

        // 3. Late Caller B (which still held "tok-old-1") gets 401 AFTER Caller A finished:
        //    must reuse "tok-new-2" WITHOUT calling clearToken or getToken!
        int getsBefore = getCalls.get();
        DriveAuthCoordinator.TokenResult reused =
            coordinator.acquireToken("alice@example.com", SCOPE_APPDATA, true, "tok-old-1", ops);
        assertEquals("tok-new-2", reused.accessToken);
        assertTrue(reused.reusedFromCache);
        assertEquals("stale failedToken must never clear tok-new-2", 1, clearCalls.get());
        assertEquals(getsBefore, getCalls.get());

        // 4. Genuine 401 on "tok-new-2" itself DOES clear "tok-new-2" and fetch "tok-fresh-3"
        DriveAuthCoordinator.TokenOps rotateToFreshOps = new DriveAuthCoordinator.TokenOps() {
            @Override
            public String getToken(String email, String scope) {
                return "tok-fresh-3";
            }

            @Override
            public void clearToken(String token) {
                clearCalls.incrementAndGet();
                assertEquals("tok-new-2", token);
            }
        };
        DriveAuthCoordinator.TokenResult fresh =
            coordinator.acquireToken("alice@example.com", SCOPE_APPDATA, true, "tok-new-2", rotateToFreshOps);
        assertEquals("tok-fresh-3", fresh.accessToken);
        assertEquals(2, clearCalls.get());
    }

    @Test
    public void coldCoordinator_staleFailedTokenWhenGmsAlreadyRotated_doesNotClearToken() throws Exception {
        AtomicInteger clearCalls = new AtomicInteger();
        DriveAuthCoordinator.TokenResult res = coordinator.acquireToken(
            "alice@example.com",
            SCOPE_APPDATA,
            true,
            "tok-old-1",
            new DriveAuthCoordinator.TokenOps() {
                @Override
                public String getToken(String email, String scope) {
                    return "tok-new-2";
                }

                @Override
                public void clearToken(String token) {
                    clearCalls.incrementAndGet();
                }
            }
        );
        assertEquals("tok-new-2", res.accessToken);
        assertEquals(0, clearCalls.get());
    }

    @Test
    public void distinctScopesAndAccounts_doNotBlockEachOther() throws Exception {
        CountDownLatch bothEntered = new CountDownLatch(2);
        CountDownLatch release = new CountDownLatch(1);

        DriveAuthCoordinator.TokenOps ops = new DriveAuthCoordinator.TokenOps() {
            @Override
            public String getToken(String email, String scope) throws Exception {
                bothEntered.countDown();
                assertTrue("different keys must run concurrently", release.await(5, TimeUnit.SECONDS));
                return "tok-" + email + "-" + scope;
            }

            @Override
            public void clearToken(String token) {}
        };

        Future<DriveAuthCoordinator.TokenResult> f1 = pool.submit(() ->
            coordinator.acquireToken("alice@example.com", SCOPE_APPDATA, false, null, ops)
        );
        Future<DriveAuthCoordinator.TokenResult> f2 = pool.submit(() ->
            coordinator.acquireToken("alice@example.com", SCOPE_FILE, false, null, ops)
        );

        assertTrue("distinct scopes should run in parallel", bothEntered.await(5, TimeUnit.SECONDS));
        release.countDown();

        assertEquals("tok-alice@example.com-" + SCOPE_APPDATA, f1.get(5, TimeUnit.SECONDS).accessToken);
        assertEquals("tok-alice@example.com-" + SCOPE_FILE, f2.get(5, TimeUnit.SECONDS).accessToken);
    }

    @Test
    public void clearAllDuringInFlightFetch_preventsStaleCacheRepopulation() throws Exception {
        CountDownLatch entered = new CountDownLatch(1);
        CountDownLatch release = new CountDownLatch(1);

        Future<DriveAuthCoordinator.TokenResult> inFlightFetch = pool.submit(() ->
            coordinator.acquireToken(
                "alice@example.com",
                SCOPE_APPDATA,
                false,
                null,
                new DriveAuthCoordinator.TokenOps() {
                    @Override
                    public String getToken(String email, String scope) throws Exception {
                        entered.countDown();
                        assertTrue(release.await(5, TimeUnit.SECONDS));
                        return "tok-old-1";
                    }

                    @Override
                    public void clearToken(String token) {}
                }
            )
        );

        assertTrue(entered.await(5, TimeUnit.SECONDS));
        // Disconnect / authClearGoogleAccount fires mid-flight
        coordinator.clearAll();
        release.countDown();

        DriveAuthCoordinator.TokenResult res = inFlightFetch.get(5, TimeUnit.SECONDS);
        assertEquals("tok-old-1", res.accessToken);
        assertFalse("in-flight result must be flagged non-current after clearAll", res.stateCurrent);
        assertNull(coordinator.getCachedToken("alice@example.com", SCOPE_APPDATA));
    }

    @Test
    public void singleFlightFailure_propagatesExactExceptionTypeToAllWaiters() throws Exception {
        CountDownLatch entered = new CountDownLatch(1);
        CountDownLatch release = new CountDownLatch(1);
        AtomicInteger calls = new AtomicInteger();

        DriveAuthCoordinator.TokenOps failingOps = new DriveAuthCoordinator.TokenOps() {
            @Override
            public String getToken(String email, String scope) throws Exception {
                calls.incrementAndGet();
                entered.countDown();
                assertTrue(release.await(5, TimeUnit.SECONDS));
                throw new IOException("offline");
            }

            @Override
            public void clearToken(String token) {}
        };

        Future<DriveAuthCoordinator.TokenResult> f1 = pool.submit(() ->
            coordinator.acquireToken("alice@example.com", SCOPE_APPDATA, false, null, failingOps)
        );
        assertTrue(entered.await(5, TimeUnit.SECONDS));
        Future<DriveAuthCoordinator.TokenResult> f2 = pool.submit(() ->
            coordinator.acquireToken("alice@example.com", SCOPE_APPDATA, false, null, failingOps)
        );
        Thread.sleep(30);
        release.countDown();

        for (Future<DriveAuthCoordinator.TokenResult> f : Arrays.asList(f1, f2)) {
            try {
                f.get(5, TimeUnit.SECONDS);
                fail("expected IOException");
            } catch (ExecutionException expected) {
                assertTrue(expected.getCause() instanceof IOException);
                assertEquals("offline", expected.getCause().getMessage());
            }
        }
        assertEquals(1, calls.get());
    }

    // -------------------------------------------------------------------------
    // 4. Serialized per-call interactive consent tracking
    // -------------------------------------------------------------------------

    @Test
    public void consentTracking_serializedPerCall_andIsolatedFromSilentSync() throws Exception {
        List<String> scopes = Collections.singletonList("https://www.googleapis.com/auth/drive.appdata");

        // Interactive call-1 begins consent for alice@example.com
        assertTrue(coordinator.tryBeginConsent("call-1", "alice@example.com", "com.google", scopes));

        // Concurrent interactive call-2 for bob@example.com is rejected (busy) and cannot clobber call-1
        assertFalse(coordinator.tryBeginConsent("call-2", "bob@example.com", "com.google", scopes));
        assertNotNull(coordinator.getActiveConsent());
        assertEquals("alice@example.com", coordinator.getActiveConsent().accountEmail);

        // Background silent token acquisition for bob@example.com never mutates pending consent
        DriveAuthCoordinator.TokenResult silentRes = coordinator.acquireToken(
            "bob@example.com",
            SCOPE_APPDATA,
            false,
            null,
            new DriveAuthCoordinator.TokenOps() {
                @Override
                public String getToken(String email, String scope) {
                    return "tok-bob-1";
                }

                @Override
                public void clearToken(String token) {}
            }
        );
        assertEquals("tok-bob-1", silentRes.accessToken);
        assertNotNull(coordinator.getActiveConsent());
        assertEquals("alice@example.com", coordinator.getActiveConsent().accountEmail);

        // Wrong callId cannot complete or cancel call-1's consent
        assertNull(coordinator.completeConsent("call-2"));
        coordinator.cancelConsent("call-2");
        assertNotNull(coordinator.getActiveConsent());

        // Matching callId completes and frees slot
        DriveAuthCoordinator.PendingConsent completed = coordinator.completeConsent("call-1");
        assertNotNull(completed);
        assertEquals("alice@example.com", completed.accountEmail);
        assertEquals("com.google", completed.accountType);
        assertEquals(scopes, completed.scopes);
        assertNull(coordinator.getActiveConsent());

        // Now call-2 can acquire the consent slot
        assertTrue(coordinator.tryBeginConsent("call-2", "bob@example.com", "com.google", scopes));
        // clearAll() clears pending consent
        coordinator.clearAll();
        assertNull(coordinator.getActiveConsent());
    }

    @Test
    public void consentTracking_staleConsentExpiresSoSlotCannotDeadlock() {
        List<String> scopes = Collections.singletonList("https://www.googleapis.com/auth/drive.appdata");
        assertTrue(coordinator.tryBeginConsent("call-1", "alice@example.com", "com.google", scopes));
        assertFalse(coordinator.tryBeginConsent("call-2", "bob@example.com", "com.google", scopes));

        // Advance clock past consent timeout
        nowMs.addAndGet(DriveAuthCoordinator.DEFAULT_CONSENT_TIMEOUT_MS + 1_000L);
        assertTrue(coordinator.tryBeginConsent("call-2", "bob@example.com", "com.google", scopes));
        DriveAuthCoordinator.PendingConsent active = coordinator.getActiveConsent();
        assertNotNull(active);
        assertEquals("call-2", active.callId);
        assertEquals("bob@example.com", active.accountEmail);
    }
}
