package dev.minipod.app.ota;

import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.AtomicMoveNotSupportedException;
import java.nio.file.Files;
import java.nio.file.StandardCopyOption;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;

/**
 * Persisted OTA state storing only validated SemVer strings (never absolute paths).
 * Written atomically via {@code .tmp} + {@code fsync} + rename.
 */
final class VibeOtaState {
    static final int MAX_FAILED_VERSIONS = 20;

    String lastNativeBundledVersion;
    String activeVersion;
    String pendingVersion;
    String previousVersion;
    String unconfirmedVersion;
    int unconfirmedBootAttempts;
    final List<String> failedVersions = new ArrayList<>();

    static VibeOtaState load(File stateFile) {
        VibeOtaState s = new VibeOtaState();
        if (!stateFile.isFile()) return s;
        try {
            String text = new String(Files.readAllBytes(stateFile.toPath()), StandardCharsets.UTF_8);
            Map<String, Object> obj = VibeOtaJson.parseObject(text);
            s.lastNativeBundledVersion = validOrNull(VibeOtaJson.optString(obj, "lastNativeBundledVersion"));
            s.activeVersion = validOrNull(VibeOtaJson.optString(obj, "activeVersion"));
            s.pendingVersion = validOrNull(VibeOtaJson.optString(obj, "pendingVersion"));
            s.previousVersion = validOrNull(VibeOtaJson.optString(obj, "previousVersion"));
            s.unconfirmedVersion = validOrNull(VibeOtaJson.optString(obj, "unconfirmedVersion"));
            Long attempts = VibeOtaJson.optLong(obj, "unconfirmedBootAttempts");
            s.unconfirmedBootAttempts = attempts != null && attempts >= 0 && attempts <= 10
                ? attempts.intValue()
                : 0;
            Set<String> dedup = new LinkedHashSet<>();
            for (String v : VibeOtaJson.optStringList(obj, "failedVersions")) {
                if (VibeOtaSemver.isValid(v)) dedup.add(v);
            }
            s.failedVersions.addAll(dedup);
            trimFailed(s.failedVersions);
        } catch (Exception ignored) {
            return new VibeOtaState();
        }
        return s;
    }

    void save(File stateFile) throws IOException {
        File parent = stateFile.getParentFile();
        if (parent != null && !parent.exists() && !parent.mkdirs()) {
            throw new IOException("Cannot create OTA state directory");
        }
        trimFailed(failedVersions);
        Map<String, Object> obj = new LinkedHashMap<>();
        obj.put("schema", 1);
        obj.put("lastNativeBundledVersion", lastNativeBundledVersion);
        obj.put("activeVersion", activeVersion);
        obj.put("pendingVersion", pendingVersion);
        obj.put("previousVersion", previousVersion);
        obj.put("unconfirmedVersion", unconfirmedVersion);
        obj.put("unconfirmedBootAttempts", unconfirmedBootAttempts);
        obj.put("failedVersions", new ArrayList<>(failedVersions));
        byte[] bytes = VibeOtaJson.stringifyObject(obj).getBytes(StandardCharsets.UTF_8);

        File tmp = new File(parent, stateFile.getName() + ".tmp");
        try (FileOutputStream out = new FileOutputStream(tmp)) {
            out.write(bytes);
            out.flush();
            out.getFD().sync();
        }
        try {
            Files.move(
                tmp.toPath(),
                stateFile.toPath(),
                StandardCopyOption.REPLACE_EXISTING,
                StandardCopyOption.ATOMIC_MOVE
            );
        } catch (AtomicMoveNotSupportedException e) {
            try {
                Files.move(tmp.toPath(), stateFile.toPath(), StandardCopyOption.REPLACE_EXISTING);
            } catch (IOException moveErr) {
                //noinspection ResultOfMethodCallIgnored
                tmp.delete();
                throw moveErr;
            }
        } catch (IOException e) {
            //noinspection ResultOfMethodCallIgnored
            tmp.delete();
            throw e;
        }
    }

    void markFailed(String version) {
        if (!VibeOtaSemver.isValid(version)) return;
        failedVersions.remove(version);
        failedVersions.add(version);
        trimFailed(failedVersions);
    }

    boolean isFailed(String version) {
        return version != null && failedVersions.contains(version);
    }

    private static String validOrNull(String v) {
        return VibeOtaSemver.isValid(v) ? v : null;
    }

    private static void trimFailed(List<String> list) {
        while (list.size() > MAX_FAILED_VERSIONS) {
            list.remove(0);
        }
    }
}
