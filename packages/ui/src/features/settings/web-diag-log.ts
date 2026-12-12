/**
 * Zero-dependency in-memory Web/JS diagnostic ring buffer (`max 500 entries / 64 KiB UTF-8`).
 *
 * - Strictly 0 disk / IndexedDB / localStorage writes.
 * - Idempotent `installWebDiagLog()` wraps `console.warn` / `console.error` and subscribes to
 *   `window` `'error'` & `'unhandledrejection'`.
 * - Secret redaction runs BEFORE line truncation so tokens are never bisected.
 * - `exportRecentWebLogs(windowMs, maxBytes)` filters to the last 10 min and preserves the newest
 *   lines at clean newline boundaries.
 */

export const WEB_DIAG_MAX_ENTRIES = 500;
export const WEB_DIAG_MAX_BYTES = 64 * 1024;
export const WEB_DIAG_DEFAULT_WINDOW_MS = 600_000;
export const WEB_DIAG_DEFAULT_EXPORT_BYTES = 48 * 1024;
export const WEB_DIAG_MAX_MESSAGE_CHARS = 1000;

interface WebDiagEntry {
  readonly epochMs: number;
  readonly line: string;
  readonly bytes: number;
}

const UTF8_ENCODER = typeof TextEncoder !== 'undefined' ? new TextEncoder() : null;

function utf8ByteLength(text: string): number {
  if (UTF8_ENCODER) {
    return UTF8_ENCODER.encode(text).length;
  }
  let bytes = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code <= 0x7f) {
      bytes += 1;
    } else if (code <= 0x7ff) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      bytes += 4;
      i += 1;
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

function pad2(n: number): string {
  return n < 10 ? `0${n}` : `${n}`;
}

function pad3(n: number): string {
  if (n < 10) return `00${n}`;
  if (n < 100) return `0${n}`;
  return `${n}`;
}

/** Local-time ISO-8601 timestamp with explicit numeric UTC offset (`±HH:MM`, never `Z`). */
export function formatWebDiagTimestamp(epochMs: number): string {
  const d = new Date(epochMs);
  const year = d.getFullYear();
  const month = pad2(d.getMonth() + 1);
  const day = pad2(d.getDate());
  const hour = pad2(d.getHours());
  const min = pad2(d.getMinutes());
  const sec = pad2(d.getSeconds());
  const ms = pad3(d.getMilliseconds());
  const offsetMin = -d.getTimezoneOffset();
  const sign = offsetMin >= 0 ? '+' : '-';
  const absOffset = Math.abs(offsetMin);
  const offH = pad2(Math.floor(absOffset / 60));
  const offM = pad2(absOffset % 60);
  return `${year}-${month}-${day}T${hour}:${min}:${sec}.${ms}${sign}${offH}:${offM}`;
}

function sanitizeTag(tag: string): string {
  const cleaned = tag.trim().toUpperCase().replace(/[^A-Z0-9_-]/g, '');
  return cleaned || 'APP';
}

function truncateSafeChars(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  let end = maxChars;
  if (end > 0) {
    const lastCode = text.charCodeAt(end - 1);
    if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
      end -= 1;
    }
  }
  return `${text.slice(0, end)}…`;
}

const SECRET_KEY_CORE =
  '(?:[A-Za-z0-9]+[_-])*(?:pass(?:word|phrase)?|passwd|pwd|psk|secret|client[_-]secret|access[_-]token|refresh[_-]token|id[_-]token|api[_-]?key|x[_-](?:goog[_-])?api[_-]key|pin)';

const WIFI_QR_RE = /(WIFI:(?:[A-Za-z]{1,8}:(?:\\.|[^;\\])*;)*?P:)((?:\\.|[^;\\])+)/g;
const AUTH_HEADER_RE = /(Authorization\s*:\s*(?:Bearer|Basic)\s+)((?:(?!\\n)[^\s,;'"`<>])+)/gi;
const STANDALONE_BEARER_BASIC_RE = /(?:(?<=\\n)|\b)(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi;
const URL_CREDS_RE = /(?:(?<=\\n)|\b)((?:https?|ftps?|webdavs?|wss?):\/\/)([^/\s:@]+):([^/\s]+)@/gi;
const JSON_SECRET_RE = new RegExp(`"(${SECRET_KEY_CORE})"\\s*:\\s*"((?:\\\\.|[^"\\\\])*)"`, 'gi');
const SINGLE_QUOTED_SECRET_RE = new RegExp(`'(${SECRET_KEY_CORE})'\\s*:\\s*'((?:\\\\.|[^'\\\\])*)'`, 'gi');
const QUERY_SECRET_RE =
  /([?&](?:key|api[_-]?key|access[_-]token|refresh[_-]token|id[_-]token|client[_-]secret|pass(?:word|phrase)?|passwd|pwd|secret|code)=)((?:(?!\\n)[^&\s#"'<>])+)/gi;
const KV_SECRET_RE = new RegExp(
  `(?:(?<=\\\\n)|(?<![A-Za-z0-9_-]))(${SECRET_KEY_CORE})(\\s*[:=]\\s*)("[^"]+"|'[^']+'|(?:(?!\\\\n)[^\\s&;,\\)\\]\\}"'<>])+)`,
  'gi',
);
const GOOGLE_API_KEY_RE = /(?:(?<=\\n)|(?<![A-Za-z0-9_-]))AIza[0-9A-Za-z_-]{20,}/g;
const JSON_SESSION_TOKEN_RE = /"(tok|token)"\s*:\s*"((?:\\.|[^"\\])*)"/gi;
const KV_SESSION_TOKEN_RE = /(?:(?<=\\n)|(?<![A-Za-z0-9_"-]))(tok|token)(\s*[:=]\s*)((?:(?!\\n)[^\s&;,\)\]\}"'<>])+)/gi;

function maskSessionToken(raw: string): string {
  if (!raw) return '';
  if (raw === '<redacted>' || /^.{0,4}…$/u.test(raw)) return raw;
  const chars = Array.from(raw);
  if (chars.length <= 4) return '…';
  return `${chars.slice(0, 4).join('')}…`;
}

/**
 * Idempotent secret redactor aligned with the cross-platform diagnostic log spec.
 * Invariant: `redactWebLog(redactWebLog(x)) === redactWebLog(x)`.
 */
export function redactWebLog(input: string): string {
  if (!input) return input;
  let out = input;
  out = out.replace(WIFI_QR_RE, '$1<redacted>');
  out = out.replace(AUTH_HEADER_RE, '$1<redacted>');
  out = out.replace(STANDALONE_BEARER_BASIC_RE, '$1 <redacted>');
  out = out.replace(URL_CREDS_RE, '$1$2:<redacted>@');
  out = out.replace(JSON_SECRET_RE, (_m, key: string) => `"${key}":"<redacted>"`);
  out = out.replace(SINGLE_QUOTED_SECRET_RE, (_m, key: string) => `'${key}':'<redacted>'`);
  out = out.replace(QUERY_SECRET_RE, '$1<redacted>');
  out = out.replace(KV_SECRET_RE, (full, key: string, sep: string, val: string) => {
    if (val === '<redacted>' || val === '"<redacted>"' || val === "'<redacted>'") {
      return full;
    }
    return `${key}${sep}<redacted>`;
  });
  out = out.replace(GOOGLE_API_KEY_RE, '<redacted>');
  out = out.replace(JSON_SESSION_TOKEN_RE, (_m, key: string, val: string) => {
    return `"${key}":"${maskSessionToken(val)}"`;
  });
  out = out.replace(KV_SESSION_TOKEN_RE, (full, key: string, sep: string, val: string) => {
    const masked = maskSessionToken(val);
    if (masked === val) return full;
    return `${key}${sep}${masked}`;
  });
  return out;
}

function serializeArg(value: unknown): string {
  if (value === null) return 'null';
  if (value === undefined) return 'undefined';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') {
    return String(value);
  }
  if (typeof value === 'symbol') return value.toString();
  if (value instanceof Error) {
    const base = `${value.name || 'Error'}: ${value.message || ''}`.trim();
    if (!value.stack) return base;
    const stackLines = value.stack
      .split(/\r?\n/)
      .slice(0, 4)
      .map((s) => s.trim())
      .filter(Boolean);
    return stackLines.length > 0 ? stackLines.join(' | ') : base;
  }
  try {
    const seen = new WeakSet<object>();
    const json = JSON.stringify(value, (_k, v: unknown) => {
      if (v instanceof Error) {
        return { name: v.name, message: v.message };
      }
      if (typeof v === 'bigint') {
        return v.toString();
      }
      if (typeof v === 'object' && v !== null) {
        if (seen.has(v)) return '[Circular]';
        seen.add(v);
      }
      return v;
    });
    return json ?? String(value);
  } catch {
    return Object.prototype.toString.call(value);
  }
}

function formatArgs(args: readonly unknown[]): string {
  return args.map(serializeArg).join(' ');
}

/**
 * Newest-preserving UTF-8 truncation at clean newline boundaries with an explicit
 * `# … truncated <N> earlier bytes …\n` header when earlier content is dropped.
 */
export function truncateNewestLinesUtf8(text: string, maxBytes: number): string {
  if (maxBytes <= 0 || !text) return '';
  const totalBytes = utf8ByteLength(text);
  if (totalBytes <= maxBytes) return text;

  const lines = text.split('\n');
  const kept: string[] = [];
  let keptBytes = 0;

  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!;
    const lineBytes = utf8ByteLength(line) + (kept.length > 0 ? 1 : 0);
    const droppedEstimate = Math.max(1, totalBytes - (keptBytes + lineBytes));
    const marker = `# … truncated ${droppedEstimate} earlier bytes …\n`;
    const markerBytes = utf8ByteLength(marker);
    if (keptBytes + lineBytes + markerBytes <= maxBytes) {
      kept.push(line);
      keptBytes += lineBytes;
    } else {
      break;
    }
  }

  if (kept.length === 0) {
    // Even the single newest line exceeds maxBytes; keep a clean tail with marker if it fits.
    const newest = lines[lines.length - 1] ?? '';
    const marker = `# … truncated ${totalBytes} earlier bytes …\n`;
    const markerBytes = utf8ByteLength(marker);
    const budget = Math.max(0, maxBytes - markerBytes);
    if (budget <= 0) return '';
    let slice = newest;
    while (slice.length > 0 && utf8ByteLength(slice) > budget) {
      slice = slice.slice(Math.max(1, Math.floor(slice.length / 4)));
    }
    const dropped = Math.max(1, totalBytes - utf8ByteLength(slice));
    return `# … truncated ${dropped} earlier bytes …\n${slice}`;
  }

  kept.reverse();
  const body = kept.join('\n');
  const droppedBytes = Math.max(1, totalBytes - utf8ByteLength(body));
  const marker = `# … truncated ${droppedBytes} earlier bytes …\n`;
  if (utf8ByteLength(marker) + utf8ByteLength(body) > maxBytes && kept.length > 1) {
    kept.shift();
    const smaller = kept.join('\n');
    const smallerDropped = Math.max(1, totalBytes - utf8ByteLength(smaller));
    return `# … truncated ${smallerDropped} earlier bytes …\n${smaller}`;
  }
  return `${marker}${body}`;
}

const ring: WebDiagEntry[] = [];
let ringBytes = 0;

let installed = false;
let origConsoleWarn: typeof console.warn | null = null;
let origConsoleError: typeof console.error | null = null;
let errorListener: ((event: ErrorEvent) => void) | null = null;
let rejectionListener: ((event: PromiseRejectionEvent) => void) | null = null;

/** Records a single redacted diagnostic breadcrumb into the in-memory ring buffer. */
export function recordWebDiag(tag: string, message: string, nowMs = Date.now()): void {
  const safeTag = sanitizeTag(tag);
  const redacted = redactWebLog(String(message ?? ''));
  const collapsed = redacted.replace(/\r\n|\r|\n/g, '\\n');
  const truncated = truncateSafeChars(collapsed, WEB_DIAG_MAX_MESSAGE_CHARS);
  const line = `${formatWebDiagTimestamp(nowMs)} [${safeTag}] ${truncated}`;
  const bytes = utf8ByteLength(line) + 1;

  ring.push({ epochMs: nowMs, line, bytes });
  ringBytes += bytes;

  while (ring.length > WEB_DIAG_MAX_ENTRIES || (ringBytes > WEB_DIAG_MAX_BYTES && ring.length > 1)) {
    const removed = ring.shift();
    if (removed) {
      ringBytes -= removed.bytes;
    }
  }
}

/** Exports recent redacted Web/JS log lines within `windowMs`, capped to `maxBytes` UTF-8. */
export function exportRecentWebLogs(
  windowMs = WEB_DIAG_DEFAULT_WINDOW_MS,
  maxBytes = WEB_DIAG_DEFAULT_EXPORT_BYTES,
  nowMs = Date.now(),
): string {
  const cutoff = nowMs - Math.max(0, windowMs);
  const lines: string[] = [];
  for (const entry of ring) {
    if (entry.epochMs >= cutoff) {
      lines.push(entry.line);
    }
  }
  if (lines.length === 0) return '';
  return truncateNewestLinesUtf8(lines.join('\n'), maxBytes);
}

/** Returns current buffered entry count and UTF-8 byte total (for tests & diagnostics). */
export function getWebDiagStats(): { readonly entries: number; readonly bytes: number } {
  return { entries: ring.length, bytes: ringBytes };
}

/** Idempotent bootstrap hook capturing console warnings/errors and uncaught window errors. */
export function installWebDiagLog(): void {
  if (installed) return;
  installed = true;

  if (typeof console !== 'undefined') {
    origConsoleWarn = console.warn;
    origConsoleError = console.error;

    console.warn = (...args: unknown[]): void => {
      try {
        recordWebDiag('JS_WARN', formatArgs(args));
      } catch {
        // never interfere with app logging
      }
      origConsoleWarn?.apply(console, args);
    };

    console.error = (...args: unknown[]): void => {
      try {
        recordWebDiag('JS_ERR', formatArgs(args));
      } catch {
        // never interfere with app logging
      }
      origConsoleError?.apply(console, args);
    };
  }

  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    errorListener = (event: ErrorEvent) => {
      try {
        const loc = event.filename ? ` (${event.filename}:${event.lineno}:${event.colno})` : '';
        const detail = event.error ? serializeArg(event.error) : event.message || 'Unknown error';
        recordWebDiag('JS_UNCAUGHT', `${detail}${loc}`);
      } catch {
        // ignore
      }
    };
    rejectionListener = (event: PromiseRejectionEvent) => {
      try {
        recordWebDiag('JS_REJECT', serializeArg(event.reason));
      } catch {
        // ignore
      }
    };
    window.addEventListener('error', errorListener);
    window.addEventListener('unhandledrejection', rejectionListener);
  }
}

/** Clears buffered entries (unit test helper). */
export function clearWebDiagLogForTests(): void {
  ring.length = 0;
  ringBytes = 0;
}

/** Restores wrapped console/window hooks (unit test helper). */
export function uninstallWebDiagLogForTests(): void {
  if (!installed) return;
  if (typeof console !== 'undefined') {
    if (origConsoleWarn) console.warn = origConsoleWarn;
    if (origConsoleError) console.error = origConsoleError;
  }
  if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
    if (errorListener) window.removeEventListener('error', errorListener);
    if (rejectionListener) window.removeEventListener('unhandledrejection', rejectionListener);
  }
  origConsoleWarn = null;
  origConsoleError = null;
  errorListener = null;
  rejectionListener = null;
  installed = false;
}
