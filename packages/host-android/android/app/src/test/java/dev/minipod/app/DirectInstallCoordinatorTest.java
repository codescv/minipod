package dev.minipod.app;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;

import org.junit.Test;

public class DirectInstallCoordinatorTest {

    @Test
    public void launchesImmediatelyWhenPermissionGranted() {
        DirectInstallCoordinator coord = new DirectInstallCoordinator();
        DirectInstallCoordinator.Action action = coord.onApkReady("/cache/updates/minipod-0.1.58.apk", true);
        assertEquals(DirectInstallCoordinator.Action.LAUNCH_INSTALLER, action);
        assertFalse(coord.hasPending());
        assertNull(coord.getPendingApkPath());
    }

    @Test
    public void queuesPendingAndAutoResumesWhenPermissionGrantedOnForeground() {
        DirectInstallCoordinator coord = new DirectInstallCoordinator();
        DirectInstallCoordinator.Action first = coord.onApkReady("/cache/updates/minipod-0.1.58.apk", false);
        assertEquals(DirectInstallCoordinator.Action.REQUEST_PERMISSION, first);
        assertTrue(coord.hasPending());
        assertEquals("/cache/updates/minipod-0.1.58.apk", coord.getPendingApkPath());

        // Still denied -> keep pending
        assertEquals(DirectInstallCoordinator.Action.NONE, coord.onAppForegrounded(false, true));
        assertTrue(coord.hasPending());

        // Granted & file present -> launches once and clears pending
        assertEquals(
            DirectInstallCoordinator.Action.LAUNCH_INSTALLER,
            coord.onAppForegrounded(true, true)
        );
        assertFalse(coord.hasPending());
        assertNull(coord.getPendingApkPath());

        // Subsequent foregrounds are no-ops
        assertEquals(DirectInstallCoordinator.Action.NONE, coord.onAppForegrounded(true, true));
    }

    @Test
    public void dropsPendingIfApkFileDisappearedBeforeResume() {
        DirectInstallCoordinator coord = new DirectInstallCoordinator();
        coord.onApkReady("/cache/updates/minipod-0.1.58.apk", false);
        assertEquals(DirectInstallCoordinator.Action.NONE, coord.onAppForegrounded(true, false));
        assertFalse(coord.hasPending());
    }

    @Test
    public void rejectsBlankPathAndSupportsClearPending() {
        DirectInstallCoordinator coord = new DirectInstallCoordinator();
        assertEquals(DirectInstallCoordinator.Action.NONE, coord.onApkReady("   ", true));
        assertEquals(DirectInstallCoordinator.Action.NONE, coord.onApkReady(null, false));

        coord.onApkReady("/cache/updates/minipod-0.1.58.apk", false);
        coord.clearPending();
        assertFalse(coord.hasPending());
    }

    @Test
    public void consumePendingIfReadyIsAtomicAndSupportsRestore() {
        DirectInstallCoordinator coord = new DirectInstallCoordinator();
        coord.restorePendingIfEmpty("/cache/updates/minipod-0.1.58.apk");
        assertEquals("/cache/updates/minipod-0.1.58.apk", coord.getPendingApkPath());

        // Second restore does not overwrite an existing pending path
        coord.restorePendingIfEmpty("/cache/updates/minipod-0.1.57.apk");
        assertEquals("/cache/updates/minipod-0.1.58.apk", coord.getPendingApkPath());

        assertNull(coord.consumePendingIfReady(false, p -> true));
        assertTrue(coord.hasPending());

        assertEquals(
            "/cache/updates/minipod-0.1.58.apk",
            coord.consumePendingIfReady(true, p -> p.endsWith("0.1.58.apk"))
        );
        assertFalse(coord.hasPending());
        assertNull(coord.consumePendingIfReady(true, p -> true));
    }
}
