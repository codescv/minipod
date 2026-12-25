package dev.minipod.app.ota;

import java.io.BufferedInputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.RandomAccessFile;
import java.nio.charset.StandardCharsets;
import java.util.HashSet;
import java.util.Locale;
import java.util.Set;
import java.util.zip.ZipEntry;
import java.util.zip.ZipInputStream;

/**
 * Hardened ZIP extractor for OTA web bundles:
 * <ul>
 *   <li>Verifies ZIP local header magic ({@code PK\x03\x04}).</li>
 *   <li>Inspects Central Directory headers to reject encrypted entries and Unix symlinks
 *       ({@code S_IFLNK}).</li>
 *   <li>Rejects Zip Slip ({@code ..}, leading {@code /}, backslashes, NUL/control characters) and
 *       enforces canonical destination directory prefix containment.</li>
 *   <li>Rejects {@code native-bridge.js} so OTA payloads cannot replace host bridge code.</li>
 *   <li>Enforces entry count, per-entry byte, and total uncompressed byte caps (zip-bomb guard).</li>
 *   <li>Verifies non-empty {@code index.html} (&lt;= 1 MiB) at bundle root.</li>
 * </ul>
 */
public final class VibeOtaZip {
    public static final long MAX_INDEX_HTML_BYTES = 1024L * 1024L;
    private static final int MAX_CENTRAL_DIR_BYTES = 16 * 1024 * 1024;

    private VibeOtaZip() {}

    public static void extractSafe(File zipFile, File destDir, VibeOtaConfig config)
        throws IOException {
        if (!zipFile.isFile() || zipFile.length() < 22) {
            throw new IOException("OTA archive missing or truncated");
        }
        verifyZipMagic(zipFile);
        inspectCentralDirectory(zipFile, config.maxEntryCount);

        if (!destDir.exists() && !destDir.mkdirs()) {
            throw new IOException("Cannot create OTA staging directory");
        }
        File destCanonical = destDir.getCanonicalFile();
        String allowedPrefix = destCanonical.getPath() + File.separator;

        int entryCount = 0;
        long totalBytes = 0L;
        Set<String> seenFiles = new HashSet<>();
        byte[] buf = new byte[32_768];

        try (ZipInputStream zis = new ZipInputStream(new BufferedInputStream(new FileInputStream(zipFile)))) {
            ZipEntry entry;
            while ((entry = zis.getNextEntry()) != null) {
                entryCount++;
                if (entryCount > config.maxEntryCount) {
                    throw new SecurityException("OTA archive exceeds max entry count");
                }
                String relPath = sanitizeEntryPath(entry.getName(), entry.isDirectory());
                if (entry.isDirectory()) {
                    if (!relPath.isEmpty()) {
                        File dir = resolveContained(destCanonical, allowedPrefix, relPath);
                        if (dir.exists() && !dir.isDirectory()) {
                            throw new SecurityException("OTA directory collides with file: " + relPath);
                        }
                        if (!dir.exists() && !dir.mkdirs()) {
                            throw new IOException("Failed to create OTA subdir: " + relPath);
                        }
                    }
                    zis.closeEntry();
                    continue;
                }

                String lowerRel = relPath.toLowerCase(Locale.ROOT);
                if ("native-bridge.js".equals(lowerRel) || lowerRel.endsWith("/native-bridge.js")) {
                    throw new SecurityException("OTA archive must not contain native-bridge.js");
                }
                if (!seenFiles.add(lowerRel)) {
                    throw new SecurityException("Duplicate entry in OTA archive: " + relPath);
                }

                File outFile = resolveContained(destCanonical, allowedPrefix, relPath);
                File parent = outFile.getParentFile();
                if (parent != null && !parent.exists() && !parent.mkdirs()) {
                    throw new IOException("Failed to create parent dir for " + relPath);
                }
                if (parent != null) {
                    String parentCanonical = parent.getCanonicalPath();
                    if (!parentCanonical.equals(destCanonical.getPath())
                        && !parentCanonical.startsWith(allowedPrefix)) {
                        throw new SecurityException("OTA parent escapes destination: " + relPath);
                    }
                }

                long entryBytes = 0L;
                try (FileOutputStream fos = new FileOutputStream(outFile)) {
                    int n;
                    while ((n = zis.read(buf)) >= 0) {
                        if (n == 0) continue;
                        entryBytes += n;
                        totalBytes += n;
                        if (entryBytes > config.maxEntryBytes) {
                            throw new SecurityException("OTA entry exceeds size cap: " + relPath);
                        }
                        if (totalBytes > config.maxUncompressedBytes) {
                            throw new SecurityException("OTA archive exceeds uncompressed size cap");
                        }
                        fos.write(buf, 0, n);
                    }
                    fos.flush();
                }
                zis.closeEntry();
            }
        }

        File indexHtml = new File(destCanonical, "index.html");
        if (!indexHtml.isFile() || indexHtml.length() <= 0 || indexHtml.length() > MAX_INDEX_HTML_BYTES) {
            throw new IOException("OTA bundle missing valid index.html");
        }
    }

    private static void verifyZipMagic(File zipFile) throws IOException {
        byte[] magic = new byte[4];
        try (FileInputStream in = new FileInputStream(zipFile)) {
            int n = in.read(magic);
            if (n < 4
                || magic[0] != 0x50
                || magic[1] != 0x4B
                || magic[2] != 0x03
                || magic[3] != 0x04) {
                throw new IOException("OTA archive does not start with ZIP magic");
            }
        }
    }

    /**
     * Scans Central Directory entries to reject encrypted flags and Unix symlink attributes
     * ({@code S_IFLNK = 0120000}) before extraction.
     */
    private static void inspectCentralDirectory(File zipFile, int maxEntryCount) throws IOException {
        try (RandomAccessFile raf = new RandomAccessFile(zipFile, "r")) {
            long fileLen = raf.length();
            if (fileLen < 22) {
                throw new IOException("OTA archive truncated");
            }
            int tailLen = (int) Math.min(fileLen, 65_557L);
            long tailStart = fileLen - tailLen;
            byte[] tail = new byte[tailLen];
            raf.seek(tailStart);
            raf.readFully(tail);

            int eocdOffset = -1;
            for (int pos = tailLen - 22; pos >= 0; pos--) {
                if (u32(tail, pos) == 0x06054B50L) {
                    int commentLen = u16(tail, pos + 20);
                    if (pos + 22 + commentLen == tailLen) {
                        eocdOffset = pos;
                        break;
                    }
                }
            }
            if (eocdOffset < 0) {
                throw new IOException("OTA archive missing end-of-central-directory record");
            }

            long totalEntries = u16(tail, eocdOffset + 10);
            long cdSize = u32(tail, eocdOffset + 12);
            long cdOffset = u32(tail, eocdOffset + 16);

            if ((totalEntries == 0xFFFFL || cdSize == 0xFFFFFFFFL || cdOffset == 0xFFFFFFFFL)
                && eocdOffset >= 20
                && u32(tail, eocdOffset - 20) == 0x07064B50L) {
                long z64Offset = u64(tail, eocdOffset - 12);
                if (z64Offset < 0 || z64Offset > fileLen - 56) {
                    throw new IOException("Corrupt ZIP64 EOCD offset");
                }
                byte[] z64 = new byte[56];
                raf.seek(z64Offset);
                raf.readFully(z64);
                if (u32(z64, 0) != 0x06064B50L) {
                    throw new IOException("Corrupt ZIP64 EOCD signature");
                }
                totalEntries = u64(z64, 32);
                cdSize = u64(z64, 40);
                cdOffset = u64(z64, 48);
            }

            if (totalEntries < 0 || totalEntries > maxEntryCount) {
                throw new SecurityException("OTA archive exceeds max entry count");
            }
            if (cdOffset < 0 || cdSize < 0 || cdSize > MAX_CENTRAL_DIR_BYTES || cdOffset + cdSize > fileLen) {
                throw new IOException("OTA central directory out of bounds");
            }

            byte[] cd = new byte[(int) cdSize];
            raf.seek(cdOffset);
            raf.readFully(cd);

            int cursor = 0;
            for (long i = 0; i < totalEntries; i++) {
                if (cursor > cd.length - 46 || u32(cd, cursor) != 0x02014B50L) {
                    throw new IOException("Corrupt OTA central directory entry");
                }
                int versionMadeBy = u16(cd, cursor + 4);
                int gpFlags = u16(cd, cursor + 8);
                int nameLen = u16(cd, cursor + 28);
                int extraLen = u16(cd, cursor + 30);
                int commentLen = u16(cd, cursor + 32);
                long externalAttrs = u32(cd, cursor + 38);

                int next = cursor + 46 + nameLen + extraLen + commentLen;
                if (next > cd.length) {
                    throw new IOException("Truncated OTA central directory entry");
                }
                String entryName = new String(cd, cursor + 46, nameLen, StandardCharsets.UTF_8);
                if ((gpFlags & 0x0001) != 0) {
                    throw new SecurityException("Encrypted ZIP entries are forbidden: " + entryName);
                }
                int hostOs = (versionMadeBy >>> 8) & 0xFF;
                if (hostOs == 3 || hostOs == 19) {
                    long mode = (externalAttrs >>> 16) & 0xF000L;
                    if (mode == 0xA000L) {
                        throw new SecurityException("Symlinks are forbidden in OTA archive: " + entryName);
                    }
                }
                cursor = next;
            }
        }
    }

    private static int u16(byte[] b, int o) {
        return (b[o] & 0xFF) | ((b[o + 1] & 0xFF) << 8);
    }

    private static long u32(byte[] b, int o) {
        return ((long) (b[o] & 0xFF))
            | (((long) (b[o + 1] & 0xFF)) << 8)
            | (((long) (b[o + 2] & 0xFF)) << 16)
            | (((long) (b[o + 3] & 0xFF)) << 24);
    }

    private static long u64(byte[] b, int o) {
        return u32(b, o) | (u32(b, o + 4) << 32);
    }

    static String sanitizeEntryPath(String rawName, boolean isDirectory) {
        if (rawName == null || rawName.isEmpty()) {
            throw new SecurityException("Empty ZIP entry name");
        }
        if (rawName.indexOf('\0') >= 0 || rawName.indexOf('\\') >= 0) {
            throw new SecurityException("Illegal character in ZIP entry: " + rawName);
        }
        for (int i = 0; i < rawName.length(); i++) {
            if (rawName.charAt(i) < 0x20) {
                throw new SecurityException("Control character in ZIP entry");
            }
        }
        if (rawName.startsWith("/")) {
            throw new SecurityException("Absolute path in ZIP entry: " + rawName);
        }
        String trimmed = isDirectory && rawName.endsWith("/")
            ? rawName.substring(0, rawName.length() - 1)
            : rawName;
        if (trimmed.isEmpty() && isDirectory) {
            return "";
        }
        String[] parts = trimmed.split("/", -1);
        for (String part : parts) {
            if (part.isEmpty() || ".".equals(part) || "..".equals(part)) {
                throw new SecurityException("Path traversal or invalid segment in ZIP entry: " + rawName);
            }
        }
        return trimmed;
    }

    private static File resolveContained(File destCanonical, String allowedPrefix, String relPath)
        throws IOException {
        File candidate = new File(destCanonical, relPath).getCanonicalFile();
        if (!candidate.getPath().startsWith(allowedPrefix)) {
            throw new SecurityException("ZIP entry escapes destination directory: " + relPath);
        }
        return candidate;
    }
}
