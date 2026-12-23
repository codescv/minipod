import {
  DEFAULT_RSSHUB_INSTANCES,
  type HttpClient,
  type HttpResponse,
} from '@minipod/core';
import { describe, expect, it } from 'vitest';
import { createNodePlatformHost } from '../server/context';

function makeXmlResponse(
  status: number,
  body: string,
  opts?: {
    finalUrl?: string;
    contentType?: string;
    headers?: Record<string, string>;
  },
): HttpResponse {
  const bytes = new TextEncoder().encode(body);
  return {
    status,
    headers: {
      'content-type': opts?.contentType ?? 'application/rss+xml; charset=utf-8',
      ...opts?.headers,
    },
    finalUrl: opts?.finalUrl ?? 'https://rsshub.rssforever.com/xiaoyuzhou/podcast/64a01234567890abcdef1234',
    chain: [],
    bytes: async () => bytes,
    text: async () => body,
  };
}

function buildXyzRss(episodeCount: number): string {
  const items = Array.from({ length: episodeCount }, (_, i) => {
    const num = i + 1;
    return `<item>
      <guid>xyz-ep-${num}</guid>
      <title>Episode ${num}</title>
      <enclosure url="https://media.example.com/ep-${num}.mp3" type="audio/mpeg" length="1024" />
      <pubDate>Wed, ${String(10 + num).padStart(2, '0')} Dec 2026 10:00:00 GMT</pubDate>
    </item>`;
  }).join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0">
  <channel>
    <title>Synthetic Xiaoyuzhou Show</title>
    <link>https://www.xiaoyuzhoufm.com/podcast/64a01234567890abcdef1234</link>
    ${items}
  </channel>
</rss>`;
}

describe('FeedRefresher Xiaoyuzhou RSSHub failover & custom rsshubBaseUrl precedence', () => {
  it('fails over across mirrors on 503/HTML challenge, preserves feedKey & ETag isolation, and prioritizes newly saved custom rsshubBaseUrl', async () => {
    const pid = '64a01234567890abcdef1234';
    const primaryUrl = `${DEFAULT_RSSHUB_INSTANCES[0]}/xiaoyuzhou/podcast/${pid}`;
    const secondMirrorUrl = `${DEFAULT_RSSHUB_INSTANCES[1]}/xiaoyuzhou/podcast/${pid}`;
    const thirdMirrorUrl = `${DEFAULT_RSSHUB_INSTANCES[2]}/xiaoyuzhou/podcast/${pid}`;
    const customMirrorUrl = `https://custom.rsshub.example/xiaoyuzhou/podcast/${pid}`;

    let mode: 'initial' | 'failover' | 'custom-priority' = 'initial';
    const calls: Array<{ url: string; headers?: Readonly<Record<string, string>> }> = [];

    const http: HttpClient = async (req) => {
      calls.push({ url: req.url, ...(req.headers ? { headers: { ...req.headers } } : {}) });

      if (mode === 'initial') {
        if (req.url === primaryUrl) {
          return makeXmlResponse(200, buildXyzRss(1), {
            finalUrl: req.url,
            headers: {
              etag: '"primary-etag-1"',
              'last-modified': 'Mon, 21 Dec 2026 08:00:00 GMT',
            },
          });
        }
        return makeXmlResponse(503, 'Down', { finalUrl: req.url, contentType: 'text/plain' });
      }

      if (mode === 'failover') {
        if (req.url === primaryUrl) {
          return makeXmlResponse(503, 'Primary Down', {
            finalUrl: req.url,
            contentType: 'text/plain',
          });
        }
        if (req.url === secondMirrorUrl) {
          return makeXmlResponse(
            200,
            '<html><head><title>403 · 无法访问</title></head><body>Blocked</body></html>',
            { finalUrl: req.url, contentType: 'text/html' },
          );
        }
        if (req.url === thirdMirrorUrl) {
          return makeXmlResponse(200, buildXyzRss(2), {
            finalUrl: req.url,
            headers: {
              etag: '"mirror-3-etag-should-not-poison"',
              'last-modified': 'Tue, 22 Dec 2026 08:00:00 GMT',
            },
          });
        }
        return makeXmlResponse(404, 'Not found', { finalUrl: req.url });
      }

      // mode === 'custom-priority'
      if (req.url === customMirrorUrl) {
        return makeXmlResponse(200, buildXyzRss(3), {
          finalUrl: req.url,
          headers: { etag: '"custom-etag"' },
        });
      }
      return makeXmlResponse(503, 'Should not hit fallback when custom succeeds', {
        finalUrl: req.url,
        contentType: 'text/plain',
      });
    };

    const bundle = createNodePlatformHost({ dataDir: ':memory:', http });
    try {
      // 1. Subscribe via primary RSSHub URL
      const feed = await bundle.host.feeds.subscribe(primaryUrl);
      const originalFeedKey = feed.feedKey;
      expect(feed.url).toBe(primaryUrl);
      expect((await bundle.host.episodes.list(originalFeedKey, 'all')).items).toHaveLength(1);

      // Seed stored origin ETag/Last-Modified via a same-origin refresh
      await bundle.host.feeds.refresh(originalFeedKey);
      const storedBefore = bundle.db
        .prepare('SELECT url, moved_to, etag, last_modified FROM feeds WHERE feed_key = ?')
        .get(originalFeedKey) as {
        url: string;
        moved_to: string | null;
        etag: string | null;
        last_modified: string | null;
      };
      expect(storedBefore.etag).toBe('"primary-etag-1"');
      expect(storedBefore.last_modified).toBe('Mon, 21 Dec 2026 08:00:00 GMT');

      // 2. Primary returns 503 + second mirror returns soft-403 HTML -> third mirror succeeds
      mode = 'failover';
      calls.length = 0;
      await bundle.host.feeds.refresh(originalFeedKey);

      expect(calls.map((c) => c.url)).toEqual([primaryUrl, secondMirrorUrl, thirdMirrorUrl]);
      // Primary received conditional headers; fallback mirrors did NOT
      expect(calls[0]?.headers?.['If-None-Match']).toBe('"primary-etag-1"');
      expect(calls[1]?.headers?.['If-None-Match']).toBeUndefined();
      expect(calls[2]?.headers?.['If-None-Match']).toBeUndefined();

      // Episodes updated, while stored feedKey, url, moved_to, and primary ETag stayed intact
      expect((await bundle.host.episodes.list(originalFeedKey, 'all')).items).toHaveLength(2);
      const storedAfterFailover = bundle.db
        .prepare('SELECT feed_key, url, moved_to, etag, last_modified FROM feeds WHERE feed_key = ?')
        .get(originalFeedKey) as {
        feed_key: string;
        url: string;
        moved_to: string | null;
        etag: string | null;
        last_modified: string | null;
      };
      expect(storedAfterFailover).toEqual({
        feed_key: originalFeedKey,
        url: primaryUrl,
        moved_to: null,
        etag: '"primary-etag-1"',
        last_modified: 'Mon, 21 Dec 2026 08:00:00 GMT',
      });

      // 3. User saves custom rsshubBaseUrl -> next refresh hits custom instance FIRST without changing feedKey
      await bundle.host.settings.update({ rsshubBaseUrl: 'https://custom.rsshub.example/' });
      mode = 'custom-priority';
      calls.length = 0;
      await bundle.host.feeds.refresh(originalFeedKey);

      expect(calls.map((c) => c.url)).toEqual([customMirrorUrl]);
      expect(calls[0]?.headers?.['If-None-Match']).toBeUndefined();
      expect((await bundle.host.episodes.list(originalFeedKey, 'all')).items).toHaveLength(3);

      const subs = await bundle.host.feeds.list();
      expect(subs).toHaveLength(1);
      expect(subs[0]?.feedKey).toBe(originalFeedKey);
      expect(subs[0]?.url).toBe(primaryUrl);
    } finally {
      await bundle.host.dispose();
    }
  });
});
