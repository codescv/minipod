import Foundation

/// Local MiniPod replica: the catalog (podcasts + episodes, not synced) plus the CRDT state
/// (subscriptions / queue / progress maps, synced via `SyncDocument`). All mutations stamp the
/// HLC so they merge deterministically with Android / PC / other iOS devices.
///
/// Not thread-safe; the app drives it from the main actor.
public final class MiniPodLibrary {
  public let deviceId: DeviceId
  public let clock: HybridLogicalClock
  public private(set) var replica: SyncDocument
  public private(set) var podcasts: [FeedKey: Podcast]
  public private(set) var episodes: [EpisodeKey: Episode]
  /// Episodes older than or equal to this pubDate are hidden from the Inbox ("Mark all played").
  public var inboxClearedCutoffMs: EpochMs
  public var globalSpeed: Double

  public init(
    deviceId: DeviceId, clock: HybridLogicalClock, replica: SyncDocument? = nil,
    podcasts: [FeedKey: Podcast] = [:], episodes: [EpisodeKey: Episode] = [:],
    inboxClearedCutoffMs: EpochMs = 0, globalSpeed: Double = 1.0
  ) {
    self.deviceId = deviceId
    self.clock = clock
    self.replica = replica ?? SyncDocument.empty(deviceId: deviceId)
    self.podcasts = podcasts
    self.episodes = episodes
    self.inboxClearedCutoffMs = inboxClearedCutoffMs
    self.globalSpeed = globalSpeed
    clock.observe(self.replica.hlcMax)
  }

  private var ctx: QueueStampContext { QueueStampContext(hlc: clock, deviceId: deviceId) }

  // MARK: Derived views

  public var subscribedPodcasts: [Podcast] {
    podcasts.values.filter(\.subscribed).sorted {
      $0.title.localizedCaseInsensitiveCompare($1.title) == .orderedAscending
    }
  }

  public var queueEntries: [QueueEntry] {
    replica.queue.items.map { QueueOps.fromSync($0.key, $0.value) }
  }

  /// Active queue in order, joined with episodes (materialising stubs when the feed is unknown).
  public var queue: [Episode] {
    QueueOps.sorted(queueEntries).compactMap { entry in
      if let e = episodes[entry.episodeKey] { return e }
      if let stub = entry.stub {
        return Episode(stub: stub, episodeKey: entry.episodeKey, feedKey: entry.feedKey)
      }
      return nil
    }
  }

  public func isQueued(_ key: EpisodeKey) -> Bool {
    replica.queue.items[key].map { !$0.removed } ?? false
  }

  public func progress(_ key: EpisodeKey) -> ProgressRecord? {
    replica.progress.items[key].map { ProgressRules.fromSync(key, $0) }
  }

  public func episodes(of feedKey: FeedKey) -> [Episode] {
    episodes.values.filter { $0.feedKey == feedKey }.sorted {
      ($0.pubDate ?? 0, $0.episodeKey) > ($1.pubDate ?? 0, $1.episodeKey)
    }
  }

  /// MiniPod "Latest episodes" Inbox: subscribed, newest first, excluding PLAYED, started
  /// (IN_PROGRESS / position > 0), queued, currently playing, and anything at/below the cutoff.
  public func inbox(currentlyPlaying: EpisodeKey? = nil, limit: Int = 200) -> [Episode] {
    let subscribed = Set(podcasts.values.filter(\.subscribed).map(\.feedKey))
    return episodes.values.filter { e in
      guard subscribed.contains(e.feedKey), e.enclosureUrl != nil else { return false }
      if e.episodeKey == currentlyPlaying || isQueued(e.episodeKey) { return false }
      if let p = progress(e.episodeKey), p.state != .new || p.positionMs > 0 { return false }
      return (e.pubDate ?? 0) > inboxClearedCutoffMs
    }
    .sorted { ($0.pubDate ?? 0, $0.episodeKey) > ($1.pubDate ?? 0, $1.episodeKey) }
    .prefix(limit).map { $0 }
  }

  /// Playback history: most recently finished or touched episodes.
  public func history(limit: Int = 100) -> [(Episode, ProgressRecord)] {
    replica.progress.items.compactMap { key, sp -> (Episode, ProgressRecord)? in
      guard sp.state != .new, let e = episodes[key] else { return nil }
      return (e, ProgressRules.fromSync(key, sp))
    }
    .sorted { ($0.1.playedAt ?? $0.1.updatedAt) > ($1.1.playedAt ?? $1.1.updatedAt) }
    .prefix(limit).map { $0 }
  }

  public func effectiveSpeed(for feedKey: FeedKey?) -> Double {
    PlaybackRules.effectiveSpeed(
      global: globalSpeed, podcast: feedKey.flatMap { podcasts[$0]?.settings })
  }

  // MARK: Catalog

  /// Inserts / refreshes a feed's catalog rows from a parse. Returns new episode keys.
  @discardableResult
  public func ingest(feedUrl: String, parsed: ParsedFeed, nowMs: EpochMs, subscribe: Bool? = nil)
    throws -> [EpisodeKey]
  {
    let key = try MiniPodIdentity.feedKey(feedUrl)
    var podcast =
      podcasts[key] ?? Podcast(feedKey: key, url: feedUrl, title: parsed.title, subscribed: false)
    podcast.title = parsed.title.isEmpty ? podcast.title : parsed.title
    podcast.author = parsed.author ?? podcast.author
    podcast.descriptionHTML = parsed.descriptionHTML ?? podcast.descriptionHTML
    podcast.imageUrl = parsed.imageUrl ?? podcast.imageUrl
    podcast.link = parsed.link ?? podcast.link
    podcast.funding = parsed.funding.isEmpty ? podcast.funding : parsed.funding
    podcast.lastRefreshedAt = nowMs
    if let subscribe { podcast.subscribed = subscribe }
    podcasts[key] = podcast

    var newKeys: [EpisodeKey] = []
    for pe in parsed.episodes {
      let ep = Episode(
        parsed: pe, feedKey: key, feedTitle: podcast.title, feedImageUrl: podcast.imageUrl)
      if episodes[ep.episodeKey] == nil { newKeys.append(ep.episodeKey) }
      var merged = ep
      if let old = episodes[ep.episodeKey], merged.chapters.isEmpty {
        merged.chapters = old.chapters
      }
      episodes[ep.episodeKey] = merged
    }
    if let subscribe, subscribe { try setSubscribed(feedKey: key, subscribed: true) }
    return newKeys
  }

  /// Subscribes (adding to the CRDT LWW-element set) or unsubscribes (tombstone).
  public func setSubscribed(feedKey: FeedKey, subscribed: Bool) throws {
    guard var podcast = podcasts[feedKey] else {
      throw MiniPodError(.notFound, "Unknown feed \(feedKey)")
    }
    podcast.subscribed = subscribed
    podcasts[feedKey] = podcast
    let previous = replica.subscriptions.items[feedKey]
    if let previous, previous.deleted == !subscribed, previous.title == podcast.title,
      previous.url == podcast.url
    {
      return
    }
    replica.subscriptions.items[feedKey] = SyncSubscription(
      url: podcast.url, movedTo: previous?.movedTo, title: podcast.title,
      imageUrl: podcast.imageUrl, hasCredentials: previous?.hasCredentials,
      updatedAt: clock.stamp(previous: previous?.updatedAt), deleted: !subscribed,
      deviceId: deviceId)
    bumpHlcMax()
  }

  /// Records a permanent redirect / `itunes:new-feed-url`: the old key is tombstoned with
  /// `movedTo` and the new URL subscribed, so other devices follow the move.
  public func moveFeed(from oldKey: FeedKey, to newUrl: String) throws {
    guard let old = podcasts[oldKey] else { return }
    let newKey = try MiniPodIdentity.feedKey(newUrl)
    guard newKey != oldKey else { return }
    var moved = old
    moved.feedKey = newKey
    moved.url = newUrl
    podcasts[newKey] = moved
    podcasts[oldKey]?.subscribed = false
    let prev = replica.subscriptions.items[oldKey]
    replica.subscriptions.items[oldKey] = SyncSubscription(
      url: old.url, movedTo: newUrl, title: old.title, imageUrl: old.imageUrl,
      updatedAt: clock.stamp(previous: prev?.updatedAt), deleted: true, deviceId: deviceId)
    if old.subscribed { try setSubscribed(feedKey: newKey, subscribed: true) }
  }

  public func updateSettings(feedKey: FeedKey, _ settings: PodcastPlaybackSettings) {
    podcasts[feedKey]?.settings = settings
  }

  public func setChapters(_ chapters: [Chapter], for key: EpisodeKey) {
    episodes[key]?.chapters = chapters
  }

  // MARK: Queue

  private func upsertQueue(_ changed: [QueueEntry]) {
    for e in changed { replica.queue.items[e.episodeKey] = QueueOps.toSync(e) }
    let rebalanced = QueueOps.rebalanceIfNeeded(queueEntries, ctx: ctx)
    for e in rebalanced { replica.queue.items[e.episodeKey] = QueueOps.toSync(e) }
    bumpHlcMax()
  }

  private func item(for episode: Episode) -> QueueItemInput {
    let feedUrl =
      podcasts[episode.feedKey]?.url ?? replica.queue.items[episode.episodeKey]?.stub?.feedUrl ?? ""
    return QueueItemInput(
      episodeKey: episode.episodeKey, feedKey: episode.feedKey,
      stub: QueueStub(episode: episode, feedUrl: feedUrl))
  }

  private func remember(_ episode: Episode) {
    if episodes[episode.episodeKey] == nil { episodes[episode.episodeKey] = episode }
  }

  public func addToQueue(_ episode: Episode) {
    remember(episode)
    upsertQueue(QueueOps.add(queueEntries, item: item(for: episode), ctx: ctx))
  }

  public func playNext(_ episode: Episode, currentlyPlaying: EpisodeKey?) {
    remember(episode)
    upsertQueue(
      QueueOps.playNext(
        queueEntries, item: item(for: episode), ctx: ctx, currentPlaying: currentlyPlaying))
  }

  public func ensureAtHead(_ episode: Episode) {
    remember(episode)
    upsertQueue(QueueOps.ensureAtHead(queueEntries, item: item(for: episode), ctx: ctx))
  }

  public func moveQueue(fromOffset: Int, toOffset: Int) {
    upsertQueue(QueueOps.move(queueEntries, fromOffset: fromOffset, toOffset: toOffset, ctx: ctx))
  }

  public func moveQueue(_ key: EpisodeKey, before: EpisodeKey?) {
    upsertQueue(QueueOps.move(queueEntries, episodeKey: key, before: before, ctx: ctx))
  }

  public func removeFromQueue(_ key: EpisodeKey) {
    if let t = QueueOps.remove(queueEntries, episodeKey: key, ctx: ctx) { upsertQueue([t]) }
  }

  public func clearQueue() {
    upsertQueue(QueueOps.clear(queueEntries, ctx: ctx))
  }

  // MARK: Progress

  @discardableResult
  public func saveProgress(
    episodeKey: EpisodeKey, positionMs: Int64, durationMs: Int64?, ended: Bool = false,
    autoRemoveFromQueue: Bool = true
  ) -> ProgressRecord? {
    guard let feedKey = episodes[episodeKey]?.feedKey ?? replica.queue.items[episodeKey]?.feedKey
    else { return nil }
    let prev = progress(episodeKey)
    let state: ProgressState = positionMs > 0 ? .inProgress : (prev?.state ?? .new)
    let record = ProgressRules.stampSave(
      episodeKey: episodeKey, feedKey: feedKey, positionMs: positionMs, durationMs: durationMs,
      state: state == .played ? .inProgress : state, previous: prev, ended: ended, hlc: clock,
      deviceId: deviceId)
    replica.progress.items[episodeKey] = ProgressRules.toSync(
      record, identity: episodes[episodeKey]?.identity)
    if record.state == .played && autoRemoveFromQueue { removeFromQueue(episodeKey) }
    bumpHlcMax()
    return record
  }

  public func markPlayed(_ episodeKey: EpisodeKey, played: Bool, autoRemoveFromQueue: Bool = true) {
    guard let feedKey = episodes[episodeKey]?.feedKey ?? replica.queue.items[episodeKey]?.feedKey
    else { return }
    let record = ProgressRules.stampMarkPlayed(
      episodeKey: episodeKey, feedKey: feedKey, played: played, previous: progress(episodeKey),
      durationMs: episodes[episodeKey]?.durationMs, hlc: clock, deviceId: deviceId)
    replica.progress.items[episodeKey] = ProgressRules.toSync(
      record, identity: episodes[episodeKey]?.identity)
    if played && autoRemoveFromQueue { removeFromQueue(episodeKey) }
    bumpHlcMax()
  }

  /// Marks every Inbox item played and stamps the cutoff so only newer episodes appear.
  public func markInboxPlayed(nowMs: EpochMs, currentlyPlaying: EpisodeKey? = nil) {
    let items = inbox(currentlyPlaying: currentlyPlaying, limit: .max)
    for e in items { markPlayed(e.episodeKey, played: true, autoRemoveFromQueue: false) }
    let newest = items.compactMap(\.pubDate).max() ?? nowMs
    inboxClearedCutoffMs = max(inboxClearedCutoffMs, newest)
  }

  // MARK: Sync

  private func bumpHlcMax() {
    replica.hlcMax = max(replica.hlcMax, replica.entityHlcMax)
  }

  /// Merges a (remote or merged) document into the replica and reconciles the catalog:
  /// remote subscriptions materialise placeholder podcasts (to be refreshed), remote
  /// unsubscribes hide them, and queue stubs materialise placeholder episodes.
  /// Returns feed URLs that need a refresh because they are new to this device.
  @discardableResult
  public func applySynced(_ doc: SyncDocument) -> [String] {
    clock.observe(doc.hlcMax)
    replica = SyncMerge.merge(replica, doc)
    var needsRefresh: [String] = []
    for (key, sub) in replica.subscriptions.items {
      if var p = podcasts[key] {
        if p.subscribed == sub.deleted {
          p.subscribed = !sub.deleted
          podcasts[key] = p
        }
      } else if !sub.deleted {
        podcasts[key] = Podcast(
          feedKey: key, url: sub.url, title: sub.title ?? sub.url, imageUrl: sub.imageUrl,
          subscribed: true)
        needsRefresh.append(sub.url)
      }
      if sub.deleted, let moved = sub.movedTo, !moved.isEmpty,
        let movedKey = try? MiniPodIdentity.feedKey(moved), podcasts[movedKey] == nil,
        replica.subscriptions.items[movedKey]?.deleted != true
      {
        needsRefresh.append(moved)
      }
    }
    for (key, q) in replica.queue.items where !q.removed && episodes[key] == nil {
      if let stub = q.stub {
        episodes[key] = Episode(stub: stub, episodeKey: key, feedKey: q.feedKey)
      }
    }
    return needsRefresh
  }

  /// Replaces the replica outright (restore from local persistence).
  public func restoreReplica(_ doc: SyncDocument) {
    replica = doc
    clock.observe(doc.hlcMax)
  }

  public func restoreCatalog(podcasts: [FeedKey: Podcast], episodes: [EpisodeKey: Episode]) {
    self.podcasts = podcasts
    self.episodes = episodes
  }

  /// OPML export of current subscriptions.
  public func exportOPML(nowMs: EpochMs) -> String {
    OPML.export(
      subscribedPodcasts.map { OpmlOutline(title: $0.title, xmlUrl: $0.url, htmlUrl: $0.link) },
      dateCreated: nowMs)
  }
}
