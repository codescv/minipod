import Foundation

/// Queue mutations stamped with the HLC (mirrors `packages/core/src/queue/ops.ts`).
/// Each operation returns ONLY the entries it changed, so callers upsert them into the replica.
public struct QueueStampContext {
  public let hlc: HybridLogicalClock
  public let deviceId: DeviceId

  public init(hlc: HybridLogicalClock, deviceId: DeviceId) {
    self.hlc = hlc
    self.deviceId = deviceId
  }
}

public struct QueueItemInput: Sendable, Equatable {
  public var episodeKey: EpisodeKey
  public var feedKey: FeedKey
  public var stub: QueueStub?

  public init(episodeKey: EpisodeKey, feedKey: FeedKey, stub: QueueStub? = nil) {
    self.episodeKey = episodeKey
    self.feedKey = feedKey
    self.stub = stub
  }
}

public enum QueueOps {
  /// Deterministic total order `(pos, addedAt, episodeKey)`.
  public static func compare(_ a: QueueEntry, _ b: QueueEntry) -> Bool {
    if a.pos != b.pos { return a.pos < b.pos }
    if a.addedAt != b.addedAt { return a.addedAt < b.addedAt }
    return a.episodeKey < b.episodeKey
  }

  /// Active (non-removed) entries in queue order.
  public static func sorted(_ entries: [QueueEntry]) -> [QueueEntry] {
    entries.filter { !$0.removed }.sorted(by: compare)
  }

  static func find(_ entries: [QueueEntry], _ key: EpisodeKey) -> QueueEntry? {
    entries.first { $0.episodeKey == key }
  }

  static func hasDuplicateOrOverlong(_ sortedActive: [QueueEntry]) -> Bool {
    for (i, cur) in sortedActive.enumerated() {
      if FractionalIndex.needsRebalance(cur.pos) { return true }
      if i > 0 && sortedActive[i - 1].pos >= cur.pos { return true }
    }
    return false
  }

  private static func freshKeys(_ n: Int) -> [String] {
    (try? FractionalIndex.nKeysBetween(nil, nil, n)) ?? []
  }

  /// Re-spaces active entries when a key exceeds 64 chars or two devices collided on one `pos`.
  public static func rebalanceIfNeeded(_ entries: [QueueEntry], ctx: QueueStampContext)
    -> [QueueEntry]
  {
    let active = sorted(entries)
    guard !active.isEmpty, hasDuplicateOrOverlong(active) else { return [] }
    return respace(active, ctx: ctx, special: nil)
  }

  /// Assigns fresh evenly spaced keys to `ordered`; `special` is always emitted with its key.
  private static func respace(_ ordered: [QueueEntry], ctx: QueueStampContext, special: EpisodeKey?)
    -> [QueueEntry]
  {
    let keys = freshKeys(ordered.count)
    guard keys.count == ordered.count else { return [] }
    var out: [QueueEntry] = []
    for (i, e) in ordered.enumerated() {
      if e.episodeKey == special {
        var s = e
        s.pos = keys[i]
        out.append(s)
      } else if e.pos != keys[i] {
        var m = e
        m.pos = keys[i]
        m.updatedAt = ctx.hlc.stamp(previous: e.updatedAt)
        m.deviceId = ctx.deviceId
        out.append(m)
      }
    }
    return out
  }

  static func insert(
    _ entries: [QueueEntry], item: QueueItemInput, at insertIndex: Int, ctx: QueueStampContext
  ) -> [QueueEntry] {
    let existing = find(entries, item.episodeKey)
    let others = sorted(entries.filter { $0.episodeKey != item.episodeKey })
    if others.count >= MiniPodConstants.queueMaxEntries && (existing == nil || existing!.removed) {
      return []
    }
    let idx = max(0, min(insertIndex, others.count))
    let prev = idx > 0 ? others[idx - 1] : nil
    let next = idx < others.count ? others[idx] : nil
    let updatedAt = ctx.hlc.stamp(previous: existing?.updatedAt)
    let addedAt = (existing != nil && !existing!.removed) ? existing!.addedAt : updatedAt
    let stub = item.stub ?? existing?.stub
    var upserted = QueueEntry(
      episodeKey: item.episodeKey, feedKey: item.feedKey, pos: prev?.pos ?? "a0",
      addedAt: addedAt, updatedAt: updatedAt, removed: false, deviceId: ctx.deviceId, stub: stub)

    let collided = prev != nil && next != nil && prev!.pos >= next!.pos
    var pos: String?
    if !collided { pos = try? FractionalIndex.keyBetween(prev?.pos, next?.pos) }
    if let pos, !FractionalIndex.needsRebalance(pos) {
      upserted.pos = pos
      return [upserted]
    }
    var desired = others
    desired.insert(upserted, at: idx)
    return respace(desired, ctx: ctx, special: item.episodeKey)
  }

  /// *Add to queue* (tail); idempotent when already queued.
  public static func add(_ entries: [QueueEntry], item: QueueItemInput, ctx: QueueStampContext)
    -> [QueueEntry]
  {
    if let e = find(entries, item.episodeKey), !e.removed { return [] }
    return insert(entries, item: item, at: sorted(entries).count, ctx: ctx)
  }

  /// Playing from anywhere puts the episode at the head if it is not already queued.
  public static func ensureAtHead(
    _ entries: [QueueEntry], item: QueueItemInput, ctx: QueueStampContext
  ) -> [QueueEntry] {
    if let e = find(entries, item.episodeKey), !e.removed { return [] }
    return insert(entries, item: item, at: 0, ctx: ctx)
  }

  /// *Play next*: right after the currently playing entry (else after the head).
  public static func playNext(
    _ entries: [QueueEntry], item: QueueItemInput, ctx: QueueStampContext,
    currentPlaying: EpisodeKey? = nil
  ) -> [QueueEntry] {
    let others = sorted(entries.filter { $0.episodeKey != item.episodeKey })
    if others.isEmpty { return insert(entries, item: item, at: 0, ctx: ctx) }
    if let currentPlaying, let i = others.firstIndex(where: { $0.episodeKey == currentPlaying }) {
      return insert(entries, item: item, at: i + 1, ctx: ctx)
    }
    return insert(entries, item: item, at: 1, ctx: ctx)
  }

  /// Moves an active entry before `beforeKey` (`nil` = to the end).
  public static func move(
    _ entries: [QueueEntry], episodeKey: EpisodeKey, before beforeKey: EpisodeKey?,
    ctx: QueueStampContext
  ) -> [QueueEntry] {
    if beforeKey == episodeKey { return [] }
    guard let existing = find(entries, episodeKey), !existing.removed else { return [] }
    let others = sorted(entries.filter { $0.episodeKey != episodeKey })
    var target = others.count
    if let beforeKey, let i = others.firstIndex(where: { $0.episodeKey == beforeKey }) {
      target = i
    }
    return insert(
      entries,
      item: QueueItemInput(
        episodeKey: existing.episodeKey, feedKey: existing.feedKey, stub: existing.stub),
      at: target, ctx: ctx)
  }

  /// SwiftUI `onMove` adapter: moves the active entry at `from` to destination offset `to`.
  public static func move(
    _ entries: [QueueEntry], fromOffset from: Int, toOffset to: Int, ctx: QueueStampContext
  ) -> [QueueEntry] {
    let active = sorted(entries)
    guard from >= 0, from < active.count else { return [] }
    let key = active[from].episodeKey
    var remaining = active
    remaining.remove(at: from)
    let dest = to > from ? to - 1 : to
    let before = dest < remaining.count ? remaining[dest].episodeKey : nil
    return move(entries, episodeKey: key, before: before, ctx: ctx)
  }

  /// Soft-remove (tombstone without stub).
  public static func remove(_ entries: [QueueEntry], episodeKey: EpisodeKey, ctx: QueueStampContext)
    -> QueueEntry?
  {
    guard let e = find(entries, episodeKey), !e.removed else { return nil }
    return QueueEntry(
      episodeKey: e.episodeKey, feedKey: e.feedKey, pos: e.pos, addedAt: e.addedAt,
      updatedAt: ctx.hlc.stamp(previous: e.updatedAt), removed: true, deviceId: ctx.deviceId)
  }

  public static func clear(_ entries: [QueueEntry], ctx: QueueStampContext) -> [QueueEntry] {
    sorted(entries).map {
      QueueEntry(
        episodeKey: $0.episodeKey, feedKey: $0.feedKey, pos: $0.pos, addedAt: $0.addedAt,
        updatedAt: ctx.hlc.stamp(previous: $0.updatedAt), removed: true, deviceId: ctx.deviceId)
    }
  }

  /// Next episode to auto-advance to after `finished` completes (`nil` if sleep timer expired).
  public static func nextAutoAdvance(
    _ entries: [QueueEntry], finished: EpisodeKey, sleepTimerExpired: Bool = false
  ) -> EpisodeKey? {
    if sleepTimerExpired { return nil }
    return sorted(entries.filter { $0.episodeKey != finished }).first?.episodeKey
  }

  // MARK: Sync conversion

  public static func toSync(_ e: QueueEntry) -> SyncQueueEntry {
    SyncQueueEntry(
      feedKey: e.feedKey, pos: e.pos, addedAt: e.addedAt, updatedAt: e.updatedAt,
      removed: e.removed, deviceId: e.deviceId, stub: e.removed ? nil : e.stub)
  }

  public static func fromSync(_ key: EpisodeKey, _ s: SyncQueueEntry) -> QueueEntry {
    QueueEntry(
      episodeKey: key, feedKey: s.feedKey, pos: s.pos, addedAt: s.addedAt, updatedAt: s.updatedAt,
      removed: s.removed, deviceId: s.deviceId, stub: s.stub)
  }
}

/// Completion / resume / stamping policy (mirrors `progress/ProgressRecorder.ts`).
public enum ProgressRules {
  /// `ended` OR (`duration > 0` AND `position >= duration - 1000`).
  public static func isCompleted(positionMs: Int64, durationMs: Int64?, ended: Bool = false) -> Bool
  {
    if ended { return true }
    if let d = durationMs, d > 0 { return positionMs >= d - MiniPodConstants.completionTailMs }
    return false
  }

  /// IN_PROGRESS resumes 3 s early (no rewind below 3 s); PLAYED / NEW start at 0.
  public static func resumePositionMs(_ record: ProgressRecord?) -> Int64 {
    guard let r = record, r.state == .inProgress else { return 0 }
    let pos = max(0, r.positionMs)
    return pos < MiniPodConstants.resumeRewindMs ? pos : pos - MiniPodConstants.resumeRewindMs
  }

  /// Applies completion policy + causal HLC stamping to a position save.
  public static func stampSave(
    episodeKey: EpisodeKey, feedKey: FeedKey, positionMs: Int64, durationMs: Int64?,
    state: ProgressState, previous: ProgressRecord?, ended: Bool = false,
    hlc: HybridLogicalClock, deviceId: DeviceId
  ) -> ProgressRecord {
    let duration = durationMs ?? previous?.durationMs
    let completed =
      state == .played || isCompleted(positionMs: positionMs, durationMs: duration, ended: ended)
    let updatedAt = hlc.stamp(previous: previous?.updatedAt)
    if completed {
      return ProgressRecord(
        episodeKey: episodeKey, feedKey: feedKey, positionMs: 0, durationMs: duration,
        state: .played, playedAt: updatedAt, updatedAt: updatedAt, deviceId: deviceId)
    }
    if state == .new && positionMs <= 0 {
      return ProgressRecord(
        episodeKey: episodeKey, feedKey: feedKey, positionMs: 0, durationMs: duration, state: .new,
        updatedAt: updatedAt, deviceId: deviceId)
    }
    let pos = max(0, positionMs)
    return ProgressRecord(
      episodeKey: episodeKey, feedKey: feedKey, positionMs: pos, durationMs: duration,
      state: pos > 0 ? .inProgress : state, updatedAt: updatedAt, deviceId: deviceId)
  }

  public static func stampMarkPlayed(
    episodeKey: EpisodeKey, feedKey: FeedKey, played: Bool, previous: ProgressRecord?,
    durationMs: Int64? = nil, hlc: HybridLogicalClock, deviceId: DeviceId
  ) -> ProgressRecord {
    let updatedAt = hlc.stamp(previous: previous?.updatedAt)
    let duration = durationMs ?? previous?.durationMs
    return ProgressRecord(
      episodeKey: episodeKey, feedKey: feedKey, positionMs: 0, durationMs: duration,
      state: played ? .played : .new, playedAt: played ? updatedAt : nil, updatedAt: updatedAt,
      deviceId: deviceId)
  }

  public static func toSync(_ r: ProgressRecord, identity: String?) -> SyncProgress {
    SyncProgress(
      feedKey: r.feedKey, identity: identity, positionMs: r.positionMs, durationMs: r.durationMs,
      state: r.state, playedAt: r.playedAt, updatedAt: r.updatedAt, deviceId: r.deviceId)
  }

  public static func fromSync(_ key: EpisodeKey, _ s: SyncProgress) -> ProgressRecord {
    ProgressRecord(
      episodeKey: key, feedKey: s.feedKey, positionMs: s.positionMs, durationMs: s.durationMs,
      state: s.state, playedAt: s.playedAt, updatedAt: s.updatedAt, deviceId: s.deviceId)
  }
}

/// Per-podcast speed / skip-intro / skip-outro rules and global speed clamping.
public enum PlaybackRules {
  public static func clampSpeed(_ speed: Double) -> Double {
    guard speed.isFinite else { return 1.0 }
    return min(MiniPodConstants.maxSpeed, max(MiniPodConstants.minSpeed, speed))
  }

  /// Effective speed: podcast override, else global default.
  public static func effectiveSpeed(global: Double, podcast: PodcastPlaybackSettings?) -> Double {
    clampSpeed(podcast?.customSpeed ?? global)
  }

  /// MiniPod quick-cycle: `1.0 -> 1.5 -> 0.8 -> 1.0`; off-preset speeds snap to 1.0.
  public static func cyclePreset(_ current: Double) -> Double {
    let presets = MiniPodConstants.speedPresets
    let order = [1.0, 1.5, 0.8]
    guard let i = order.firstIndex(where: { abs($0 - current) < 0.001 }) else { return 1.0 }
    let next = order[(i + 1) % order.count]
    return presets.contains(next) ? next : 1.0
  }

  /// Start position honouring skip-intro: a fresh episode starts at `skipIntro`, a resumed one at
  /// its resume point (but never inside the intro).
  public static func startPositionMs(
    resumeMs: Int64, settings: PodcastPlaybackSettings, durationMs: Int64?
  ) -> Int64 {
    let intro = Int64(max(0, settings.skipIntroSeconds)) * 1000
    var start = max(resumeMs, intro)
    if let d = durationMs, d > 0, start >= d - MiniPodConstants.completionTailMs {
      start = resumeMs < d ? resumeMs : 0
    }
    return start
  }

  /// Whether playback reached the skip-outro zone (treated as episode end).
  public static func shouldSkipOutro(
    positionMs: Int64, durationMs: Int64?, settings: PodcastPlaybackSettings
  ) -> Bool {
    guard settings.skipOutroSeconds > 0, let d = durationMs, d > 0 else { return false }
    let outro = Int64(settings.skipOutroSeconds) * 1000
    guard outro < d else { return false }
    return positionMs >= d - outro
  }

  /// Clamped seek target for skip forward/back.
  public static func skip(positionMs: Int64, byMs delta: Int64, durationMs: Int64?) -> Int64 {
    var target = max(0, positionMs + delta)
    if let d = durationMs, d > 0 { target = min(target, d) }
    return target
  }
}

/// Sleep timer state machine (15/30/45/60 min, custom minutes, end of episode / chapter).
public struct SleepTimerModel: Equatable, Sendable {
  public enum Mode: Equatable, Sendable {
    case off
    case minutes(Int)
    case endOfEpisode
    case endOfChapter
  }

  public static let presetMinutes = [15, 30, 45, 60]

  public private(set) var mode: Mode = .off
  public private(set) var deadlineMs: EpochMs?

  public init() {}

  public mutating func set(_ mode: Mode, nowMs: EpochMs) {
    self.mode = mode
    if case .minutes(let m) = mode {
      deadlineMs = nowMs + Int64(m) * 60_000
    } else {
      deadlineMs = nil
    }
  }

  public mutating func cancel() {
    mode = .off
    deadlineMs = nil
  }

  /// Extends a running minutes timer (shake-to-extend / "+5 min").
  public mutating func extend(byMinutes m: Int, nowMs: EpochMs) {
    if let d = deadlineMs {
      deadlineMs = max(d, nowMs) + Int64(m) * 60_000
    } else {
      set(.minutes(m), nowMs: nowMs)
    }
  }

  public func remainingMs(nowMs: EpochMs) -> Int64? {
    deadlineMs.map { max(0, $0 - nowMs) }
  }

  /// Whether the timer fired on this tick. `episodeEnded` / `chapterEnded` report boundaries.
  public func isExpired(nowMs: EpochMs, episodeEnded: Bool = false, chapterEnded: Bool = false)
    -> Bool
  {
    switch mode {
    case .off: return false
    case .minutes: return (deadlineMs ?? .max) <= nowMs
    case .endOfEpisode: return episodeEnded
    case .endOfChapter: return chapterEnded || episodeEnded
    }
  }
}
