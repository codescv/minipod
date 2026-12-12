package dev.minipod.app;

import java.nio.charset.StandardCharsets;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * Pure-Java idempotent secret redactor for diagnostic logs.
 *
 * <p>Invariant: {@code redact(redact(x)).equals(redact(x))} for all inputs {@code x}.
 * Always run {@link #redact(String)} BEFORE truncating a line so truncation never bisects a secret.
 */
final class DiagnosticLogRedactor {

    private static final String SECRET_KEY_CORE =
        "(?:[A-Za-z0-9]+[_-])*"
            + "(?:pass(?:word|phrase)?|passwd|pwd|psk|secret"
            + "|client[_-]secret|access[_-]token|refresh[_-]token|id[_-]token"
            + "|api[_-]?key|x[_-](?:goog[_-])?api[_-]key|pin)";

    private static final Pattern WIFI_QR =
        Pattern.compile("(WIFI:(?:[A-Za-z]{1,8}:(?:\\\\.|[^;\\\\])*+;)*?P:)((?:\\\\.|[^;\\\\])++)");

    private static final Pattern AUTH_HEADER =
        Pattern.compile(
            "(Authorization\\s*:\\s*(?:Bearer|Basic)\\s+)((?:(?!\\\\n)[^\\s,;'\"`<>])++)",
            Pattern.CASE_INSENSITIVE
        );

    private static final Pattern STANDALONE_BEARER_BASIC =
        Pattern.compile(
            "(?:(?<=\\\\n)|\\b)(Bearer|Basic)\\s+[A-Za-z0-9._~+/=-]{8,}",
            Pattern.CASE_INSENSITIVE
        );

    private static final Pattern URL_CREDENTIALS =
        Pattern.compile(
            "(?:(?<=\\\\n)|\\b)((?:https?|ftps?|webdavs?|wss?)://)([^/\\s:@]+):([^/\\s]+)@",
            Pattern.CASE_INSENSITIVE
        );

    private static final Pattern JSON_SECRET =
        Pattern.compile(
            "\"(" + SECRET_KEY_CORE + ")\"\\s*:\\s*\"((?:\\\\.|[^\"\\\\])*+)\"",
            Pattern.CASE_INSENSITIVE
        );

    private static final Pattern SINGLE_QUOTED_SECRET =
        Pattern.compile(
            "'(" + SECRET_KEY_CORE + ")'\\s*:\\s*'((?:\\\\.|[^'\\\\])*+)'",
            Pattern.CASE_INSENSITIVE
        );

    private static final Pattern QUERY_SECRET =
        Pattern.compile(
            "([?&](?:key|api[_-]?key|access[_-]token|refresh[_-]token|id[_-]token"
                + "|client[_-]secret|pass(?:word|phrase)?|passwd|pwd|secret|code)=)"
                + "((?:(?!\\\\n)[^&\\s#\"'<>])++)",
            Pattern.CASE_INSENSITIVE
        );

    private static final Pattern KV_SECRET =
        Pattern.compile(
            "(?:(?<=\\\\n)|(?<![A-Za-z0-9_-]))(" + SECRET_KEY_CORE + ")(\\s*[:=]\\s*)"
                + "(\"[^\"]++\"|'[^']++'|(?:(?!\\\\n)[^\\s&;,\\)\\]\\}\"'<>])++)",
            Pattern.CASE_INSENSITIVE
        );

    private static final Pattern GOOGLE_API_KEY =
        Pattern.compile("(?:(?<=\\\\n)|(?<![A-Za-z0-9_-]))AIza[0-9A-Za-z_-]{20,}");

    private static final Pattern JSON_SESSION_TOKEN =
        Pattern.compile(
            "\"(tok|token)\"\\s*:\\s*\"((?:\\\\.|[^\"\\\\])*+)\"",
            Pattern.CASE_INSENSITIVE
        );

    private static final Pattern KV_SESSION_TOKEN =
        Pattern.compile(
            "(?:(?<=\\\\n)|(?<![A-Za-z0-9_\"-]))(tok|token)(\\s*[:=]\\s*)((?:(?!\\\\n)[^\\s&;,\\)\\]\\}\"'<>])++)",
            Pattern.CASE_INSENSITIVE
        );

    private static final Pattern ALREADY_MASKED_TOKEN = Pattern.compile("^.{0,4}\u2026$");

    private DiagnosticLogRedactor() {}

    static String redact(String input) {
        if (input == null || input.isEmpty()) return input == null ? "" : input;
        String out = replaceGroupPrefix(WIFI_QR, input, "<redacted>");
        out = replaceGroupPrefix(AUTH_HEADER, out, "<redacted>");
        out = replaceStandaloneBearerBasic(out);
        out = replaceUrlCredentials(out);
        out = replaceJsonSecret(out);
        out = replaceSingleQuotedSecret(out);
        out = replaceGroupPrefix(QUERY_SECRET, out, "<redacted>");
        out = replaceKvSecret(out);
        out = GOOGLE_API_KEY.matcher(out).replaceAll("<redacted>");
        out = replaceJsonSessionToken(out);
        out = replaceKvSessionToken(out);
        return out;
    }

    /** Truncates {@code text} to at most {@code maxChars} UTF-16 code units without splitting surrogates. */
    static String truncateCharsSafe(String text, int maxChars) {
        if (text == null || maxChars <= 0) return "";
        if (text.length() <= maxChars) return text;
        int end = maxChars;
        if (end > 0 && Character.isHighSurrogate(text.charAt(end - 1))) {
            end--;
        }
        return text.substring(0, end) + "\u2026";
    }

    /** Truncates {@code text} to at most {@code maxBytes} UTF-8 bytes without splitting codepoints. */
    static String truncatePrefixUtf8(String text, int maxBytes) {
        if (text == null || maxBytes <= 0) return "";
        byte[] all = text.getBytes(StandardCharsets.UTF_8);
        if (all.length <= maxBytes) return text;
        int len = maxBytes;
        // Back up past UTF-8 continuation bytes (10xxxxxx).
        while (len > 0 && (all[len] & 0xC0) == 0x80) {
            len--;
        }
        return new String(all, 0, len, StandardCharsets.UTF_8);
    }

    private static String replaceGroupPrefix(Pattern pattern, String input, String replacement) {
        Matcher m = pattern.matcher(input);
        StringBuffer sb = new StringBuffer(input.length());
        while (m.find()) {
            m.appendReplacement(sb, Matcher.quoteReplacement(m.group(1) + replacement));
        }
        m.appendTail(sb);
        return sb.toString();
    }

    private static String replaceStandaloneBearerBasic(String input) {
        Matcher m = STANDALONE_BEARER_BASIC.matcher(input);
        StringBuffer sb = new StringBuffer(input.length());
        while (m.find()) {
            m.appendReplacement(sb, Matcher.quoteReplacement(m.group(1) + " <redacted>"));
        }
        m.appendTail(sb);
        return sb.toString();
    }

    private static String replaceUrlCredentials(String input) {
        Matcher m = URL_CREDENTIALS.matcher(input);
        StringBuffer sb = new StringBuffer(input.length());
        while (m.find()) {
            String replacement = m.group(1) + m.group(2) + ":<redacted>@";
            m.appendReplacement(sb, Matcher.quoteReplacement(replacement));
        }
        m.appendTail(sb);
        return sb.toString();
    }

    private static String replaceJsonSecret(String input) {
        Matcher m = JSON_SECRET.matcher(input);
        StringBuffer sb = new StringBuffer(input.length());
        while (m.find()) {
            String replacement = "\"" + m.group(1) + "\":\"<redacted>\"";
            m.appendReplacement(sb, Matcher.quoteReplacement(replacement));
        }
        m.appendTail(sb);
        return sb.toString();
    }

    private static String replaceSingleQuotedSecret(String input) {
        Matcher m = SINGLE_QUOTED_SECRET.matcher(input);
        StringBuffer sb = new StringBuffer(input.length());
        while (m.find()) {
            String replacement = "'" + m.group(1) + "':'<redacted>'";
            m.appendReplacement(sb, Matcher.quoteReplacement(replacement));
        }
        m.appendTail(sb);
        return sb.toString();
    }

    private static String replaceKvSecret(String input) {
        Matcher m = KV_SECRET.matcher(input);
        StringBuffer sb = new StringBuffer(input.length());
        while (m.find()) {
            String val = m.group(3);
            if ("<redacted>".equals(val) || "\"<redacted>\"".equals(val) || "'<redacted>'".equals(val)) {
                m.appendReplacement(sb, Matcher.quoteReplacement(m.group(0)));
            } else {
                String replacement = m.group(1) + m.group(2) + "<redacted>";
                m.appendReplacement(sb, Matcher.quoteReplacement(replacement));
            }
        }
        m.appendTail(sb);
        return sb.toString();
    }

    private static String replaceJsonSessionToken(String input) {
        Matcher m = JSON_SESSION_TOKEN.matcher(input);
        StringBuffer sb = new StringBuffer(input.length());
        while (m.find()) {
            String masked = maskSessionToken(m.group(2));
            String replacement = "\"" + m.group(1) + "\":\"" + masked + "\"";
            m.appendReplacement(sb, Matcher.quoteReplacement(replacement));
        }
        m.appendTail(sb);
        return sb.toString();
    }

    private static String replaceKvSessionToken(String input) {
        Matcher m = KV_SESSION_TOKEN.matcher(input);
        StringBuffer sb = new StringBuffer(input.length());
        while (m.find()) {
            String val = m.group(3);
            String masked = maskSessionToken(val);
            if (masked.equals(val)) {
                m.appendReplacement(sb, Matcher.quoteReplacement(m.group(0)));
            } else {
                String replacement = m.group(1) + m.group(2) + masked;
                m.appendReplacement(sb, Matcher.quoteReplacement(replacement));
            }
        }
        m.appendTail(sb);
        return sb.toString();
    }

    private static String maskSessionToken(String raw) {
        if (raw == null || raw.isEmpty()) return "";
        if ("<redacted>".equals(raw) || ALREADY_MASKED_TOKEN.matcher(raw).matches()) {
            return raw;
        }
        int codePointCount = raw.codePointCount(0, raw.length());
        if (codePointCount <= 4) {
            return "\u2026";
        }
        int endIdx = raw.offsetByCodePoints(0, 4);
        return raw.substring(0, endIdx) + "\u2026";
    }
}
