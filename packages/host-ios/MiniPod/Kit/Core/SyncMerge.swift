import Foundation

/// Pure, deterministic, commutative, associative and idempotent state-based CRDT merge of two
/// MiniPod sync documents (ARCHITECTURE.md §7.5), wire- and semantics-compatible with
/// `packages/core/src/sync/merge.ts`:
///
/// * **Subscriptions** — LWW-element set keyed by `feedKey`; tombstones (`deleted`) win only by
///   HLC; identical HLC prefers live > smaller deviceId > canonical content; `movedTo` carried.
/// * **Queue** — per-episode LWW register over `(pos, removed, stub)`; identical HLC prefers
///   live > smaller deviceId > smaller pos > smaller addedAt.
/// * **Progress** — per-episode LWW register; identical HLC prefers higher state rank
///   (`PLAYED > IN_PROGRESS > NEW`) > larger position > smaller deviceId.
/// * **Floors** — `max(floorA, floorB)`; an entry known to one side only and at/below the other
///   side's floor was GC'd there and is dropped rather than resurrected.
public enum SyncMerge {
  public static func pickSubscription(_ a: SyncSubscription, _ b: SyncSubscription)
    -> SyncSubscription
  {
    if a.updatedAt != b.updatedAt { return a.updatedAt > b.updatedAt ? a : b }
    var winner: SyncSubscription
    var loser: SyncSubscription
    if a.deleted != b.deleted {
      (winner, loser) = !a.deleted ? (a, b) : (b, a)
    } else if a.deviceId != b.deviceId {
      (winner, loser) = a.deviceId < b.deviceId ? (a, b) : (b, a)
    } else {
      let ka = contentKey(a)
      let kb = contentKey(b)
      (winner, loser) = ka <= kb ? (a, b) : (b, a)
    }
    // Carry `movedTo` (§7.5). Hardening over the TS reference: on an identical-HLC tie the
    // redirect target is a max-register over both records (ordered nil < "" < URLs) and the
    // content tie-break above ignores `movedTo`, so the carry can never flip the winner ->
    // `merge` stays a true semilattice (commutative, associative, idempotent).
    winner.movedTo = [winner.movedTo, loser.movedTo].compactMap { $0 }.max()
    return winner
  }

  /// Injective content key over `(url, title, imageUrl, hasCredentials)`: `nil` encodes as JSON
  /// `null`, so it never collides with `""` / `false`. `movedTo` is deliberately excluded.
  static func contentKey(_ s: SyncSubscription) -> String {
    func json(_ v: Any?) -> Any { v ?? NSNull() }
    let arr: [Any] = [s.url, json(s.title), json(s.imageUrl), json(s.hasCredentials)]
    let data =
      (try? JSONSerialization.data(withJSONObject: arr, options: [.withoutEscapingSlashes]))
    return data.map { String(decoding: $0, as: UTF8.self) } ?? ""
  }

  public static func pickQueueEntry(_ a: SyncQueueEntry, _ b: SyncQueueEntry) -> SyncQueueEntry {
    if a.updatedAt != b.updatedAt { return a.updatedAt > b.updatedAt ? a : b }
    if a.removed != b.removed { return !a.removed ? a : b }
    if a.deviceId != b.deviceId { return a.deviceId < b.deviceId ? a : b }
    if a.pos != b.pos { return a.pos < b.pos ? a : b }
    if a.addedAt != b.addedAt { return a.addedAt < b.addedAt ? a : b }
    return queueKey(a) <= queueKey(b) ? a : b
  }

  /// Injective over every field, including a (non-canonical) stub left on an in-memory tombstone.
  static func queueKey(_ q: SyncQueueEntry) -> String {
    var o = SyncCodec.object(q)
    o["stub"] = q.stub.map { SyncCodec.stubObject($0) as Any } ?? NSNull()
    return SyncCodec.canonicalString(o)
  }

  public static func pickProgress(_ a: SyncProgress, _ b: SyncProgress) -> SyncProgress {
    if a.updatedAt != b.updatedAt { return a.updatedAt > b.updatedAt ? a : b }
    if a.state.rank != b.state.rank { return a.state.rank > b.state.rank ? a : b }
    if a.positionMs != b.positionMs { return a.positionMs > b.positionMs ? a : b }
    if a.deviceId != b.deviceId { return a.deviceId < b.deviceId ? a : b }
    return SyncCodec.canonicalString(SyncCodec.object(a))
      <= SyncCodec.canonicalString(SyncCodec.object(b)) ? a : b
  }

  static func pickDevice(_ a: SyncDevice, _ b: SyncDevice) -> SyncDevice {
    if a.lastSeenAt != b.lastSeenAt { return a.lastSeenAt > b.lastSeenAt ? a : b }
    if a.name != b.name { return a.name < b.name ? a : b }
    return a.app <= b.app ? a : b
  }

  public static func mergeMap<T: Sendable & Equatable & Hashable>(
    _ a: SyncMap<T>, _ b: SyncMap<T>, updatedAt: (T) -> HlcMs, pick: (T, T) -> T
  ) -> SyncMap<T> {
    let floor = max(a.floor, b.floor)
    var items: [String: T] = [:]
    for key in Set(a.items.keys).union(b.items.keys) {
      switch (a.items[key], b.items[key]) {
      case (nil, nil): continue
      case (nil, let y?):
        if updatedAt(y) <= a.floor { continue }
        items[key] = y
      case (let x?, nil):
        if updatedAt(x) <= b.floor { continue }
        items[key] = x
      case (let x?, let y?):
        items[key] = pick(x, y)
      }
    }
    return SyncMap(floor: floor, items: items)
  }

  public static func merge(_ a: SyncDocument, _ b: SyncDocument) -> SyncDocument {
    var devices: [DeviceId: SyncDevice] = [:]
    for id in Set(a.devices.keys).union(b.devices.keys) {
      switch (a.devices[id], b.devices[id]) {
      case (let x?, let y?): devices[id] = pickDevice(x, y)
      case (let x?, nil): devices[id] = x
      case (nil, let y?): devices[id] = y
      default: break
      }
    }
    let subscriptions = mergeMap(
      a.subscriptions, b.subscriptions, updatedAt: { $0.updatedAt }, pick: pickSubscription)
    let queue = mergeMap(a.queue, b.queue, updatedAt: { $0.updatedAt }, pick: pickQueueEntry)
    let progress = mergeMap(
      a.progress, b.progress, updatedAt: { $0.updatedAt }, pick: pickProgress)

    let writtenAt: EpochMs
    let writtenBy: DeviceId
    if a.writtenAt != b.writtenAt {
      (writtenAt, writtenBy) =
        a.writtenAt > b.writtenAt ? (a.writtenAt, a.writtenBy) : (b.writtenAt, b.writtenBy)
    } else {
      writtenAt = a.writtenAt
      writtenBy = min(a.writtenBy, b.writtenBy)
    }
    var merged = SyncDocument(
      schema: SyncSchema.id,
      schemaVersion: max(a.schemaVersion, b.schemaVersion, SyncSchema.version),
      rev: max(a.rev, b.rev),
      writtenAt: writtenAt,
      writtenBy: writtenBy,
      hlcMax: 0,
      devices: devices,
      subscriptions: subscriptions,
      queue: queue,
      progress: progress)
    merged.hlcMax = max(a.hlcMax, b.hlcMax, merged.entityHlcMax)
    return merged
  }
}

/// Writer-side garbage collection of expired tombstones and excess `PLAYED` progress
/// (ARCHITECTURE.md §7.7), mirroring `gc.ts`.
public enum SyncGC {
  public struct Options: Sendable {
    public var nowMs: EpochMs
    public var writerDeviceId: DeviceId?
    public var subscriptionTombstoneTtlMs: Int64 = MiniPodConstants.tombstoneTtlSubscriptionsMs
    public var queueTombstoneTtlMs: Int64 = MiniPodConstants.tombstoneTtlQueueMs
    public var maxProgressEntries: Int = MiniPodConstants.progressMaxEntries
    public var maxQueueEntries: Int = MiniPodConstants.queueMaxEntries
    public var maxSubscriptionEntries: Int = MiniPodConstants.subscriptionsMaxEntries

    public init(nowMs: EpochMs, writerDeviceId: DeviceId? = nil) {
      self.nowMs = nowMs
      self.writerDeviceId = writerDeviceId
    }
  }

  public static func collect(_ doc: SyncDocument, options: Options) -> SyncDocument {
    let now = options.nowMs
    var out = doc
    // 1. Prune devices unseen for > 180 days (never the writer).
    out.devices = doc.devices.filter { id, dev in
      id == options.writerDeviceId || now - dev.lastSeenAt <= options.subscriptionTombstoneTtlMs
    }
    let active = Array(out.devices.values)
    let allSeen: (HlcMs) -> Bool = { ts in active.allSatisfy { $0.lastSeenAt > ts } }

    // 2. Subscription tombstones.
    out.subscriptions = collectTombstones(
      doc.subscriptions, isTombstone: { $0.deleted }, updatedAt: { $0.updatedAt },
      ttl: options.subscriptionTombstoneTtlMs, cap: options.maxSubscriptionEntries, now: now,
      allSeen: allSeen)
    // 3. Queue tombstones.
    out.queue = collectTombstones(
      doc.queue, isTombstone: { $0.removed }, updatedAt: { $0.updatedAt },
      ttl: options.queueTombstoneTtlMs, cap: options.maxQueueEntries, now: now, allSeen: allSeen)

    // 4. Progress cap: evict oldest PLAYED first, keeping retained non-PLAYED above the floor.
    if doc.progress.items.count > options.maxProgressEntries {
      let excess = doc.progress.items.count - options.maxProgressEntries
      let played = doc.progress.items.filter { $0.value.state == .played }
        .sorted { ($0.value.updatedAt, $0.key) < ($1.value.updatedAt, $1.key) }
      let evict = played.prefix(excess)
      var items = doc.progress.items
      var maxEvicted: HlcMs = doc.progress.floor
      for (k, v) in evict {
        items.removeValue(forKey: k)
        maxEvicted = max(maxEvicted, v.updatedAt)
      }
      let oldestRetainedNonPlayed = items.values.filter { $0.state != .played }.map(\.updatedAt)
        .min()
      var floor = maxEvicted
      if let oldest = oldestRetainedNonPlayed { floor = min(floor, oldest - 1) }
      out.progress = SyncMap(floor: max(doc.progress.floor, floor), items: items)
    }
    out.hlcMax = max(doc.hlcMax, out.entityHlcMax)
    return out
  }

  private static func collectTombstones<T: Sendable & Equatable & Hashable>(
    _ map: SyncMap<T>, isTombstone: (T) -> Bool, updatedAt: (T) -> HlcMs, ttl: Int64, cap: Int,
    now: EpochMs, allSeen: (HlcMs) -> Bool
  ) -> SyncMap<T> {
    var floor = map.floor
    var retained: [String: T] = [:]
    for (key, item) in map.items {
      let ts = updatedAt(item)
      if isTombstone(item) && now - ts > ttl && allSeen(ts) {
        floor = max(floor, ts)
      } else {
        retained[key] = item
      }
    }
    if retained.count > cap {
      let tombstones = retained.filter { isTombstone($0.value) }
        .sorted { (updatedAt($0.value), $0.key) < (updatedAt($1.value), $1.key) }
      for (key, item) in tombstones.prefix(retained.count - cap) {
        retained.removeValue(forKey: key)
        floor = max(floor, updatedAt(item))
      }
    }
    return SyncMap(floor: floor, items: retained)
  }
}
