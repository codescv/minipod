package dev.minipod.app.ota;

import java.util.ArrayList;
import java.util.List;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/** Strict SemVer validator and comparator shared across OTA manifest & state checks. */
public final class VibeOtaSemver {
    private static final Pattern SEMVER_PATTERN = Pattern.compile(
        "^([0-9]{1,9})\\.([0-9]{1,9})\\.([0-9]{1,9})(?:-([0-9A-Za-z.-]+))?$"
    );
    private static final int MAX_VERSION_LEN = 64;

    private VibeOtaSemver() {}

    public static boolean isValid(String version) {
        if (version == null || version.isEmpty() || version.length() > MAX_VERSION_LEN) {
            return false;
        }
        Matcher m = SEMVER_PATTERN.matcher(version);
        if (!m.matches()) return false;
        String pre = m.group(4);
        if (pre != null) {
            String[] parts = pre.split("\\.", -1);
            for (String part : parts) {
                if (part.isEmpty()) return false;
            }
        }
        return true;
    }

    /**
     * Compares two SemVer strings (accepting optional leading {@code v}).
     * Release versions sort higher than prerelease versions of the same major.minor.patch.
     */
    public static int compare(String rawA, String rawB) {
        Parsed a = parse(rawA);
        Parsed b = parse(rawB);
        if (a.major != b.major) return Long.compare(a.major, b.major);
        if (a.minor != b.minor) return Long.compare(a.minor, b.minor);
        if (a.patch != b.patch) return Long.compare(a.patch, b.patch);
        if (a.pre.isEmpty() && b.pre.isEmpty()) return 0;
        if (a.pre.isEmpty()) return 1;
        if (b.pre.isEmpty()) return -1;
        int len = Math.min(a.pre.size(), b.pre.size());
        for (int i = 0; i < len; i++) {
            String pa = a.pre.get(i);
            String pb = b.pre.get(i);
            if (pa.equals(pb)) continue;
            boolean numA = isDigits(pa);
            boolean numB = isDigits(pb);
            if (numA && numB) {
                int cmp = compareNumericStrings(pa, pb);
                if (cmp != 0) return cmp;
            } else if (numA) {
                return -1;
            } else if (numB) {
                return 1;
            } else {
                int cmp = pa.compareTo(pb);
                if (cmp != 0) return cmp;
            }
        }
        return Integer.compare(a.pre.size(), b.pre.size());
    }

    private static Parsed parse(String raw) {
        String s = raw == null ? "" : raw.trim();
        if (s.startsWith("v") || s.startsWith("V")) {
            s = s.substring(1).trim();
        }
        Matcher m = SEMVER_PATTERN.matcher(s);
        if (!m.matches()) {
            return new Parsed(0, 0, 0, new ArrayList<>());
        }
        long major = Long.parseLong(m.group(1));
        long minor = Long.parseLong(m.group(2));
        long patch = Long.parseLong(m.group(3));
        List<String> pre = new ArrayList<>();
        String preRaw = m.group(4);
        if (preRaw != null && !preRaw.isEmpty()) {
            for (String p : preRaw.split("\\.", -1)) {
                pre.add(p);
            }
        }
        return new Parsed(major, minor, patch, pre);
    }

    private static boolean isDigits(String s) {
        if (s.isEmpty()) return false;
        for (int i = 0; i < s.length(); i++) {
            char c = s.charAt(i);
            if (c < '0' || c > '9') return false;
        }
        return true;
    }

    private static int compareNumericStrings(String a, String b) {
        String na = stripLeadingZeros(a);
        String nb = stripLeadingZeros(b);
        if (na.length() != nb.length()) return Integer.compare(na.length(), nb.length());
        return na.compareTo(nb);
    }

    private static String stripLeadingZeros(String s) {
        int i = 0;
        while (i < s.length() - 1 && s.charAt(i) == '0') i++;
        return s.substring(i);
    }

    private static final class Parsed {
        final long major;
        final long minor;
        final long patch;
        final List<String> pre;

        Parsed(long major, long minor, long patch, List<String> pre) {
            this.major = major;
            this.minor = minor;
            this.patch = patch;
            this.pre = pre;
        }
    }
}
