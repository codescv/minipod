import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  clearWebDiagLogForTests,
  exportRecentWebLogs,
  formatWebDiagTimestamp,
  getWebDiagStats,
  installWebDiagLog,
  recordWebDiag,
  redactWebLog,
  truncateNewestLinesUtf8,
  uninstallWebDiagLogForTests,
  WEB_DIAG_MAX_BYTES,
  WEB_DIAG_MAX_ENTRIES,
} from '../features/settings/web-diag-log';

describe('Web Diagnostic Ring Buffer & Secret Redactor (web-diag-log)', () => {
  afterEach(() => {
    uninstallWebDiagLogForTests();
    clearWebDiagLogForTests();
    vi.restoreAllMocks();
  });

  it('redacts every secret pattern class and is strictly idempotent', () => {
    const samples = [
      // Wi-Fi QR credentials
      ['WIFI:T:WPA;S:StudioNet;P:Super\\;Secret99;;', 'WIFI:T:WPA;S:StudioNet;P:<redacted>;;'],
      ['WIFI:P:LeadSecret;T:WPA;S:Home;;', 'WIFI:P:<redacted>;T:WPA;S:Home;;'],
      // Authorization header & standalone Bearer / Basic
      ['Authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.abc', 'Authorization: Bearer <redacted>'],
      ['Authorization: Basic dXNlcjpwYXNzMTIz', 'Authorization: Basic <redacted>'],
      ['Token Bearer abcdef1234567890 sent', 'Token Bearer <redacted> sent'],
      ['Header Basic Zm9vOmJhcg== failed', 'Header Basic <redacted> failed'],
      // URL embedded credentials
      ['GET https://alice:hunter2@dav.example.org/sync.json', 'GET https://alice:<redacted>@dav.example.org/sync.json'],
      ['webdavs://bob:p@ss@cloud.example.com/a', 'webdavs://bob:<redacted>@cloud.example.com/a'],
      ['wss://u:sec99@relay.example.net/ws', 'wss://u:<redacted>@relay.example.net/ws'],
      // JSON secrets
      [
        '{"password":"p1","ftp_password":"p2","webdav_password":"p3","api_key":"k1","client_secret":"s1","access_token":"at1","refresh_token":"rt1","id_token":"it1","pin":"4321"}',
        '{"password":"<redacted>","ftp_password":"<redacted>","webdav_password":"<redacted>","api_key":"<redacted>","client_secret":"<redacted>","access_token":"<redacted>","refresh_token":"<redacted>","id_token":"<redacted>","pin":"<redacted>"}',
      ],
      // KV / Header / Query / Google API key
      [
        'x-goog-api-key: AIzaSyAbCdEfGhIjKlMnOpQrStUvWxYz1234 x-api-key=secret_key_99',
        'x-goog-api-key: <redacted> x-api-key=<redacted>',
      ],
      [
        'https://api.example.com/v1?key=mySecretKey&code=oauthCode123&refresh_token=rt999&safe=ok',
        'https://api.example.com/v1?key=<redacted>&code=<redacted>&refresh_token=<redacted>&safe=ok',
      ],
      ['leaked AIzaSyD0123456789abcdefghijklmno in body', 'leaked <redacted> in body'],
      // Session / announce tokens (4-char prefix + ellipsis; <=4 chars -> ellipsis)
      ['{"tok":"abcdef1234","token":"1234"}', '{"tok":"abcd…","token":"…"}'],
      ['join tok=xyzw9876 token=ab', 'join tok=xyzw… token=…'],
      // Dotted keys, single-quoted dicts, hyphenated keys, and already-escaped \\n boundaries (B1 defense in depth)
      ['user.password=dotPw', 'user.password=<redacted>'],
      ["{'password': 'singlePw'}", "{'password':'<redacted>'}"],
      ['access-token: hypToken99', 'access-token: <redacted>'],
      ['err\\npassword=nlPw\\nnext', 'err\\npassword=<redacted>\\nnext'],
      ['err\\napi_key=nlApiKey99', 'err\\napi_key=<redacted>'],
      ['err\\nBearer abcdefghijkl', 'err\\nBearer <redacted>'],
      ['err\\nBasic dXNlcjpwYXNzMTIz', 'err\\nBasic <redacted>'],
      ['err\\ntoken=nlTok12345\\nmore', 'err\\ntoken=nlTo…\\nmore'],
      ['err\\nhttps://u:pw@dav.example.org/p', 'err\\nhttps://u:<redacted>@dav.example.org/p'],
      ['err\\nAIzaSyAbCdEfGhIjKlMnOpQrStUvWxYz1234\\nend', 'err\\n<redacted>\\nend'],
    ] as const;

    for (const [input, expected] of samples) {
      const once = redactWebLog(input);
      expect(once).toBe(expected);
      expect(redactWebLog(once)).toBe(once);
    }
  });

  it('redacts secrets at the start of subsequent lines in multi-line messages (B1 regression)', () => {
    const now = 1_760_000_000_000;
    const multiline = [
      'err',
      'password=nlPw123',
      'api_key=nlApiKey99',
      'Bearer abcdefghijkl',
      'Basic dXNlcjpwYXNzMTIz',
      'token=nlTok12345',
      'https://u:pwSecret@dav.example.org/sync',
      'AIzaSyAbCdEfGhIjKlMnOpQrStUvWxYz1234',
    ].join('\n');
    recordWebDiag('MULTILINE', multiline, now);
    const exported = exportRecentWebLogs(600_000, 48 * 1024, now + 1000);
    expect(exported).toContain('password=<redacted>');
    expect(exported).toContain('api_key=<redacted>');
    expect(exported).toContain('Bearer <redacted>');
    expect(exported).toContain('Basic <redacted>');
    expect(exported).toContain('token=nlTo…');
    expect(exported).toContain('https://u:<redacted>@dav.example.org/sync');
    expect(exported).not.toContain('nlPw123');
    expect(exported).not.toContain('nlApiKey99');
    expect(exported).not.toContain('abcdefghijkl');
    expect(exported).not.toContain('dXNlcjpwYXNzMTIz');
    expect(exported).not.toContain('nlTok12345');
    expect(exported).not.toContain('pwSecret');
    expect(exported).not.toContain('AIzaSy');
  });

  it('formats timestamps with local numeric UTC offset (never Z), collapses newlines, and redacts before truncating', () => {
    const ts = formatWebDiagTimestamp(1_760_000_000_123);
    expect(ts).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}[+-]\d{2}:\d{2}$/);
    expect(ts.endsWith('Z')).toBe(false);

    const longPadding = 'x'.repeat(995);
    recordWebDiag('sync err!', `line1\nline2 ${longPadding} password=TopSecretValue999`, 1_760_000_000_000);
    const exported = exportRecentWebLogs(600_000, 48 * 1024, 1_760_000_001_000);
    expect(exported).toContain('[SYNCERR]');
    expect(exported).toContain('line1\\nline2');
    expect(exported).not.toContain('TopSecretValue999');
  });

  it('bounds memory to max 500 entries and max 64 KiB UTF-8 by evicting oldest entries', () => {
    const base = 1_760_000_000_000;
    for (let i = 0; i < 800; i++) {
      recordWebDiag('TEST', `entry-${i} ${'a'.repeat(180)}`, base + i);
    }
    const stats = getWebDiagStats();
    expect(stats.entries).toBeLessThanOrEqual(WEB_DIAG_MAX_ENTRIES);
    expect(stats.bytes).toBeLessThanOrEqual(WEB_DIAG_MAX_BYTES);

    const exported = exportRecentWebLogs(600_000, 64 * 1024, base + 1000);
    expect(exported).not.toContain('entry-0 ');
    expect(exported).toContain('entry-799 ');
  });

  it('filters to the last 10 minutes and performs newest-preserving UTF-8 truncation at newline boundaries', () => {
    const now = 1_760_000_700_000;
    recordWebDiag('OLD', 'too-old-event', now - 601_000);
    recordWebDiag('MID', 'within-window-1', now - 300_000);
    recordWebDiag('NEW', 'within-window-2', now - 5_000);

    const filtered = exportRecentWebLogs(600_000, 48 * 1024, now);
    expect(filtered).not.toContain('too-old-event');
    expect(filtered).toContain('within-window-1');
    expect(filtered).toContain('within-window-2');

    const bigLines = Array.from({ length: 40 }, (_, i) => `2026-01-01T00:00:00.000+00:00 [T] line-${i}-${'z'.repeat(80)}`).join('\n');
    const truncated = truncateNewestLinesUtf8(bigLines, 600);
    expect(new TextEncoder().encode(truncated).length).toBeLessThanOrEqual(600);
    expect(truncated.startsWith('# … truncated ')).toBe(true);
    expect(truncated).toContain('line-39-');
    expect(truncated).not.toContain('line-0-');
  });

  it('installWebDiagLog is idempotent and captures console.warn/error, circular objects, window error, and unhandledrejection', () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    installWebDiagLog();
    installWebDiagLog(); // idempotent

    const circular: Record<string, unknown> = { ok: true };
    circular.self = circular;

    console.warn('warn with Bearer secretToken12345', circular);
    console.error(new Error('boom password=hidden123'));

    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(errSpy).toHaveBeenCalledTimes(1);

    window.dispatchEvent(new ErrorEvent('error', { message: 'uncaught api_key=abc123', filename: 'app.js', lineno: 9, colno: 2 }));
    const rejectionEvent = new Event('unhandledrejection') as PromiseRejectionEvent;
    Object.defineProperty(rejectionEvent, 'reason', { value: new Error('reject token=abcd9999') });
    window.dispatchEvent(rejectionEvent);

    const exported = exportRecentWebLogs(600_000, 48 * 1024);
    expect(exported).toContain('[JS_WARN]');
    expect(exported).toContain('Bearer <redacted>');
    expect(exported).toContain('[Circular]');
    expect(exported).toContain('[JS_ERR]');
    expect(exported).toContain('password=<redacted>');
    expect(exported).toContain('[JS_UNCAUGHT]');
    expect(exported).toContain('api_key=<redacted>');
    expect(exported).toContain('[JS_REJECT]');
    expect(exported).toContain('token=abcd…');
    expect(exported).not.toContain('secretToken12345');
    expect(exported).not.toContain('hidden123');
    expect(exported).not.toContain('abcd9999');
  });
});
