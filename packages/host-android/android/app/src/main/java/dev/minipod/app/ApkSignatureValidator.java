package dev.minipod.app;

import android.content.Context;
import android.content.pm.PackageInfo;
import android.content.pm.PackageManager;
import android.content.pm.Signature;
import android.content.pm.SigningInfo;
import android.os.Build;
import androidx.annotation.Nullable;
import androidx.annotation.RequiresApi;
import androidx.core.content.pm.PackageInfoCompat;
import java.io.File;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.Collections;
import java.util.HashSet;
import java.util.Set;

/**
 * Strictly validates a downloaded update APK against the currently installed MiniPod package:
 * <ol>
 *   <li>{@code getPackageArchiveInfo} succeeds</li>
 *   <li>{@code packageName} matches {@code context.getPackageName()} ({@code dev.minipod.app})</li>
 *   <li>{@code archiveVersionCode >= installedVersionCode} (anti-downgrade)</li>
 *   <li>Signing certificate SHA-256 digest set matches the installed app (API 28+
 *       {@code GET_SIGNING_CERTIFICATES} with API 28–29 {@code GET_SIGNATURES} archive fallback;
 *       fails closed when either certificate set is empty or mismatched)</li>
 * </ol>
 */
final class ApkSignatureValidator {

    private ApkSignatureValidator() {}

    static void validate(Context context, File apkFile) throws Exception {
        ApkUpdaterSupport.verifyZipApkStructure(apkFile);

        PackageManager pm = context.getPackageManager();
        String ownPkg = context.getPackageName();
        PackageInfo installedInfo = getInstalledInfo(pm, ownPkg);
        long installedVersionCode = PackageInfoCompat.getLongVersionCode(installedInfo);

        PackageInfo archiveInfo = getArchiveInfo(pm, apkFile.getAbsolutePath());
        if (archiveInfo == null) {
            throw new SecurityException("Not a valid Android APK package");
        }
        if (!ownPkg.equals(archiveInfo.packageName)) {
            throw new SecurityException(
                "APK packageName mismatch (expected " + ownPkg + ", got " + archiveInfo.packageName + ")"
            );
        }

        long archiveVersionCode = PackageInfoCompat.getLongVersionCode(archiveInfo);
        if (archiveVersionCode < installedVersionCode) {
            throw new SecurityException(
                "Refusing APK versionCode downgrade (" + archiveVersionCode + " < " + installedVersionCode + ")"
            );
        }

        Set<String> archiveCerts = extractArchiveCertDigests(pm, apkFile.getAbsolutePath(), archiveInfo);
        Set<String> installedCerts = extractInstalledCertDigests(pm, ownPkg, installedInfo);
        if (archiveCerts.isEmpty() || installedCerts.isEmpty()) {
            throw new SecurityException("Could not verify APK signing certificates");
        }
        if (!archiveCerts.equals(installedCerts)) {
            throw new SecurityException(
                "Downloaded APK is not signed by the same certificate as the installed app"
            );
        }
    }

    @SuppressWarnings("deprecation")
    private static PackageInfo getInstalledInfo(PackageManager pm, String pkg) throws PackageManager.NameNotFoundException {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            return pm.getPackageInfo(pkg, PackageManager.GET_SIGNING_CERTIFICATES);
        }
        return pm.getPackageInfo(pkg, PackageManager.GET_SIGNATURES);
    }

    @SuppressWarnings("deprecation")
    @Nullable
    private static PackageInfo getArchiveInfo(PackageManager pm, String path) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            return pm.getPackageArchiveInfo(path, PackageManager.GET_SIGNING_CERTIFICATES);
        }
        return pm.getPackageArchiveInfo(path, PackageManager.GET_SIGNATURES);
    }

    @SuppressWarnings("deprecation")
    private static Set<String> extractArchiveCertDigests(
        PackageManager pm,
        String path,
        PackageInfo primaryInfo
    ) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            Set<String> certs = extractSigningInfoDigests(primaryInfo.signingInfo);
            if (!certs.isEmpty()) return certs;
            // API 28-29 quirk: signingInfo can be null on getPackageArchiveInfo; retry GET_SIGNATURES
            PackageInfo legacy = pm.getPackageArchiveInfo(path, PackageManager.GET_SIGNATURES);
            if (legacy != null && legacy.signatures != null && legacy.signatures.length > 0) {
                return digestSignatures(legacy.signatures);
            }
            return Collections.emptySet();
        }
        if (primaryInfo.signatures == null || primaryInfo.signatures.length == 0) {
            return Collections.emptySet();
        }
        return digestSignatures(primaryInfo.signatures);
    }

    @SuppressWarnings("deprecation")
    private static Set<String> extractInstalledCertDigests(
        PackageManager pm,
        String pkg,
        PackageInfo primaryInfo
    ) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            Set<String> certs = extractSigningInfoDigests(primaryInfo.signingInfo);
            if (!certs.isEmpty()) return certs;
            try {
                PackageInfo legacy = pm.getPackageInfo(pkg, PackageManager.GET_SIGNATURES);
                if (legacy != null && legacy.signatures != null && legacy.signatures.length > 0) {
                    return digestSignatures(legacy.signatures);
                }
            } catch (PackageManager.NameNotFoundException ignored) {}
            return Collections.emptySet();
        }
        if (primaryInfo.signatures == null || primaryInfo.signatures.length == 0) {
            return Collections.emptySet();
        }
        return digestSignatures(primaryInfo.signatures);
    }

    @RequiresApi(Build.VERSION_CODES.P)
    private static Set<String> extractSigningInfoDigests(@Nullable SigningInfo signing) {
        if (signing == null) return Collections.emptySet();
        Signature[] signers = signing.hasMultipleSigners()
            ? signing.getApkContentsSigners()
            : signing.getSigningCertificateHistory();
        if (signers == null || signers.length == 0) return Collections.emptySet();
        return digestSignatures(signers);
    }

    private static Set<String> digestSignatures(Signature[] signatures) {
        Set<String> out = new HashSet<>(signatures.length);
        try {
            MessageDigest md = MessageDigest.getInstance("SHA-256");
            for (Signature sig : signatures) {
                if (sig == null) continue;
                md.reset();
                out.add(ApkUpdaterSupport.bytesToHexLower(md.digest(sig.toByteArray())));
            }
        } catch (NoSuchAlgorithmException e) {
            throw new IllegalStateException("SHA-256 unavailable", e);
        }
        return out;
    }
}
