package dev.minipod.app.ota;

import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/**
 * Zero-dependency strict JSON object parser & serializer supporting the subset needed by OTA
 * manifests and persisted OTA state (flat object of strings, integers, booleans, nulls, and string
 * arrays). Runs identically on Android API 26+ and plain JVM unit tests without {@code org.json}
 * runtime stubs.
 */
public final class VibeOtaJson {
    private VibeOtaJson() {}

    public static Map<String, Object> parseObject(String json) {
        if (json == null) throw new IllegalArgumentException("JSON input is null");
        Parser p = new Parser(json);
        p.skipWs();
        Map<String, Object> obj = p.readObject(0);
        p.skipWs();
        if (!p.eof()) {
            throw new IllegalArgumentException("Unexpected trailing JSON content at " + p.pos);
        }
        return obj;
    }

    public static String stringifyObject(Map<String, Object> map) {
        StringBuilder sb = new StringBuilder();
        sb.append("{\n");
        int idx = 0;
        int size = map.size();
        for (Map.Entry<String, Object> e : map.entrySet()) {
            sb.append("  ");
            appendString(sb, e.getKey());
            sb.append(": ");
            appendValue(sb, e.getValue());
            if (++idx < size) sb.append(',');
            sb.append('\n');
        }
        sb.append("}\n");
        return sb.toString();
    }

    public static String optString(Map<String, Object> map, String key) {
        Object v = map.get(key);
        return v instanceof String ? (String) v : null;
    }

    public static Long optLong(Map<String, Object> map, String key) {
        Object v = map.get(key);
        return v instanceof Long ? (Long) v : null;
    }

    public static List<String> optStringList(Map<String, Object> map, String key) {
        Object v = map.get(key);
        List<String> out = new ArrayList<>();
        if (v instanceof List<?>) {
            for (Object item : (List<?>) v) {
                if (item instanceof String) {
                    out.add((String) item);
                }
            }
        }
        return out;
    }

    private static void appendValue(StringBuilder sb, Object value) {
        if (value == null) {
            sb.append("null");
        } else if (value instanceof String) {
            appendString(sb, (String) value);
        } else if (value instanceof Boolean || value instanceof Number) {
            sb.append(value.toString());
        } else if (value instanceof List<?>) {
            sb.append('[');
            List<?> list = (List<?>) value;
            for (int i = 0; i < list.size(); i++) {
                if (i > 0) sb.append(", ");
                appendValue(sb, list.get(i));
            }
            sb.append(']');
        } else {
            throw new IllegalArgumentException("Unsupported JSON value type: " + value.getClass());
        }
    }

    private static void appendString(StringBuilder sb, String s) {
        sb.append('"');
        for (int i = 0; i < s.length(); i++) {
            char c = s.charAt(i);
            switch (c) {
                case '"': sb.append("\\\""); break;
                case '\\': sb.append("\\\\"); break;
                case '\b': sb.append("\\b"); break;
                case '\f': sb.append("\\f"); break;
                case '\n': sb.append("\\n"); break;
                case '\r': sb.append("\\r"); break;
                case '\t': sb.append("\\t"); break;
                default:
                    if (c < 0x20) {
                        sb.append(String.format("\\u%04x", (int) c));
                    } else {
                        sb.append(c);
                    }
            }
        }
        sb.append('"');
    }

    private static final class Parser {
        private final String s;
        private int pos = 0;

        Parser(String s) {
            this.s = s;
        }

        boolean eof() {
            return pos >= s.length();
        }

        void skipWs() {
            while (!eof()) {
                char c = s.charAt(pos);
                if (c == ' ' || c == '\t' || c == '\r' || c == '\n') pos++;
                else break;
            }
        }

        Map<String, Object> readObject(int depth) {
            if (depth > 4) throw new IllegalArgumentException("JSON nesting too deep");
            expect('{');
            Map<String, Object> out = new LinkedHashMap<>();
            skipWs();
            if (!eof() && s.charAt(pos) == '}') {
                pos++;
                return out;
            }
            while (true) {
                skipWs();
                String key = readString();
                skipWs();
                expect(':');
                skipWs();
                Object val = readValue(depth + 1);
                out.put(key, val);
                skipWs();
                if (eof()) throw new IllegalArgumentException("Unterminated JSON object");
                char next = s.charAt(pos++);
                if (next == '}') break;
                if (next != ',') {
                    throw new IllegalArgumentException("Expected ',' or '}' at " + (pos - 1));
                }
            }
            return out;
        }

        private Object readValue(int depth) {
            if (depth > 4) throw new IllegalArgumentException("JSON nesting too deep");
            if (eof()) throw new IllegalArgumentException("Unexpected EOF in JSON value");
            char c = s.charAt(pos);
            if (c == '"') return readString();
            if (c == '[') return readArray(depth + 1);
            if (c == '{') return readObject(depth + 1);
            if (c == 't') {
                expectLiteral("true");
                return Boolean.TRUE;
            }
            if (c == 'f') {
                expectLiteral("false");
                return Boolean.FALSE;
            }
            if (c == 'n') {
                expectLiteral("null");
                return null;
            }
            if (c == '-' || (c >= '0' && c <= '9')) return readNumber();
            throw new IllegalArgumentException("Unexpected JSON token '" + c + "' at " + pos);
        }

        private List<Object> readArray(int depth) {
            if (depth > 4) throw new IllegalArgumentException("JSON nesting too deep");
            expect('[');
            List<Object> list = new ArrayList<>();
            skipWs();
            if (!eof() && s.charAt(pos) == ']') {
                pos++;
                return list;
            }
            while (true) {
                skipWs();
                list.add(readValue(depth + 1));
                skipWs();
                if (eof()) throw new IllegalArgumentException("Unterminated JSON array");
                char next = s.charAt(pos++);
                if (next == ']') break;
                if (next != ',') {
                    throw new IllegalArgumentException("Expected ',' or ']' at " + (pos - 1));
                }
            }
            return list;
        }

        private String readString() {
            expect('"');
            StringBuilder sb = new StringBuilder();
            while (!eof()) {
                char c = s.charAt(pos++);
                if (c == '"') return sb.toString();
                if (c < 0x20) {
                    throw new IllegalArgumentException("Unescaped control char in JSON string");
                }
                if (c == '\\') {
                    if (eof()) throw new IllegalArgumentException("Unterminated JSON escape");
                    char esc = s.charAt(pos++);
                    switch (esc) {
                        case '"': sb.append('"'); break;
                        case '\\': sb.append('\\'); break;
                        case '/': sb.append('/'); break;
                        case 'b': sb.append('\b'); break;
                        case 'f': sb.append('\f'); break;
                        case 'n': sb.append('\n'); break;
                        case 'r': sb.append('\r'); break;
                        case 't': sb.append('\t'); break;
                        case 'u':
                            if (pos + 4 > s.length()) {
                                throw new IllegalArgumentException("Incomplete \\u escape");
                            }
                            int code = 0;
                            for (int i = 0; i < 4; i++) {
                                char hc = s.charAt(pos + i);
                                int digit = Character.digit(hc, 16);
                                if (digit < 0) {
                                    throw new IllegalArgumentException("Invalid \\u hex escape");
                                }
                                code = (code << 4) | digit;
                            }
                            sb.append((char) code);
                            pos += 4;
                            break;
                        default:
                            throw new IllegalArgumentException("Invalid JSON escape \\" + esc);
                    }
                } else {
                    sb.append(c);
                }
            }
            throw new IllegalArgumentException("Unterminated JSON string");
        }

        private Number readNumber() {
            int start = pos;
            if (s.charAt(pos) == '-') pos++;
            int digitsStart = pos;
            while (!eof()) {
                char c = s.charAt(pos);
                if (c >= '0' && c <= '9') pos++;
                else break;
            }
            if (pos == digitsStart) {
                throw new IllegalArgumentException("Invalid JSON number at " + start);
            }
            boolean isFloat = false;
            if (!eof() && s.charAt(pos) == '.') {
                isFloat = true;
                pos++;
                int fracStart = pos;
                while (!eof() && s.charAt(pos) >= '0' && s.charAt(pos) <= '9') pos++;
                if (pos == fracStart) throw new IllegalArgumentException("Invalid JSON fraction");
            }
            if (!eof() && (s.charAt(pos) == 'e' || s.charAt(pos) == 'E')) {
                isFloat = true;
                pos++;
                if (!eof() && (s.charAt(pos) == '+' || s.charAt(pos) == '-')) pos++;
                int expStart = pos;
                while (!eof() && s.charAt(pos) >= '0' && s.charAt(pos) <= '9') pos++;
                if (pos == expStart) throw new IllegalArgumentException("Invalid JSON exponent");
            }
            String token = s.substring(start, pos);
            if (isFloat) {
                return Double.valueOf(token);
            }
            return Long.valueOf(token);
        }

        private void expect(char expected) {
            if (eof() || s.charAt(pos) != expected) {
                throw new IllegalArgumentException("Expected '" + expected + "' at " + pos);
            }
            pos++;
        }

        private void expectLiteral(String lit) {
            if (!s.startsWith(lit, pos)) {
                throw new IllegalArgumentException("Expected '" + lit + "' at " + pos);
            }
            pos += lit.length();
        }
    }
}
