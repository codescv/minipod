/**
 * REST + SSE coverage for the synced active episode and `queue.ensureAtHead`:
 * `GET/POST /api/progress/active-episode`, `POST /api/queue/ensure-at-head`, and the
 * `NodeSyncService` remote-decision events (`queue-changed` / `active-episode-changed` fromSync).
 */
import type { ApplyDecisions, HostEvent } from '@minipod/core';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { connectRestPlatformHost } from '../client/rest-host';
import { startServer, type RunningServer } from './start';

const tempDirs: string[] = [];
const runningServers: RunningServer[] = [];
const upstreamServers: Server[] = [];

afterEach(async () => {
  while (runningServers.length > 0) {
    await runningServers.pop()!.close();
  }
  while (upstreamServers.length > 0) {
    const s = upstreamServers.pop()!;
    s.closeAllConnections();
    await new Promise<void>((r) => s.close(() => r()));
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function setup() {
  const upstream = createServer((req, res) => {
    if (req.url === '/show.xml') {
      const port = (upstream.address() as AddressInfo).port;
      res.writeHead(200, { 'Content-Type': 'application/rss+xml; charset=utf-8' });
      res.end(`<?xml version="1.0" encoding="UTF-8"?><rss version="2.0"><channel>
        <title>Active Podcast</title><link>https://podcast.example</link><description>d</description>
        <item><guid>item-1</guid><title>First Episode</title>
          <enclosure url="http://127.0.0.1:${port}/ep1.mp3" type="audio/mpeg" length="10" /></item>
        <item><guid>item-2</guid><title>Second Episode</title>
          <enclosure url="http://127.0.0.1:${port}/ep2.mp3" type="audio/mpeg" length="10" /></item>
      </channel></rss>`);
      return;
    }
    res.writeHead(404);
    res.end();
  });
  upstreamServers.push(upstream);
  await new Promise<void>((r) => upstream.listen(0, '127.0.0.1', () => r()));
  const port = (upstream.address() as AddressInfo).port;

  const dataDir = mkdtempSync(join(tmpdir(), 'minipod-srv-active-'));
  tempDirs.push(dataDir);
  const srv = await startServer({ dataDir });
  runningServers.push(srv);
  const clientHost = await connectRestPlatformHost({ baseUrl: srv.url });
  const resolved = await clientHost.feeds.preview(`http://127.0.0.1:${port}/show.xml`);
  if (resolved.kind !== 'feed') throw new Error('expected feed');
  const feed = await clientHost.feeds.subscribe(resolved.preview.previewId);
  const page = await clientHost.episodes.list(feed.feedKey, 'all');
  const ep1 = page.items.find((r) => r.episode.identity === 'item-1')!.episode.episodeKey;
  const ep2 = page.items.find((r) => r.episode.identity === 'item-2')!.episode.episodeKey;

  const events: HostEvent[] = [];
  const unsub = clientHost.subscribe((ev) => events.push(ev));
  await sleep(60);
  const requestSpy = vi.spyOn(srv.bundle.syncService, 'request');
  const post = (path: string, body: unknown) =>
    fetch(`${srv.url}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  const shutdown = async () => {
    unsub();
    await clientHost.dispose();
  };
  return { srv, clientHost, ep1, ep2, events, requestSpy, post, shutdown };
}

describe('REST synced active episode + queue ensure-at-head', () => {
  it('GET/POST /api/progress/active-episode: validation, null accepted, not shadowed by /api/progress/:episodeKey, event only when changed', async () => {
    const env = await setup();

    // Literal route wins over `/progress/:episodeKey`.
    const getRes = await fetch(`${env.srv.url}/api/progress/active-episode`);
    expect(getRes.status).toBe(200);
    expect(await getRes.json()).toMatchObject({ ok: true, data: { row: null } });
    expect(await env.clientHost.progress.getActiveEpisode()).toBeNull();

    for (const body of [{ episodeKey: '' }, { episodeKey: '   ' }, { episodeKey: 123 }, {}, { episodeKey: ['x'] }, { episodeKey: {} }]) {
      const r = await env.post('/api/progress/active-episode', body);
      expect(r.status).toBe(400);
    }
    // Clearing an absent register: accepted, but a no-op (no event, no sync request).
    expect((await env.post('/api/progress/active-episode', { episodeKey: null })).status).toBe(200);
    expect(env.requestSpy).not.toHaveBeenCalled();

    await env.clientHost.progress.setActiveEpisode(env.ep1);
    expect(env.requestSpy).toHaveBeenCalledTimes(1);
    expect(env.requestSpy).toHaveBeenCalledWith('progress-marked');
    expect((await env.clientHost.progress.getActiveEpisode())?.episode.episodeKey).toBe(env.ep1);
    const snap = await env.srv.bundle.syncStore.loadLocalDoc();
    expect(snap.maps.activeEpisode?.episodeKey).toBe(env.ep1);
    expect(snap.dirty.activeEpisode).toBe(true);

    // Same key again: no event, no sync request.
    await env.clientHost.progress.setActiveEpisode(env.ep1);
    expect(env.requestSpy).toHaveBeenCalledTimes(1);

    await env.clientHost.progress.setActiveEpisode(null);
    expect(env.requestSpy).toHaveBeenCalledTimes(2);
    expect(await env.clientHost.progress.getActiveEpisode()).toBeNull();

    await sleep(80);
    expect(env.events.filter((e) => e.type === 'active-episode-changed')).toEqual([
      { type: 'active-episode-changed', episodeKey: env.ep1 },
      { type: 'active-episode-changed', episodeKey: null },
    ]);
    await env.shutdown();
  });

  it('POST /api/queue/ensure-at-head inserts, moves index >= 1 to the head, and no-ops at index 0 (no queue-changed)', async () => {
    const env = await setup();
    const keys = async () => (await env.clientHost.queue.list()).map((r) => r.episode.episodeKey);

    expect((await env.post('/api/queue/ensure-at-head', {})).status).toBe(400);
    for (const bad of [{ episodeKey: '' }, { episodeKey: '  ' }, { episodeKey: {} }, { episodeKey: 7 }, { episodeKey: ['e_x'] }]) {
      expect((await env.post('/api/queue/ensure-at-head', bad)).status).toBe(400);
    }

    await env.clientHost.queue.ensureAtHead(env.ep1);
    expect(await keys()).toEqual([env.ep1]);
    await env.clientHost.queue.add(env.ep2);
    expect(await keys()).toEqual([env.ep1, env.ep2]);

    await sleep(80);
    env.events.length = 0;
    env.requestSpy.mockClear();
    await env.clientHost.queue.ensureAtHead(env.ep2);
    expect(await keys()).toEqual([env.ep2, env.ep1]);
    expect(env.requestSpy).toHaveBeenCalledWith('queue-changed');
    const snap = await env.srv.bundle.syncStore.loadLocalDoc();
    expect(snap.maps.queue.items[env.ep2]?.stub?.title).toBe('Second Episode');
    expect(snap.dirty.queue.has(env.ep2)).toBe(true);
    await sleep(80);
    expect(env.events.filter((e) => e.type === 'queue-changed')).toEqual([{ type: 'queue-changed' }]);

    env.events.length = 0;
    env.requestSpy.mockClear();
    await env.clientHost.queue.ensureAtHead(env.ep2);
    expect(await keys()).toEqual([env.ep2, env.ep1]);
    expect(env.requestSpy).not.toHaveBeenCalled();
    await sleep(80);
    expect(env.events.filter((e) => e.type === 'queue-changed')).toEqual([]);
    await env.shutdown();
  });

  it('NodeSyncService emits queue-changed + active-episode-changed with fromSync (and the remote device name) on remote decisions', async () => {
    const env = await setup();
    await sleep(80);
    env.events.length = 0;
    const handle = (d: ApplyDecisions) =>
      (env.srv.bundle.syncService as unknown as { handleDecisions(d: ApplyDecisions): void }).handleDecisions(d);

    handle({
      resumeHints: [],
      feedsToRefresh: [],
      changed: { subscriptions: false, queue: true, progress: false, activeEpisode: true },
      activeEpisode: { episodeKey: env.ep2, updatedAt: 1, deviceId: 'd_remote000000000000000000000001' },
      activeEpisodeDeviceName: 'Pixel',
    });
    handle({
      resumeHints: [],
      feedsToRefresh: [],
      changed: { subscriptions: false, queue: false, progress: false, activeEpisode: true },
      activeEpisode: { episodeKey: null, updatedAt: 2, deviceId: 'd_remote000000000000000000000001' },
    });
    await sleep(80);
    expect(env.events.filter((e) => e.type === 'queue-changed')).toEqual([{ type: 'queue-changed', fromSync: true }]);
    expect(env.events.filter((e) => e.type === 'active-episode-changed')).toEqual([
      { type: 'active-episode-changed', episodeKey: env.ep2, fromSync: true, deviceName: 'Pixel' },
      { type: 'active-episode-changed', episodeKey: null, fromSync: true },
    ]);
    await env.shutdown();
  });
});
