import { describe, expect, it } from 'vitest';
import { FeedUrlNotFoundError, MiniPodError } from '../errors';
import { DEFAULT_PODCASTINDEX_KEYS, type HttpClient, type HttpRequest, type HttpResponse } from '../types';
import { sha1Hex } from '../util/sha1';
import {
  CombinedSearcher,
  DEFAULT_RSSHUB_INSTANCES,
  FeedUrlResolver,
  FyydSearcher,
  GpodderSearcher,
  ItunesSearcher,
  ItunesTopListLoader,
  PodcastIndexSearcher,
  UrlNormalizer,
  buildRsshubCandidates,
  createSearcherRegistry,
  feedKey,
  feedKeyAsync,
  fetchFeedForRefresh,
  filterAndHealRestrictedResults,
  filterOutSubscribed,
  findOpenMirrorMatch,
  isSameShowMirror,
  localFolderFeedKey,
  prepareUrl,
  schemeLessCanonical,
  urlEquals,
  weightSearchResults,
} from './index';

function jsonResp(status: number, body: unknown, opts?: { finalUrl?: string }): HttpResponse {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  const bytes = new TextEncoder().encode(text);
  return {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8' },
    finalUrl: opts?.finalUrl ?? 'https://example.com',
    chain: [],
    bytes: async () => bytes,
    text: async () => text,
  };
}

function xmlOrHtmlResp(
  status: number,
  body: string,
  opts?: {
    contentType?: string;
    finalUrl?: string;
    chain?: HttpResponse['chain'];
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
    finalUrl: opts?.finalUrl ?? 'https://example.com/feed.xml',
    chain: opts?.chain ?? [],
    bytes: async () => bytes,
    text: async () => body,
  };
}

describe('discovery/UrlNormalizer', () => {
  it('normalizes all AntennaPod custom schemes and deeplinks', () => {
    expect(prepareUrl('feed://example.com/rss.xml')).toBe('http://example.com/rss.xml');
    expect(prepareUrl('FEED://https://example.com/rss.xml')).toBe('https://example.com/rss.xml');
    expect(prepareUrl('pcast://feeds.example.com/show')).toBe('http://feeds.example.com/show');
    expect(prepareUrl('pcast:https://feeds.example.com/show')).toBe('https://feeds.example.com/show');
    expect(prepareUrl('itpc://feeds.example.com/show')).toBe('http://feeds.example.com/show');
    expect(prepareUrl('antennapod-subscribe://https://example.com/pod.xml')).toBe(
      'https://example.com/pod.xml',
    );
    expect(
      prepareUrl(
        'https://antennapod.org/deeplink/subscribe?url=https%3A%2F%2Ffeeds.example.com%2Fshow.xml&title=Demo',
      ),
    ).toBe('https://feeds.example.com/show.xml');
    expect(prepareUrl('https://subscribeonandroid.com/feeds.example.com/podcast.rss')).toBe(
      'https://feeds.example.com/podcast.rss',
    );
    expect(prepareUrl('subscribeonandroid.com/feeds.example.com/podcast.rss')).toBe(
      'http://feeds.example.com/podcast.rss',
    );
    expect(prepareUrl('https://www.subscribeonandroid.com/https://feeds.example.com/podcast.rss')).toBe(
      'https://feeds.example.com/podcast.rss',
    );
    expect(prepareUrl('example.com/feed.xml')).toBe('http://example.com/feed.xml');
    expect(prepareUrl('/rss/main.xml', 'https://blog.example.org/about')).toBe(
      'https://blog.example.org/rss/main.xml',
    );
    expect(UrlNormalizer.isDeeplinkWithoutUrl('https://antennapod.org/deeplink/subscribe')).toBe(
      true,
    );
    // Ximalaya album webpage URLs normalize to official XML RSS URLs
    expect(prepareUrl('https://www.ximalaya.com/album/46199233')).toBe(
      'https://www.ximalaya.com/album/46199233.xml',
    );
    expect(prepareUrl('https://m.ximalaya.com/album/46199233?share=1')).toBe(
      'https://www.ximalaya.com/album/46199233.xml',
    );
    expect(prepareUrl('http://www.ximalaya.com/album/46199233.xml')).toBe(
      'http://www.ximalaya.com/album/46199233.xml',
    );
  });

  it('computes scheme-less canonical feedKey matching AntennaPod urlEquals', async () => {
    const a = 'http://Feeds.Example.COM:80/podcast//feed/?token=AbC#frag';
    const b = 'https://feeds.example.com:443/podcast/feed?token=AbC';
    expect(schemeLessCanonical(a)).toBe('feeds.example.com/podcast/feed?token=AbC');
    expect(feedKey(a)).toBe(feedKey(b));
    expect(await feedKeyAsync(a)).toBe(feedKey(a));
    expect(urlEquals(a, b)).toBe(true);

    // Different query -> different feedKey
    expect(feedKey('https://example.com/feed?id=1')).not.toBe(feedKey('https://example.com/feed?id=2'));
    // Empty query === absent query
    expect(feedKey('https://example.com/feed?')).toBe(feedKey('https://example.com/feed'));

    // Local folder key uses `l_` prefix
    const lk = localFolderFeedKey('/home/user/Audiobooks');
    expect(lk).toMatch(/^l_[0-9a-f]{40}$/);
    expect(feedKey('local-folder:/home/user/Audiobooks')).toBe(lk);
  });
});

describe('discovery/searchers & CombinedSearcher', () => {
  it('ItunesSearcher searches, detects lookup URLs, and throws FeedUrlNotFoundError when feedUrl missing', async () => {
    const http: HttpClient = async (req) => {
      if (req.url.includes('/search?')) {
        return jsonResp(200, {
          results: [
            {
              collectionName: 'Syntax',
              artistName: 'Wes & Scott',
              artworkUrl100: 'https://img.example/100.jpg',
              feedUrl: 'https://feed.syntax.fm/rss',
            },
          ],
        });
      }
      if (req.url.includes('lookup?id=111')) {
        return jsonResp(200, {
          results: [{ feedUrl: 'https://feed.syntax.fm/rss' }],
        });
      }
      if (req.url.includes('lookup?id=222')) {
        return jsonResp(200, {
          results: [{ trackName: 'Exclusive Show', artistName: 'Studio X' }],
        });
      }
      return jsonResp(404, {});
    };

    const itunes = new ItunesSearcher({ http });
    expect(itunes.urlNeedsLookup('https://podcasts.apple.com/us/podcast/syntax/id111')).toBe(true);
    expect(itunes.urlNeedsLookup('https://itunes.apple.com/lookup?id=111')).toBe(true);
    expect(itunes.urlNeedsLookup('https://feeds.example.com/rss.xml')).toBe(false);

    const searchRes = await itunes.search('syntax');
    expect(searchRes).toEqual([
      {
        title: 'Syntax',
        author: 'Wes & Scott',
        imageUrl: 'https://img.example/100.jpg',
        feedUrl: 'https://feed.syntax.fm/rss',
        source: 'apple',
      },
    ]);

    expect(await itunes.lookupUrl('https://podcasts.apple.com/us/podcast/syntax/id111')).toBe(
      'https://feed.syntax.fm/rss',
    );
    await expect(
      itunes.lookupUrl('https://podcasts.apple.com/us/podcast/exclusive/id222'),
    ).rejects.toBeInstanceOf(FeedUrlNotFoundError);
  });

  it('ItunesTopListLoader falls back to US ONLY when country is unset ("99")', async () => {
    const requestedUrls: string[] = [];
    const http: HttpClient = async (req) => {
      requestedUrls.push(req.url);
      if (req.url.includes('/us/rss/toppodcasts/')) {
        return jsonResp(200, {
          feed: {
            entry: [
              {
                'im:name': { label: 'Show One' },
                'im:artist': { label: 'Host A' },
                'im:image': [
                  { label: 'https://img/55.jpg', attributes: { height: '55' } },
                  { label: 'https://img/170.jpg', attributes: { height: '170' } },
                ],
                id: { attributes: { 'im:id': '999888' } },
              },
            ],
          },
        });
      }
      return jsonResp(404, {});
    };

    // Unset ('99') with broken defaultCountry ('ZZ') -> falls back to 'US'
    const loader = new ItunesTopListLoader({ http, defaultCountry: 'ZZ' });
    const unsetResults = await loader.topPodcasts('99', 25);
    expect(unsetResults).toEqual([
      {
        title: 'Show One',
        author: 'Host A',
        imageUrl: 'https://img/170.jpg',
        feedUrl: 'https://itunes.apple.com/lookup?id=999888',
        source: 'apple',
      },
    ]);

    // Explicit country ('AQ') returning 404 -> throws feed-not-found (MUST NOT silently fall back to US)
    await expect(loader.topPodcasts('AQ', 25)).rejects.toMatchObject({
      code: 'feed-not-found',
    });

    expect(filterOutSubscribed(unsetResults, ['Show One'])).toEqual([]);
  });

  it('PodcastIndexSearcher signs SHA-1 auth headers using default AntennaPod keys', async () => {
    let captured: HttpRequest | undefined;
    const fixedNow = 1_730_000_000_123;
    const http: HttpClient = async (req) => {
      captured = req;
      return jsonResp(200, {
        feeds: [
          {
            title: 'Linux Unplugged',
            author: 'Jupiter Broadcasting',
            artwork: 'https://jb.example/art.png',
            url: 'https://feeds.jupiterbroadcasting.com/lup',
          },
        ],
      });
    };

    const pi = new PodcastIndexSearcher({ http, now: () => fixedNow });
    const res = await pi.search('linux');
    expect(res).toHaveLength(1);
    expect(captured?.headers?.['X-Auth-Key']).toBe(DEFAULT_PODCASTINDEX_KEYS.key);
    expect(captured?.headers?.['X-Auth-Date']).toBe('1730000000');
    const expectedAuth = await sha1Hex(
      `${DEFAULT_PODCASTINDEX_KEYS.key}${DEFAULT_PODCASTINDEX_KEYS.secret}1730000000`,
    );
    expect(captured?.headers?.['Authorization']).toBe(expectedAuth);
  });

  it('FyydSearcher and GpodderSearcher have combinedWeight=0 and parse results', async () => {
    const http: HttpClient = async (req) => {
      if (req.url.includes('api.fyyd.de')) {
        return jsonResp(200, {
          data: [{ title: 'Fyyd Cast', author: 'Alice', xmlURL: 'https://fyyd.example/rss.xml' }],
        });
      }
      return jsonResp(200, [
        { title: 'Gpod Cast', author: 'Bob', url: 'https://gpod.example/rss.xml', scaled_logo_url: 'https://gpod.example/logo.png' },
      ]);
    };

    const fyyd = new FyydSearcher({ http });
    const gpod = new GpodderSearcher({ http });
    expect(fyyd.combinedWeight).toBe(0);
    expect(gpod.combinedWeight).toBe(0);
    expect((await fyyd.search('cast'))[0]?.feedUrl).toBe('https://fyyd.example/rss.xml');
    expect((await gpod.search('cast'))[0]?.feedUrl).toBe('https://gpod.example/rss.xml');
  });

  it('CombinedSearcher deduplicates by scheme-less feedKey and applies AntennaPod harmonic ranking', async () => {
    const ranked = weightSearchResults([
      {
        weight: 1.0,
        results: [
          { title: 'AlphaOnlyApple', feedUrl: 'https://alpha.example.com/rss', source: 'apple' },
          { title: 'SharedPodcast', feedUrl: 'http://shared.example.com/feed/', source: 'apple' },
        ],
      },
      {
        weight: 1.0,
        results: [
          {
            title: 'SharedPodcast',
            author: 'Enriched Author',
            imageUrl: 'https://shared.example.com/art.jpg',
            feedUrl: 'https://SHARED.example.com/feed',
            source: 'podcastindex',
          },
          { title: 'BetaOnlyPI', feedUrl: 'https://beta.example.com/rss', source: 'podcastindex' },
        ],
      },
    ]);

    // SharedPodcast score = ((0 + 1/2) * 1.0 + 1/1) * 1.0 = 1.5 > AlphaOnlyApple (1.0) > BetaOnlyPI (0.5)
    expect(ranked.map((r) => r.title)).toEqual(['SharedPodcast', 'AlphaOnlyApple', 'BetaOnlyPI']);
    expect(ranked[0]?.author).toBe('Enriched Author');
    expect(ranked[0]?.imageUrl).toBe('https://shared.example.com/art.jpg');

    // CombinedSearcher skips weight=0 providers and survives partial provider failure
    const failingApple = {
      id: 'apple' as const,
      displayName: 'Apple',
      combinedWeight: 1.0,
      search: async () => {
        throw new MiniPodError('network', 'Apple down');
      },
    };
    const okPi = {
      id: 'podcastindex' as const,
      displayName: 'PI',
      combinedWeight: 1.0,
      search: async () => [{ title: 'Survivor', feedUrl: 'https://ok.example/rss', source: 'podcastindex' as const }],
    };
    const skippedGpod = {
      id: 'gpodder' as const,
      displayName: 'gpodder',
      combinedWeight: 0.0,
      search: async () => {
        throw new Error('Should never be called');
      },
    };
    const combined = new CombinedSearcher({ searchers: [failingApple, okPi, skippedGpod] });
    const out = await combined.search('test');
    expect(out.map((r) => r.title)).toEqual(['Survivor']);
  });
});

describe('discovery/FeedUrlResolver', () => {
  const sampleRss = `<?xml version="1.0" encoding="UTF-8"?>
    <rss version="2.0" xmlns:itunes="http://www.itunes.com/dtds/podcast-1.0.dtd">
      <channel>
        <title>Resolved Show</title>
        <itunes:new-feed-url>https://migrated.example.com/rss.xml</itunes:new-feed-url>
        <item>
          <guid>ep-1</guid>
          <title>Episode 1</title>
          <enclosure url="https://cdn.example.com/ep1.mp3" type="audio/mpeg" length="32000" />
        </item>
      </channel>
    </rss>`;

  it('resolves Apple lookup missing feedUrl via CombinedSearcher exact title+author fallback', async () => {
    const http: HttpClient = async (req) => {
      if (req.url.includes('itunes.apple.com/lookup?id=777')) {
        return jsonResp(200, {
          results: [{ trackName: 'Resolved Show', artistName: 'Jane Doe' }],
        });
      }
      if (req.url.includes('itunes.apple.com/search')) {
        return jsonResp(200, { results: [] });
      }
      if (req.url.includes('api.podcastindex.org')) {
        return jsonResp(200, {
          feeds: [
            {
              title: 'Resolved Show',
              author: 'Jane Doe',
              url: 'https://orig.example.com/rss.xml',
            },
          ],
        });
      }
      if (req.url === 'https://orig.example.com/rss.xml') {
        return xmlOrHtmlResp(200, sampleRss, { finalUrl: req.url });
      }
      return jsonResp(404, {});
    };

    const registry = createSearcherRegistry({ http });
    const resolver = new FeedUrlResolver({ http, registry, createPreviewId: () => 'p_fixed' });
    const res = await resolver.resolve('Check out https://podcasts.apple.com/us/podcast/resolved/id777!');

    expect(res.kind).toBe('feed');
    if (res.kind === 'feed') {
      expect(res.preview.previewId).toBe('p_fixed');
      expect(res.preview.parsed.title).toBe('Resolved Show');
      expect(res.preview.episodeCount).toBe(1);
      // `<itunes:new-feed-url>` recorded as permanentRedirect
      expect(res.preview.url).toBe('https://migrated.example.com/rss.xml');
      expect(res.preview.permanentRedirect).toEqual({
        from: 'https://orig.example.com/rss.xml',
        to: 'https://migrated.example.com/rss.xml',
        reason: '301',
      });
    }
  });

  it('handles 401 auth-required, HTML 1-feed auto-follow, N-feed choices, and 0-feed error', async () => {
    const http: HttpClient = async (req) => {
      if (req.url === 'https://private.example.com/feed.xml') {
        return xmlOrHtmlResp(401, 'Unauthorized', {
          finalUrl: req.url,
          headers: { 'www-authenticate': 'Basic realm="VIP"' },
        });
      }
      if (req.url === 'https://single.example.com/') {
        return xmlOrHtmlResp(
          200,
          `<html><head><link rel="alternate" type="application/rss+xml" title="Main" href="/podcast.xml"></head><body>Hi</body></html>`,
          { contentType: 'text/html', finalUrl: req.url },
        );
      }
      if (req.url === 'https://single.example.com/podcast.xml') {
        return xmlOrHtmlResp(200, sampleRss, { finalUrl: req.url });
      }
      if (req.url === 'https://multi.example.com/') {
        return xmlOrHtmlResp(
          200,
          `<html><head>
            <link rel="alternate" type="application/rss+xml" title="Audio MP3" href="/mp3.xml">
            <link rel="alternate" type="application/atom+xml" title="Audio Opus" href="https://cdn.example.com/opus.atom">
          </head></html>`,
          { contentType: 'text/html', finalUrl: req.url },
        );
      }
      if (req.url === 'https://nofeed.example.com/') {
        return xmlOrHtmlResp(200, `<html><head><title>Plain Blog</title></head><body>No RSS</body></html>`, {
          contentType: 'text/html',
          finalUrl: req.url,
        });
      }
      return xmlOrHtmlResp(404, 'Not found', { finalUrl: req.url });
    };

    const registry = createSearcherRegistry({ http });
    const resolver = new FeedUrlResolver({ http, registry });

    const authRes = await resolver.resolve('https://private.example.com/feed.xml');
    expect(authRes).toEqual({
      kind: 'auth-required',
      url: 'https://private.example.com/feed.xml',
      realm: 'VIP',
    });

    const singleHtmlRes = await resolver.resolve('https://single.example.com/');
    expect(singleHtmlRes.kind).toBe('feed');

    const multiHtmlRes = await resolver.resolve('https://multi.example.com/');
    expect(multiHtmlRes).toEqual({
      kind: 'choices',
      pageUrl: 'https://multi.example.com/',
      choices: [
        { url: 'https://multi.example.com/mp3.xml', title: 'Audio MP3', type: 'application/rss+xml' },
        { url: 'https://cdn.example.com/opus.atom', title: 'Audio Opus', type: 'application/atom+xml' },
      ],
    });

    await expect(resolver.resolve('https://nofeed.example.com/')).rejects.toMatchObject({
      code: 'unsupported-feed',
    });
  });

  it('classifies direct HTTP 403 and soft-403 redirect HTML pages as access-denied without false-positiving on normal blogs', async () => {
    const http: HttpClient = async (req) => {
      if (req.url === 'https://feed.xyzfm.space/j8yp8gxkmgqr') {
        return xmlOrHtmlResp(
          200,
          '<!doctype html><html lang="zh-CN"><head><title>403 · 无法访问</title></head><body><h1>暂时无法访问此页面</h1><footer>403 FORBIDDEN · 访问受限</footer></body></html>',
          {
            contentType: 'text/html',
            finalUrl: 'https://other-qiniu.jellow.site/FhEi1bTQcmeuFbRVwNPGOt1IxLoD.html',
            chain: [
              {
                status: 302,
                url: 'https://feed.xyzfm.space/j8yp8gxkmgqr',
                location: 'https://other-qiniu.jellow.site/FhEi1bTQcmeuFbRVwNPGOt1IxLoD.html',
              },
            ],
          },
        );
      }
      if (req.url === 'https://blocked.example.com/rss.xml') {
        return xmlOrHtmlResp(403, 'Forbidden', { finalUrl: req.url, contentType: 'text/plain' });
      }
      if (req.url === 'https://cf.example.com/feed.xml') {
        return xmlOrHtmlResp(
          200,
          '<html><head><title>Just a moment...</title></head><body><script src="/cdn-cgi/challenge-platform/h/b"></script></body></html>',
          { contentType: 'text/html', finalUrl: req.url },
        );
      }
      if (req.url === 'https://blog.example.com/post-about-403') {
        return xmlOrHtmlResp(
          200,
          '<html><head><title>Debugging HTTP 403 Errors in Production</title></head><body>An article about status codes.</body></html>',
          { contentType: 'text/html', finalUrl: req.url },
        );
      }
      return xmlOrHtmlResp(404, 'Not found', { finalUrl: req.url });
    };

    const registry = createSearcherRegistry({ http });
    const resolver = new FeedUrlResolver({ http, registry });

    await expect(resolver.resolve('https://feed.xyzfm.space/j8yp8gxkmgqr')).rejects.toMatchObject({
      code: 'network',
      details: {
        status: 403,
        reason: 'access-denied',
        host: 'feed.xyzfm.space',
        sourceUrl: 'https://feed.xyzfm.space/j8yp8gxkmgqr',
      },
    });

    await expect(resolver.resolve('https://blocked.example.com/rss.xml')).rejects.toMatchObject({
      code: 'network',
      details: {
        status: 403,
        reason: 'access-denied',
        host: 'blocked.example.com',
      },
    });

    await expect(resolver.resolve('https://cf.example.com/feed.xml')).rejects.toMatchObject({
      code: 'network',
      details: {
        status: 403,
        reason: 'access-denied',
        host: 'cf.example.com',
      },
    });

    // Normal blog mentioning "403" mid-title must NOT be misclassified as access-denied
    await expect(resolver.resolve('https://blog.example.com/post-about-403')).rejects.toMatchObject({
      code: 'unsupported-feed',
    });
  });

  it('retries plain http:// feeds over https:// when blocked by ATS or cleartext transport policy', async () => {
    const requestedUrls: string[] = [];
    const http: HttpClient = async (req) => {
      requestedUrls.push(req.url);
      if (req.url === 'http://www.ximalaya.com/album/46199233.xml') {
        throw new MiniPodError(
          'network',
          'The resource could not be loaded because the App Transport Security policy requires the use of a secure connection.',
        );
      }
      if (req.url === 'https://www.ximalaya.com/album/46199233.xml') {
        return xmlOrHtmlResp(200, sampleRss, { finalUrl: req.url });
      }
      return xmlOrHtmlResp(404, 'Not found', { finalUrl: req.url });
    };

    const registry = createSearcherRegistry({ http });
    const resolver = new FeedUrlResolver({ http, registry });
    const res = await resolver.resolve('http://www.ximalaya.com/album/46199233.xml');

    expect(res.kind).toBe('feed');
    expect(requestedUrls).toEqual([
      'http://www.ximalaya.com/album/46199233.xml',
      'https://www.ximalaya.com/album/46199233.xml',
    ]);
  });

  it('auto-filters restricted feed.xyzfm.space duplicates when an open mirror exists and heals pure-Xiaoyuzhou shows to RSSHub in CombinedSearcher', async () => {
    const apple = {
      id: 'apple' as const,
      displayName: 'Apple',
      combinedWeight: 1.0,
      search: async () => [
        {
          title: '知行小酒馆',
          author: '有知有行',
          feedUrl: 'https://feed.xyzfm.space/j8yp8gxkmgqr',
          source: 'apple' as const,
        },
        {
          title: '面基',
          author: '面基',
          feedUrl: 'https://feed.xyzfm.space/6hpdgggtxpxb',
          source: 'apple' as const,
        },
        {
          title: '无ID受限播客',
          feedUrl: 'https://feed.xyzfm.space/unknownslug',
          source: 'apple' as const,
        },
      ],
    };
    const pi = {
      id: 'podcastindex' as const,
      displayName: 'PodcastIndex',
      combinedWeight: 1.0,
      search: async () => [
        {
          title: '知行小酒馆｜关注投资理财',
          author: '有知有行',
          feedUrl: 'http://www.ximalaya.com/album/46199233.xml',
          source: 'podcastindex' as const,
        },
        {
          title: '面基',
          author: '面基',
          feedUrl: 'https://feed.xyzfm.space/6hpdgggtxpxb',
          websiteUrl: 'https://www.xiaoyuzhoufm.com/podcast/6388760f22567e8ea6ad070f?utm_source=rss',
          source: 'podcastindex' as const,
        },
      ],
    };

    const combined = new CombinedSearcher({
      searchers: [apple, pi],
      getRsshubBaseUrl: () => 'https://my.rsshub.example/',
    });
    const out = await combined.search('test');

    // `知行小酒馆` xyzfm.space duplicate is auto-filtered because ximalaya mirror exists;
    // `面基` has no open mirror so it is healed to the custom RSSHub instance;
    // `无ID受限播客` has neither and is demoted to the end.
    expect(out.map((r) => [r.title, r.feedUrl])).toEqual([
      ['面基', 'https://my.rsshub.example/xiaoyuzhou/podcast/6388760f22567e8ea6ad070f'],
      ['知行小酒馆｜关注投资理财', 'http://www.ximalaya.com/album/46199233.xml'],
      ['无ID受限播客', 'https://feed.xyzfm.space/unknownslug'],
    ]);
  });

  it('resolves Xiaoyuzhou podcast & episode URLs via RSSHub with automatic multi-instance failover', async () => {
    const requested: string[] = [];
    const http: HttpClient = async (req) => {
      requested.push(req.url);
      if (req.url === 'https://custom.rsshub.example/xiaoyuzhou/podcast/6388760f22567e8ea6ad070f') {
        return xmlOrHtmlResp(503, 'Down', { finalUrl: req.url, contentType: 'text/plain' });
      }
      if (req.url === 'https://rsshub.rssforever.com/xiaoyuzhou/podcast/6388760f22567e8ea6ad070f') {
        return xmlOrHtmlResp(200, sampleRss, { finalUrl: req.url });
      }
      if (req.url === 'https://www.xiaoyuzhoufm.com/episode/67580123456789abcdef0123') {
        return xmlOrHtmlResp(
          200,
          '<html><head><title>Episode</title></head><body><a href="/podcast/6388760f22567e8ea6ad070f">Show</a></body></html>',
          { finalUrl: req.url, contentType: 'text/html' },
        );
      }
      return xmlOrHtmlResp(404, 'Not found', { finalUrl: req.url });
    };

    const registry = createSearcherRegistry({ http });
    const resolver = new FeedUrlResolver({
      http,
      registry,
      getRsshubBaseUrl: () => 'https://custom.rsshub.example',
    });

    const directRes = await resolver.resolve(
      '分享给你《面基》 https://www.xiaoyuzhoufm.com/podcast/6388760f22567e8ea6ad070f?s=abc',
    );
    expect(directRes.kind).toBe('feed');
    expect(requested).toEqual([
      'https://custom.rsshub.example/xiaoyuzhou/podcast/6388760f22567e8ea6ad070f',
      'https://rsshub.rssforever.com/xiaoyuzhou/podcast/6388760f22567e8ea6ad070f',
    ]);

    requested.length = 0;
    const epRes = await resolver.resolve('https://www.xiaoyuzhoufm.com/episode/67580123456789abcdef0123');
    expect(epRes.kind).toBe('feed');
    expect(requested[0]).toBe('https://www.xiaoyuzhoufm.com/episode/67580123456789abcdef0123');
    expect(requested).toContain('https://rsshub.rssforever.com/xiaoyuzhou/podcast/6388760f22567e8ea6ad070f');
  });

  it('auto-recovers blocked feed.xyzfm.space URLs via PodcastIndex byfeedurl -> RSSHub failover', async () => {
    const http: HttpClient = async (req) => {
      if (req.url === 'https://feed.xyzfm.space/ahng8d9qlywl') {
        return xmlOrHtmlResp(
          200,
          '<!doctype html><html><head><title>403 · 无法访问</title></head><body>403 FORBIDDEN</body></html>',
          { contentType: 'text/html', finalUrl: 'https://other-qiniu.jellow.site/block.html' },
        );
      }
      if (req.url.includes('api.podcastindex.org/api/1.0/podcasts/byfeedurl')) {
        return jsonResp(200, {
          feed: {
            title: '起朱楼宴宾客',
            link: 'https://www.xiaoyuzhoufm.com/podcast/61dd99a47b29652ff572257b?utm_source=rss',
          },
        });
      }
      if (req.url === 'https://rsshub.rssforever.com/xiaoyuzhou/podcast/61dd99a47b29652ff572257b') {
        return xmlOrHtmlResp(200, sampleRss, { finalUrl: req.url });
      }
      return xmlOrHtmlResp(404, 'Not found', { finalUrl: req.url });
    };

    const registry = createSearcherRegistry({ http });
    const resolver = new FeedUrlResolver({ http, registry });
    const res = await resolver.resolve('https://feed.xyzfm.space/ahng8d9qlywl');

    expect(res.kind).toBe('feed');
    if (res.kind === 'feed') {
      expect(res.preview.parsed.title).toBe('Resolved Show');
    }
  });

  it('strict open-mirror matcher preserves legitimate mirrors and prevents false-positive dedup on short/generic substrings', () => {
    // 1. Open "科技｜每日新闻速递" MUST NOT drop "科技早知道" or "硬核科技评论" — both heal to RSSHub!
    const techResults = filterAndHealRestrictedResults(
      [
        {
          title: '科技｜每日新闻速递',
          author: '新闻电台',
          feedUrl: 'https://feeds.example.com/tech-daily.xml',
          source: 'apple',
        },
        {
          title: '科技早知道',
          author: '声动活泼',
          feedUrl: 'https://feed.xyzfm.space/techmorning01',
          websiteUrl: 'https://www.xiaoyuzhoufm.com/podcast/64a01234567890abcdef0001',
          source: 'podcastindex',
        },
        {
          title: '硬核科技评论',
          author: '极客观察',
          feedUrl: 'https://feed.xyzfm.space/hardcoretech02',
          websiteUrl: 'https://www.xiaoyuzhoufm.com/podcast/64a01234567890abcdef0002',
          source: 'podcastindex',
        },
      ],
      'https://custom.rsshub.example',
    );
    expect(techResults.map((r) => [r.title, r.feedUrl])).toEqual([
      ['科技｜每日新闻速递', 'https://feeds.example.com/tech-daily.xml'],
      ['科技早知道', 'https://custom.rsshub.example/xiaoyuzhou/podcast/64a01234567890abcdef0001'],
      ['硬核科技评论', 'https://custom.rsshub.example/xiaoyuzhou/podcast/64a01234567890abcdef0002'],
    ]);

    // 2. Open "AI: Daily Brief" MUST NOT drop "Brain & Philosophy Podcast" or "Daily Chinese Stories"
    const aiResults = filterAndHealRestrictedResults(
      [
        {
          title: 'AI: Daily Brief',
          author: 'Tech News',
          feedUrl: 'https://feeds.example.com/ai-brief.xml',
          source: 'apple',
        },
        {
          title: 'Brain & Philosophy Podcast',
          author: 'Mind Lab',
          feedUrl: 'https://feed.xyzfm.space/brainphil03',
          websiteUrl: 'https://www.xiaoyuzhoufm.com/podcast/64a01234567890abcdef0003',
          source: 'podcastindex',
        },
        {
          title: 'Daily Chinese Stories',
          author: 'Mandarin Hub',
          feedUrl: 'https://feed.xyzfm.space/dailychinese04',
          websiteUrl: 'https://www.xiaoyuzhoufm.com/podcast/64a01234567890abcdef0004',
          source: 'podcastindex',
        },
      ],
      'https://custom.rsshub.example',
    );
    expect(aiResults.map((r) => [r.title, r.feedUrl])).toEqual([
      ['AI: Daily Brief', 'https://feeds.example.com/ai-brief.xml'],
      [
        'Brain & Philosophy Podcast',
        'https://custom.rsshub.example/xiaoyuzhou/podcast/64a01234567890abcdef0003',
      ],
      [
        'Daily Chinese Stories',
        'https://custom.rsshub.example/xiaoyuzhou/podcast/64a01234567890abcdef0004',
      ],
    ]);

    // 3. Open "周末和网友面基翻车实录合集" MUST NOT drop "面基"
    const mianjiResults = filterAndHealRestrictedResults(
      [
        {
          title: '周末和网友面基翻车实录合集',
          author: '闲聊频道',
          feedUrl: 'https://feeds.example.com/meetup-stories.xml',
          source: 'apple',
        },
        {
          title: '面基',
          author: '面基',
          feedUrl: 'https://feed.xyzfm.space/mianji05',
          websiteUrl: 'https://www.xiaoyuzhoufm.com/podcast/64a01234567890abcdef0005',
          source: 'podcastindex',
        },
      ],
      'https://custom.rsshub.example',
    );
    expect(mianjiResults.map((r) => [r.title, r.feedUrl])).toEqual([
      ['周末和网友面基翻车实录合集', 'https://feeds.example.com/meetup-stories.xml'],
      ['面基', 'https://custom.rsshub.example/xiaoyuzhou/podcast/64a01234567890abcdef0005'],
    ]);

    // 4. Legitimate mirrors STILL match & dedup cleanly:
    //    - subtitle suffix mirror ("知行小酒馆" <-> "知行小酒馆｜关注投资理财")
    //    - author-corroborated branded prefix ("有知有行·知行小酒馆" <-> "知行小酒馆")
    //    - delimiter-bounded branded prefix even without author when show name is specific (>= 4 chars)
    const legitOpen = {
      title: '有知有行·知行小酒馆｜关注投资理财',
      author: '有知有行',
      feedUrl: 'https://www.ximalaya.com/album/46199233.xml',
      source: 'podcastindex' as const,
    };
    const legitRestricted = {
      title: '知行小酒馆',
      author: '有知有行',
      feedUrl: 'https://feed.xyzfm.space/j8yp8gxkmgqr',
      websiteUrl: 'https://www.xiaoyuzhoufm.com/podcast/64a01234567890abcdef0006',
      source: 'apple' as const,
    };
    const { author: _a1, ...legitRestrictedNoAuthor } = legitRestricted;
    const { author: _a2, ...legitOpenNoAuthor } = legitOpen;
    void _a1;
    void _a2;
    expect(isSameShowMirror(legitRestricted, legitOpen)).toBe(true);
    expect(isSameShowMirror(legitRestrictedNoAuthor, legitOpenNoAuthor)).toBe(true);
    expect(findOpenMirrorMatch(legitRestricted, [legitOpen])).toEqual(legitOpen);
    const deduped = filterAndHealRestrictedResults([legitRestricted, legitOpen]);
    expect(deduped).toEqual([legitOpen]);
  });

  it('buildRsshubCandidates prioritizes explicit customBaseUrl ahead of preferOrigin and defaults', () => {
    expect(
      buildRsshubCandidates('https://custom.rsshub.example/', 'https://stored.rsshub.example'),
    ).toEqual([
      'https://custom.rsshub.example',
      'https://stored.rsshub.example',
      ...DEFAULT_RSSHUB_INSTANCES,
    ]);

    // Deduplicates when customBaseUrl equals preferOrigin or a default instance
    expect(
      buildRsshubCandidates('https://rsshub.ktachibana.party/', 'https://rsshub.ktachibana.party'),
    ).toEqual([
      'https://rsshub.ktachibana.party',
      ...DEFAULT_RSSHUB_INSTANCES.filter((u) => u !== 'https://rsshub.ktachibana.party'),
    ]);

    // Falls back to preferOrigin first when customBaseUrl is unset
    expect(buildRsshubCandidates(undefined, 'https://stored.rsshub.example/')).toEqual([
      'https://stored.rsshub.example',
      ...DEFAULT_RSSHUB_INSTANCES,
    ]);
  });

  it('FeedUrlResolver prioritizes custom rsshubBaseUrl over stored origin when re-resolving an RSSHub URL', async () => {
    const requested: string[] = [];
    const http: HttpClient = async (req) => {
      requested.push(req.url);
      if (req.url === 'https://custom.rsshub.example/xiaoyuzhou/podcast/64a01234567890abcdef1234') {
        return xmlOrHtmlResp(200, sampleRss, { finalUrl: req.url });
      }
      return xmlOrHtmlResp(503, 'Down', { finalUrl: req.url });
    };

    const registry = createSearcherRegistry({ http });
    const resolver = new FeedUrlResolver({
      http,
      registry,
      getRsshubBaseUrl: () => 'https://custom.rsshub.example',
    });

    const res = await resolver.resolve(
      'https://rsshub.rssforever.com/xiaoyuzhou/podcast/64a01234567890abcdef1234',
    );
    expect(res.kind).toBe('feed');
    expect(requested).toEqual([
      'https://custom.rsshub.example/xiaoyuzhou/podcast/64a01234567890abcdef1234',
    ]);
  });

  it('fetchFeedForRefresh fails over across RSSHub mirrors on 503/403/timeout/HTML-challenge while protecting ETags and feedKey invariants', async () => {
    const pid = '64a01234567890abcdef1234';
    const storedUrl = `${DEFAULT_RSSHUB_INSTANCES[0]}/xiaoyuzhou/podcast/${pid}`;
    const calls: Array<{ url: string; headers?: Readonly<Record<string, string>> }> = [];

    const rssWithRedirect = `<?xml version="1.0" encoding="UTF-8"?>
      <rss version="2.0" xmlns:itunes="http://www.itunes.com/dtds/podcast-1.0.dtd">
        <channel>
          <title>Xiaoyuzhou Mirror Show</title>
          <itunes:new-feed-url>https://other-mirror.example/xiaoyuzhou/podcast/${pid}</itunes:new-feed-url>
          <item>
            <guid>xyz-ep-1</guid>
            <title>Episode 1</title>
            <enclosure url="https://media.example.com/ep1.mp3" type="audio/mpeg" length="1234" />
          </item>
        </channel>
      </rss>`;

    const http: HttpClient = async (req) => {
      calls.push({ url: req.url, ...(req.headers ? { headers: { ...req.headers } } : {}) });
      if (req.url === `https://custom.rsshub.example/xiaoyuzhou/podcast/${pid}`) {
        // Simulate hanging custom instance -> per-attempt timeout triggers failover
        return new Promise<HttpResponse>((_resolve, reject) => {
          req.signal?.addEventListener('abort', () => {
            reject(new MiniPodError('cancelled', 'aborted'));
          });
        });
      }
      if (req.url === `${DEFAULT_RSSHUB_INSTANCES[0]}/xiaoyuzhou/podcast/${pid}`) {
        return xmlOrHtmlResp(503, 'Service Unavailable', {
          finalUrl: req.url,
          contentType: 'text/plain',
        });
      }
      if (req.url === `${DEFAULT_RSSHUB_INSTANCES[1]}/xiaoyuzhou/podcast/${pid}`) {
        return xmlOrHtmlResp(
          200,
          '<html><head><title>Just a moment...</title></head><body><script src="/cdn-cgi/challenge-platform/h/b"></script></body></html>',
          { finalUrl: req.url, contentType: 'text/html' },
        );
      }
      if (req.url === `${DEFAULT_RSSHUB_INSTANCES[2]}/xiaoyuzhou/podcast/${pid}`) {
        return xmlOrHtmlResp(403, 'Forbidden', { finalUrl: req.url, contentType: 'text/plain' });
      }
      if (req.url === `${DEFAULT_RSSHUB_INSTANCES[3]}/xiaoyuzhou/podcast/${pid}`) {
        return xmlOrHtmlResp(200, rssWithRedirect, {
          finalUrl: req.url,
          headers: {
            etag: '"mirror-3-etag"',
            'last-modified': 'Wed, 23 Dec 2026 09:00:00 GMT',
          },
          chain: [
            {
              status: 301,
              url: req.url,
              location: `https://redirected.example/xiaoyuzhou/podcast/${pid}`,
            },
          ],
        });
      }
      return xmlOrHtmlResp(404, 'Not found', { finalUrl: req.url });
    };

    const res = await fetchFeedForRefresh({
      http,
      fetchUrl: storedUrl,
      etag: '"stored-origin-etag"',
      lastModified: 'Tue, 22 Dec 2026 09:00:00 GMT',
      getRsshubBaseUrl: () => 'https://custom.rsshub.example',
      rsshubTimeoutMs: 40,
    });

    expect(calls.map((c) => c.url)).toEqual([
      `https://custom.rsshub.example/xiaoyuzhou/podcast/${pid}`,
      `${DEFAULT_RSSHUB_INSTANCES[0]}/xiaoyuzhou/podcast/${pid}`,
      `${DEFAULT_RSSHUB_INSTANCES[1]}/xiaoyuzhou/podcast/${pid}`,
      `${DEFAULT_RSSHUB_INSTANCES[2]}/xiaoyuzhou/podcast/${pid}`,
      `${DEFAULT_RSSHUB_INSTANCES[3]}/xiaoyuzhou/podcast/${pid}`,
    ]);

    // Conditional headers MUST ONLY be sent to the stored origin (index 1), never to alternate mirrors
    expect(calls[0]?.headers?.['If-None-Match']).toBeUndefined();
    expect(calls[0]?.headers?.['If-Modified-Since']).toBeUndefined();
    expect(calls[1]?.headers?.['If-None-Match']).toBe('"stored-origin-etag"');
    expect(calls[1]?.headers?.['If-Modified-Since']).toBe('Tue, 22 Dec 2026 09:00:00 GMT');
    expect(calls[2]?.headers?.['If-None-Match']).toBeUndefined();
    expect(calls[3]?.headers?.['If-None-Match']).toBeUndefined();
    expect(calls[4]?.headers?.['If-None-Match']).toBeUndefined();

    expect(res.kind).toBe('parsed');
    if (res.kind === 'parsed') {
      expect(res.parsed.title).toBe('Xiaoyuzhou Mirror Show');
      expect(res.usedRsshubMirror).toBe(true);
      expect(res.sameOriginAsStored).toBe(false);
      // Fallback mirror validators must NOT overwrite stored origin validators
      expect(res.etag).toBeUndefined();
      expect(res.lastModified).toBeUndefined();
      // Mirror failover must NEVER emit a permanentRedirectUrl (protects CRDT feedKey)
      expect(res.permanentRedirectUrl).toBeUndefined();
    }
  });

  it('fetchFeedForRefresh sends conditional headers and preserves 304 / validators when custom rsshubBaseUrl matches stored origin', async () => {
    const pid = '64a01234567890abcdef5678';
    const storedUrl = `https://custom.rsshub.example/xiaoyuzhou/podcast/${pid}`;
    let seenHeaders: Readonly<Record<string, string>> | undefined;

    const http: HttpClient = async (req) => {
      seenHeaders = req.headers;
      return xmlOrHtmlResp(304, '', {
        finalUrl: req.url,
        headers: { etag: '"same-origin-etag-v2"' },
      });
    };

    const res = await fetchFeedForRefresh({
      http,
      fetchUrl: storedUrl,
      etag: '"same-origin-etag-v1"',
      lastModified: 'Tue, 22 Dec 2026 09:00:00 GMT',
      getRsshubBaseUrl: () => 'https://custom.rsshub.example',
    });

    expect(seenHeaders?.['If-None-Match']).toBe('"same-origin-etag-v1"');
    expect(seenHeaders?.['If-Modified-Since']).toBe('Tue, 22 Dec 2026 09:00:00 GMT');
    expect(res).toEqual({
      kind: 'not-modified',
      etag: '"same-origin-etag-v2"',
    });
  });

  it('fetchFeedForRefresh keeps standard non-Xiaoyuzhou RSS feeds unchanged (conditional GET + permanent redirects)', async () => {
    const calls: string[] = [];
    const http: HttpClient = async (req) => {
      calls.push(req.url);
      return xmlOrHtmlResp(200, sampleRss, {
        finalUrl: req.url,
        headers: { etag: '"std-etag"' },
      });
    };

    const res = await fetchFeedForRefresh({
      http,
      fetchUrl: 'https://feeds.example.com/regular.xml',
      etag: '"prev-etag"',
      getRsshubBaseUrl: () => 'https://custom.rsshub.example',
    });

    expect(calls).toEqual(['https://feeds.example.com/regular.xml']);
    expect(res.kind).toBe('parsed');
    if (res.kind === 'parsed') {
      expect(res.usedRsshubMirror).toBe(false);
      expect(res.sameOriginAsStored).toBe(true);
      expect(res.etag).toBe('"std-etag"');
      expect(res.permanentRedirectUrl).toBe('https://migrated.example.com/rss.xml');
    }
  });
});
