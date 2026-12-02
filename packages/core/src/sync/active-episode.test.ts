/**
 * Synced cross-device `activeEpisode` register (schemaVersion 1, optional): parse / serialize,
 * canonical form, pure-LWW merge laws (commutative, associative, idempotent), `hlcMax` and
 * `entityMapsEqual` coverage (zero ping-pong).
 */
import { describe, expect, it } from 'vitest';
import { SYNC_SCHEMA_VERSION, type SyncActiveEpisode, type SyncDocument } from '../types';
import {
  activeEpisodeEqual,
  computeEntityMapsHlcMax,
  createEmptySyncDocument,
  entityMapsEqual,
  mergeSyncDocuments,
  normalizeActiveEpisode,
  parseActiveEpisode,
  parseSyncDocument,
  pickActiveEpisode,
  stringifySyncDocument,
} from './index';

const STUB = {
  identity: 'guid-1',
  title: 'Episode One',
  feedUrl: 'https://example.com/rss',
  feedTitle: 'Example Pod',
  enclosureUrl: 'https://example.com/1.mp3',
  durationMs: 60_000,
} as const;

function active(
  episodeKey: string | null,
  updatedAt: number,
  deviceId = 'd_a',
  extra?: Partial<SyncActiveEpisode>,
): SyncActiveEpisode {
  return episodeKey === null
    ? { episodeKey: null, updatedAt, deviceId, ...extra }
    : { episodeKey, feedKey: 'f_1', updatedAt, deviceId, stub: STUB, ...extra };
}

function docWith(a: SyncActiveEpisode | undefined, base: Partial<SyncDocument> = {}): SyncDocument {
  return {
    ...createEmptySyncDocument('d_writer', 1),
    ...base,
    ...(a !== undefined ? { activeEpisode: a } : {}),
  };
}

describe('activeEpisode: schema', () => {
  it('round-trips through stringify/parse and keeps schemaVersion 1', () => {
    const doc = docWith(active('e_1', 1_000));
    const parsed = parseSyncDocument(stringifySyncDocument(doc));
    expect(parsed.schemaVersion).toBe(SYNC_SCHEMA_VERSION);
    expect(SYNC_SCHEMA_VERSION).toBe(1);
    expect(parsed.activeEpisode).toEqual(active('e_1', 1_000));
    // cleared register
    const cleared = parseSyncDocument(stringifySyncDocument(docWith(active(null, 2_000))));
    expect(cleared.activeEpisode).toEqual({ episodeKey: null, updatedAt: 2_000, deviceId: 'd_a' });
  });

  it('is optional: legacy docs parse without it and serialize without the key', () => {
    const legacy = createEmptySyncDocument('d_x', 5);
    const text = stringifySyncDocument(legacy);
    expect(text).not.toContain('activeEpisode');
    expect(parseSyncDocument(text).activeEpisode).toBeUndefined();
  });

  it('leniently ignores invalid registers instead of failing the whole document', () => {
    const base = JSON.parse(stringifySyncDocument(createEmptySyncDocument('d_x', 5))) as Record<string, unknown>;
    const bad: unknown[] = [
      'e_1',
      { episodeKey: '', updatedAt: 1, deviceId: 'd' },
      { episodeKey: '   ', updatedAt: 1, deviceId: 'd' },
      { episodeKey: 5, updatedAt: 1, deviceId: 'd' },
      { episodeKey: 'e_1', updatedAt: -1, deviceId: 'd' },
      { episodeKey: 'e_1', updatedAt: 1.5, deviceId: 'd' },
      { episodeKey: 'e_1', updatedAt: Number.MAX_SAFE_INTEGER + 2, deviceId: 'd' },
      { episodeKey: 'e_1', updatedAt: 1 },
    ];
    for (const raw of bad) {
      const doc = parseSyncDocument(JSON.stringify({ ...base, activeEpisode: raw }));
      expect(doc.activeEpisode).toBeUndefined();
    }
    // An invalid stub is dropped, the register kept; a null register drops feedKey/stub.
    expect(parseActiveEpisode({ episodeKey: 'e_1', updatedAt: 3, deviceId: 'd', stub: { title: 1 } })).toEqual({
      episodeKey: 'e_1',
      updatedAt: 3,
      deviceId: 'd',
    });
    expect(
      parseActiveEpisode({ episodeKey: null, updatedAt: 3, deviceId: 'd', feedKey: 'f_1', stub: STUB }),
    ).toEqual({ episodeKey: null, updatedAt: 3, deviceId: 'd' });
  });

  it('normalizes idempotently and compares key-order independently', () => {
    const a = active('e_1', 10);
    const reordered = { stub: STUB, deviceId: 'd_a', updatedAt: 10, feedKey: 'f_1', episodeKey: 'e_1' };
    expect(activeEpisodeEqual(a, reordered)).toBe(true);
    expect(normalizeActiveEpisode(normalizeActiveEpisode(a))).toEqual(normalizeActiveEpisode(a));
    expect(activeEpisodeEqual(undefined, undefined)).toBe(true);
    expect(activeEpisodeEqual(a, undefined)).toBe(false);
    expect(activeEpisodeEqual(a, active('e_1', 11))).toBe(false);
  });

  it('counts activeEpisode.updatedAt in hlcMax and in entityMapsEqual (no ping-pong, no lost update)', () => {
    const empty = createEmptySyncDocument('d_x', 1);
    const withActive = docWith(active('e_1', 9_999));
    expect(computeEntityMapsHlcMax(withActive)).toBe(9_999);
    expect(entityMapsEqual(empty, withActive)).toBe(false);
    expect(entityMapsEqual(withActive, docWith({ ...active('e_1', 9_999) }))).toBe(true);
    expect(entityMapsEqual(withActive, docWith(active('e_2', 9_999)))).toBe(false);
    // merge stamps hlcMax from the register too
    expect(mergeSyncDocuments(empty, withActive).hlcMax).toBeGreaterThanOrEqual(9_999);
  });
});

describe('activeEpisode: pure LWW merge', () => {
  it('higher updatedAt wins regardless of value; absent side yields the other', () => {
    const older = active('e_1', 100, 'd_a');
    const newer = active(null, 200, 'd_b');
    expect(pickActiveEpisode(older, newer)).toEqual(newer);
    expect(pickActiveEpisode(newer, older)).toEqual(newer);
    expect(pickActiveEpisode(undefined, older)).toEqual(older);
    expect(pickActiveEpisode(older, undefined)).toEqual(older);
    expect(pickActiveEpisode(undefined, undefined)).toBeUndefined();
  });

  it('equal-HLC tie-break: non-null beats null, then smaller episodeKey, deviceId, canonical JSON', () => {
    expect(pickActiveEpisode(active(null, 5, 'd_a'), active('e_9', 5, 'd_z'))!.episodeKey).toBe('e_9');
    expect(pickActiveEpisode(active('e_2', 5, 'd_a'), active('e_1', 5, 'd_z'))!.episodeKey).toBe('e_1');
    expect(pickActiveEpisode(active('e_1', 5, 'd_b'), active('e_1', 5, 'd_a'))!.deviceId).toBe('d_a');
    const x = active('e_1', 5, 'd_a', { feedKey: 'f_2' });
    const y = active('e_1', 5, 'd_a', { feedKey: 'f_1' });
    expect(pickActiveEpisode(x, y)).toEqual(pickActiveEpisode(y, x));
    expect(pickActiveEpisode(x, y)!.feedKey).toBe('f_1');
  });

  it('is commutative, associative and idempotent over random registers (incl. absent/null/ties)', () => {
    let seed = 42;
    const rnd = () => {
      seed = (seed * 1_103_515_245 + 12_345) & 0x7fffffff;
      return seed / 0x7fffffff;
    };
    const pickOne = <T,>(xs: readonly T[]): T => xs[Math.floor(rnd() * xs.length)]!;
    const gen = (): SyncActiveEpisode | undefined => {
      if (rnd() < 0.15) return undefined;
      const key = pickOne([null, 'e_1', 'e_2', 'e_3']);
      return active(key, pickOne([1, 2, 3]), pickOne(['d_a', 'd_b']), rnd() < 0.3 ? { feedKey: pickOne(['f_1', 'f_2']) } : {});
    };
    const json = (v: SyncActiveEpisode | undefined) => JSON.stringify(v === undefined ? null : normalizeActiveEpisode(v));
    for (let i = 0; i < 2_000; i++) {
      const a = gen();
      const b = gen();
      const c = gen();
      expect(json(pickActiveEpisode(a, b))).toBe(json(pickActiveEpisode(b, a)));
      expect(json(pickActiveEpisode(pickActiveEpisode(a, b), c))).toBe(
        json(pickActiveEpisode(a, pickActiveEpisode(b, c))),
      );
      expect(json(pickActiveEpisode(a, a))).toBe(json(a));

      // Same laws at the whole-document level (entity maps only).
      const da = docWith(a);
      const db = docWith(b);
      const dc = docWith(c);
      const ab = mergeSyncDocuments(da, db);
      expect(entityMapsEqual(ab, mergeSyncDocuments(db, da))).toBe(true);
      expect(entityMapsEqual(mergeSyncDocuments(ab, dc), mergeSyncDocuments(da, mergeSyncDocuments(db, dc)))).toBe(
        true,
      );
      expect(entityMapsEqual(mergeSyncDocuments(da, da), da)).toBe(true);
    }
  });

  it('merging a remote doc that already holds our register is a fixed point (zero ping-pong)', () => {
    const local = docWith(active('e_1', 50, 'd_a'));
    const remote = docWith(active('e_1', 50, 'd_a'), { rev: 7 });
    const merged = mergeSyncDocuments(local, remote);
    expect(entityMapsEqual(merged, remote)).toBe(true);
    const reparsed = parseSyncDocument(stringifySyncDocument(merged));
    expect(entityMapsEqual(reparsed, merged)).toBe(true);
  });
});
