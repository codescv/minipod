import { describe, expect, it } from 'vitest';
import { HybridLogicalClock } from '../sync/hlc';
import type { QueueEntry } from '../types';
import {
  AutoAdvancePolicy,
  buildQueueStub,
  fromSyncQueueEntry,
  queueAdd,
  queueAutoRemoveOnFinish,
  queueClear,
  queueEnsureAtHead,
  queueMove,
  queuePlayNext,
  queueRemove,
  rebalanceQueueIfNeeded,
  sortQueueEntries,
  toSyncQueueEntry,
} from './index';

function applyChanges(current: readonly QueueEntry[], changed: readonly QueueEntry[]): QueueEntry[] {
  const byKey = new Map(current.map((e) => [e.episodeKey, e]));
  for (const c of changed) {
    byKey.set(c.episodeKey, c);
  }
  return [...byKey.values()];
}

describe('queue/ops & AutoAdvancePolicy', () => {
  it('supports add, ensureAtHead, playNext, move, remove, clear, and stub stripping on tombstone', () => {
    let wall = 1_000_000;
    const hlc = new HybridLogicalClock(0, () => wall);
    const ctx = { hlc, deviceId: 'd_dev1' };

    const stubA = buildQueueStub(
      { identity: 'id-a', title: 'Ep A', enclosureUrl: 'https://x/a.mp3', durationMs: 60_000 },
      { url: 'https://x/rss', title: 'Podcast X', imageUrl: 'https://x/cover.jpg' },
    );
    expect(stubA.imageUrl).toBe('https://x/cover.jpg');

    let state: QueueEntry[] = [];
    state = applyChanges(state, queueAdd(state, { episodeKey: 'e_a', feedKey: 'f_1', stub: stubA }, ctx));
    state = applyChanges(state, queueAdd(state, { episodeKey: 'e_b', feedKey: 'f_1' }, ctx));
    // Duplicate add is idempotent
    expect(queueAdd(state, { episodeKey: 'e_a', feedKey: 'f_1' }, ctx)).toEqual([]);

    expect(sortQueueEntries(state).map((e) => e.episodeKey)).toEqual(['e_a', 'e_b']);

    // Play next inserts right after head (`e_a`, `e_c`, `e_b`)
    state = applyChanges(state, queuePlayNext(state, { episodeKey: 'e_c', feedKey: 'f_1' }, ctx));
    expect(sortQueueEntries(state).map((e) => e.episodeKey)).toEqual(['e_a', 'e_c', 'e_b']);

    // Playing an unqueued episode puts it at head (`e_head`, `e_a`, `e_c`, `e_b`)
    state = applyChanges(state, queueEnsureAtHead(state, { episodeKey: 'e_head', feedKey: 'f_1' }, ctx));
    expect(sortQueueEntries(state).map((e) => e.episodeKey)).toEqual(['e_head', 'e_a', 'e_c', 'e_b']);

    // Move `e_b` before `e_a` -> (`e_head`, `e_b`, `e_a`, `e_c`)
    state = applyChanges(state, queueMove(state, 'e_b', 'e_a', ctx));
    expect(sortQueueEntries(state).map((e) => e.episodeKey)).toEqual(['e_head', 'e_b', 'e_a', 'e_c']);

    // Move `e_head` to end (`beforeKey = null`) -> (`e_b`, `e_a`, `e_c`, `e_head`)
    state = applyChanges(state, queueMove(state, 'e_head', null, ctx));
    expect(sortQueueEntries(state).map((e) => e.episodeKey)).toEqual(['e_b', 'e_a', 'e_c', 'e_head']);

    // Remove `e_a` creates tombstone without `stub`
    const removedA = queueRemove(state, 'e_a', ctx)!;
    expect(removedA.removed).toBe(true);
    expect(removedA.stub).toBeUndefined();
    expect(toSyncQueueEntry(removedA).stub).toBeUndefined();
    expect(fromSyncQueueEntry('e_a', toSyncQueueEntry(removedA))).toEqual(removedA);
    state = applyChanges(state, [removedA]);

    // Auto-advance when `e_b` finishes -> `e_c` (or `null` when sleep timer expired)
    expect(AutoAdvancePolicy.next(state, 'e_b')).toBe('e_c');
    expect(AutoAdvancePolicy.next(state, 'e_b', { sleepTimerExpired: true })).toBeNull();
    const finishTombstone = queueAutoRemoveOnFinish(state, 'e_b', ctx)!;
    state = applyChanges(state, [finishTombstone]);
    expect(AutoAdvancePolicy.next(state, 'e_b')).toBe('e_c');

    // Clear tombstones all remaining active items
    const cleared = queueClear(state, ctx);
    expect(cleared).toHaveLength(2);
    state = applyChanges(state, cleared);
    expect(sortQueueEntries(state)).toEqual([]);
  });

  it('gracefully rebalances duplicate fractional-index keys from concurrent multi-device inserts', () => {
    const hlc = new HybridLogicalClock(100, () => 200);
    const ctx = { hlc, deviceId: 'd_dev1' };
    // Simulate two entries that collided on `pos: 'a0'` from two offline devices
    const collided: QueueEntry[] = [
      { episodeKey: 'e_1', feedKey: 'f_1', pos: 'a0', addedAt: 10, updatedAt: 10, removed: false, deviceId: 'd_a' },
      { episodeKey: 'e_2', feedKey: 'f_1', pos: 'a0', addedAt: 20, updatedAt: 20, removed: false, deviceId: 'd_b' },
    ];

    // Inserting between `e_1` and `e_2` via `queuePlayNext` must NOT throw `a >= b`!
    const changed = queuePlayNext(collided, { episodeKey: 'e_mid', feedKey: 'f_1' }, ctx);
    const nextState = applyChanges(collided, changed);
    const ordered = sortQueueEntries(nextState);
    expect(ordered.map((e) => e.episodeKey)).toEqual(['e_1', 'e_mid', 'e_2']);
    expect(ordered[0]!.pos < ordered[1]!.pos && ordered[1]!.pos < ordered[2]!.pos).toBe(true);
    expect(rebalanceQueueIfNeeded(nextState, ctx)).toEqual([]);
  });

  it('queueEnsureAtHead moves an already-queued episode at index > 0 to index 0 and no-ops at index 0', () => {
    let wall = 2_000_000;
    const hlc = new HybridLogicalClock(0, () => wall);
    const ctx = { hlc, deviceId: 'd_dev1' };
    const ctx2 = { hlc, deviceId: 'd_dev2' };
    const stubOld = buildQueueStub({ identity: 'id-c', title: 'Old C' }, { url: 'https://x/rss' });
    const stubNew = buildQueueStub({ identity: 'id-c', title: 'New C' }, { url: 'https://x/rss', title: 'X' });

    let state: QueueEntry[] = [];
    for (const k of ['e_a', 'e_b', 'e_c', 'e_d']) {
      state = applyChanges(
        state,
        queueAdd(state, { episodeKey: k, feedKey: 'f_1', ...(k === 'e_c' ? { stub: stubOld } : {}) }, ctx),
      );
      wall += 10;
    }
    const before = state.find((e) => e.episodeKey === 'e_c')!;

    // Head is a no-op: zero dirty writes.
    expect(queueEnsureAtHead(state, { episodeKey: 'e_a', feedKey: 'f_1' }, ctx)).toEqual([]);

    // Index 2 -> index 0 (others keep relative order); addedAt preserved, pos/updatedAt/deviceId restamped,
    // stub refreshed (preferring the caller's stub).
    wall += 1_000;
    const changed = queueEnsureAtHead(state, { episodeKey: 'e_c', feedKey: 'f_1', stub: stubNew }, ctx2);
    expect(changed).toHaveLength(1);
    const moved = changed[0]!;
    expect(moved.episodeKey).toBe('e_c');
    expect(moved.addedAt).toBe(before.addedAt);
    expect(moved.updatedAt).toBeGreaterThan(before.updatedAt);
    expect(moved.deviceId).toBe('d_dev2');
    expect(moved.removed).toBe(false);
    expect(moved.pos).not.toBe(before.pos);
    expect(moved.stub).toEqual(stubNew);
    state = applyChanges(state, changed);
    expect(sortQueueEntries(state).map((e) => e.episodeKey)).toEqual(['e_c', 'e_a', 'e_b', 'e_d']);

    // Calling again (now at index 0) is a no-op; the last element moves to head keeping its stub.
    expect(queueEnsureAtHead(state, { episodeKey: 'e_c', feedKey: 'f_1' }, ctx)).toEqual([]);
    const movedD = queueEnsureAtHead(state, { episodeKey: 'e_d', feedKey: 'f_1' }, ctx);
    state = applyChanges(state, movedD);
    expect(sortQueueEntries(state).map((e) => e.episodeKey)).toEqual(['e_d', 'e_c', 'e_a', 'e_b']);
    expect(state.find((e) => e.episodeKey === 'e_c')!.stub).toEqual(stubNew);

    // A tombstoned entry is re-inserted at head with a fresh addedAt.
    const tomb = queueRemove(state, 'e_b', ctx)!;
    state = applyChanges(state, [tomb]);
    wall += 1_000;
    const reAdded = queueEnsureAtHead(state, { episodeKey: 'e_b', feedKey: 'f_1' }, ctx);
    expect(reAdded).toHaveLength(1);
    expect(reAdded[0]!.removed).toBe(false);
    expect(reAdded[0]!.addedAt).toBeGreaterThan(tomb.addedAt);
    state = applyChanges(state, reAdded);
    expect(sortQueueEntries(state).map((e) => e.episodeKey)).toEqual(['e_b', 'e_d', 'e_c', 'e_a']);
    expect(rebalanceQueueIfNeeded(state, ctx)).toEqual([]);
  });

  it('queueEnsureAtHead treats a single-item queue head as a no-op and repairs colliding heads', () => {
    const hlc = new HybridLogicalClock(100, () => 200);
    const ctx = { hlc, deviceId: 'd_dev1' };
    const single: QueueEntry[] = [
      { episodeKey: 'e_1', feedKey: 'f_1', pos: 'a0', addedAt: 10, updatedAt: 10, removed: false, deviceId: 'd_a' },
    ];
    expect(queueEnsureAtHead(single, { episodeKey: 'e_1', feedKey: 'f_1' }, ctx)).toEqual([]);

    // `e_2` ties with `e_1` on `pos` from two offline devices (sorts second by addedAt) -> moved strictly first.
    const collided: QueueEntry[] = [
      ...single,
      { episodeKey: 'e_2', feedKey: 'f_1', pos: 'a0', addedAt: 20, updatedAt: 20, removed: false, deviceId: 'd_b' },
    ];
    const next = applyChanges(collided, queueEnsureAtHead(collided, { episodeKey: 'e_2', feedKey: 'f_1' }, ctx));
    const ordered = sortQueueEntries(next);
    expect(ordered.map((e) => e.episodeKey)).toEqual(['e_2', 'e_1']);
    expect(ordered[0]!.pos < ordered[1]!.pos).toBe(true);
  });

  it('falls back to feed.imageUrl when episode.imageUrl is empty or whitespace in buildQueueStub', () => {
    const stubEmptyEpImage = buildQueueStub(
      {
        identity: 'id-empty',
        title: 'Blank Ep Image',
        enclosureUrl: 'https://x/ep.mp3',
        imageUrl: '   ',
      },
      {
        url: 'https://x/rss',
        title: 'Podcast X',
        imageUrl: ' https://x/feed-cover.jpg ',
      },
    );
    expect(stubEmptyEpImage.imageUrl).toBe('https://x/feed-cover.jpg');

    const stubBothEmpty = buildQueueStub(
      {
        identity: 'id-both-empty',
        title: 'No Cover Anywhere',
        imageUrl: '',
      },
      {
        url: 'https://x/rss',
        title: 'Podcast X',
        imageUrl: '  ',
      },
    );
    expect(stubBothEmpty.imageUrl).toBeUndefined();
  });
});
