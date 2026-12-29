import Foundation

/// Hybrid Logical Clock (MiniPod ARCHITECTURE.md §7.3).
///
/// - `now()` advances monotonically: `max(wallMs, hlc + 1)`.
/// - `observe(remoteHlcMax)` fast-forwards from remote documents, capped at `wall + 5 min` so a
///   badly skewed remote clock cannot permanently poison the local clock.
/// - `stamp(previous)` stamps an entity write with `max(now(), previous + 1)` so a causal edit of
///   an entity always beats its previous version regardless of clock skew.
public final class HybridLogicalClock: @unchecked Sendable {
  private let lock = NSLock()
  private var hlc: HlcMs
  private let wallNow: @Sendable () -> EpochMs

  public static let systemWallClock: @Sendable () -> EpochMs = {
    EpochMs((Date().timeIntervalSince1970 * 1000).rounded(.down))
  }

  public init(initial: HlcMs = 0, wallNow: @escaping @Sendable () -> EpochMs = systemWallClock) {
    self.hlc = max(0, initial)
    self.wallNow = wallNow
  }

  public var current: HlcMs {
    lock.lock()
    defer { lock.unlock() }
    return hlc
  }

  @discardableResult
  public func now() -> HlcMs {
    lock.lock()
    defer { lock.unlock() }
    hlc = max(wallNow(), hlc + 1)
    return hlc
  }

  @discardableResult
  public func observe(_ remoteHlcMax: HlcMs) -> HlcMs {
    lock.lock()
    defer { lock.unlock() }
    guard remoteHlcMax > 0 else { return hlc }
    let bounded = min(remoteHlcMax, wallNow() + MiniPodConstants.hlcMaxForwardSkewMs)
    hlc = max(hlc, bounded)
    return hlc
  }

  public func stamp(previous: HlcMs? = nil) -> HlcMs {
    let tick = now()
    return max(tick, (previous ?? 0) + 1)
  }
}

// MARK: - Sync document schema (`minipod-sync`, schemaVersion 1)

public enum SyncSchema {
  public static let id = "minipod-sync"
  public static let version = 1
  public static let fileName = "minipod-sync-v1.json"
}

public struct SyncDevice: Sendable, Equatable, Hashable {
  public var name: String
  public var app: String
  public var lastSeenAt: EpochMs

  public init(name: String, app: String, lastSeenAt: EpochMs) {
    self.name = name
    self.app = app
    self.lastSeenAt = lastSeenAt
  }
}

/// Subscription element of the LWW-element set (tombstoned via `deleted`).
public struct SyncSubscription: Sendable, Equatable, Hashable {
  public var url: String
  public var movedTo: String?
  public var title: String?
  public var imageUrl: String?
  public var hasCredentials: Bool?
  public var updatedAt: HlcMs
  public var deleted: Bool
  public var deviceId: DeviceId

  public init(
    url: String, movedTo: String? = nil, title: String? = nil, imageUrl: String? = nil,
    hasCredentials: Bool? = nil, updatedAt: HlcMs, deleted: Bool, deviceId: DeviceId
  ) {
    self.url = url
    self.movedTo = movedTo
    self.title = title
    self.imageUrl = imageUrl
    self.hasCredentials = hasCredentials
    self.updatedAt = updatedAt
    self.deleted = deleted
    self.deviceId = deviceId
  }
}

/// Queue membership + fractional-index position register (tombstoned via `removed`).
public struct SyncQueueEntry: Sendable, Equatable, Hashable {
  public var feedKey: FeedKey
  public var pos: String
  public var addedAt: HlcMs
  public var updatedAt: HlcMs
  public var removed: Bool
  public var deviceId: DeviceId
  /// Present iff `removed == false`.
  public var stub: QueueStub?

  public init(
    feedKey: FeedKey, pos: String, addedAt: HlcMs, updatedAt: HlcMs, removed: Bool,
    deviceId: DeviceId, stub: QueueStub? = nil
  ) {
    self.feedKey = feedKey
    self.pos = pos
    self.addedAt = addedAt
    self.updatedAt = updatedAt
    self.removed = removed
    self.deviceId = deviceId
    self.stub = stub
  }
}

/// Episode progress LWW register.
public struct SyncProgress: Sendable, Equatable, Hashable {
  public var feedKey: FeedKey
  public var identity: String?
  public var positionMs: Int64
  public var durationMs: Int64?
  public var state: ProgressState
  public var playedAt: HlcMs?
  public var updatedAt: HlcMs
  public var deviceId: DeviceId

  public init(
    feedKey: FeedKey, identity: String? = nil, positionMs: Int64, durationMs: Int64? = nil,
    state: ProgressState, playedAt: HlcMs? = nil, updatedAt: HlcMs, deviceId: DeviceId
  ) {
    self.feedKey = feedKey
    self.identity = identity
    self.positionMs = positionMs
    self.durationMs = durationMs
    self.state = state
    self.playedAt = playedAt
    self.updatedAt = updatedAt
    self.deviceId = deviceId
  }
}

/// A keyed map with its monotone tombstone / eviction floor (§7.5, §7.7).
public struct SyncMap<T: Sendable & Equatable & Hashable>: Sendable, Equatable {
  public var floor: HlcMs
  public var items: [String: T]

  public init(floor: HlcMs = 0, items: [String: T] = [:]) {
    self.floor = floor
    self.items = items
  }
}

public struct SyncDocument: Sendable, Equatable {
  public var schema: String
  public var schemaVersion: Int
  public var rev: Int64
  public var writtenAt: EpochMs
  public var writtenBy: DeviceId
  public var hlcMax: HlcMs
  public var devices: [DeviceId: SyncDevice]
  public var subscriptions: SyncMap<SyncSubscription>
  public var queue: SyncMap<SyncQueueEntry>
  public var progress: SyncMap<SyncProgress>

  public init(
    schema: String = SyncSchema.id, schemaVersion: Int = SyncSchema.version, rev: Int64 = 0,
    writtenAt: EpochMs = 0, writtenBy: DeviceId = "d_00000000000000000000000000000000",
    hlcMax: HlcMs = 0, devices: [DeviceId: SyncDevice] = [:],
    subscriptions: SyncMap<SyncSubscription> = SyncMap(),
    queue: SyncMap<SyncQueueEntry> = SyncMap(), progress: SyncMap<SyncProgress> = SyncMap()
  ) {
    self.schema = schema
    self.schemaVersion = schemaVersion
    self.rev = rev
    self.writtenAt = writtenAt
    self.writtenBy = writtenBy
    self.hlcMax = hlcMax
    self.devices = devices
    self.subscriptions = subscriptions
    self.queue = queue
    self.progress = progress
  }

  public static func empty(deviceId: DeviceId = "d_00000000000000000000000000000000")
    -> SyncDocument
  {
    SyncDocument(writtenBy: deviceId)
  }

  /// Largest HLC across all entity records and floors.
  public var entityHlcMax: HlcMs {
    var m = max(subscriptions.floor, queue.floor, progress.floor, 0)
    for s in subscriptions.items.values { m = max(m, s.updatedAt) }
    for q in queue.items.values { m = max(m, q.updatedAt, q.addedAt) }
    for p in progress.items.values { m = max(m, p.updatedAt, p.playedAt ?? 0) }
    return m
  }

  /// Structural equality over entity maps only (ignores envelope + devices, §9.1).
  public func entityMapsEqual(_ other: SyncDocument) -> Bool {
    subscriptions == other.subscriptions && queue == other.queue && progress == other.progress
  }
}

// MARK: - JSON codec (wire-compatible with `schema.ts`)

public enum SyncCodec {
  private static func int64(_ any: Any?, _ field: String) throws -> Int64 {
    if let n = any as? NSNumber, CFGetTypeID(n as CFTypeRef) != CFBooleanGetTypeID() {
      let d = n.doubleValue
      guard d.isFinite, d >= 0, let v = SafeTime.int64(d.rounded(.towardZero)) else {
        throw MiniPodError(.syncSchema, "Field \"\(field)\" must be a non-negative number")
      }
      return v
    }
    throw MiniPodError(.syncSchema, "Field \"\(field)\" must be a number")
  }

  private static func optInt64(_ any: Any?, _ field: String) throws -> Int64? {
    if any == nil || any is NSNull { return nil }
    return try int64(any, field)
  }

  private static func string(_ any: Any?, _ field: String) throws -> String {
    guard let s = any as? String else {
      throw MiniPodError(.syncSchema, "Field \"\(field)\" must be a string")
    }
    return s
  }

  private static func optString(_ any: Any?) -> String? {
    any as? String
  }

  private static func bool(_ any: Any?, _ field: String) throws -> Bool {
    if let n = any as? NSNumber, CFGetTypeID(n as CFTypeRef) == CFBooleanGetTypeID() {
      return n.boolValue
    }
    if let b = any as? Bool { return b }
    throw MiniPodError(.syncSchema, "Field \"\(field)\" must be a boolean")
  }

  private static func map<T: Sendable & Equatable & Hashable>(
    _ any: Any?, _ field: String, _ parseItem: ([String: Any], String) throws -> T
  ) throws -> SyncMap<T> {
    guard let obj = any as? [String: Any] else {
      throw MiniPodError(.syncSchema, "Field \"\(field)\" must be an object")
    }
    let floor = try int64(obj["floor"] ?? 0, "\(field).floor")
    guard let rawItems = obj["items"] as? [String: Any] else {
      throw MiniPodError(.syncSchema, "Field \"\(field).items\" must be an object")
    }
    var items: [String: T] = [:]
    for (key, value) in rawItems {
      guard let rec = value as? [String: Any] else {
        throw MiniPodError(.syncSchema, "\(field).items.\(key) must be an object")
      }
      items[key] = try parseItem(rec, "\(field).items.\(key)")
    }
    return SyncMap(floor: floor, items: items)
  }

  static func parseStub(_ any: Any?) -> QueueStub? {
    guard let o = any as? [String: Any], let identity = o["identity"] as? String,
      let title = o["title"] as? String, let feedUrl = o["feedUrl"] as? String
    else { return nil }
    func i(_ k: String) -> Int64? { (o[k] as? NSNumber).flatMap { SafeTime.int64($0.doubleValue) } }
    return QueueStub(
      identity: identity, title: title, feedTitle: o["feedTitle"] as? String, feedUrl: feedUrl,
      enclosureUrl: o["enclosureUrl"] as? String, enclosureMime: o["enclosureMime"] as? String,
      durationMs: i("durationMs"), imageUrl: o["imageUrl"] as? String, pubDate: i("pubDate"))
  }

  /// `true` for empty or whitespace-only files.
  public static func isBlank(_ data: Data) -> Bool {
    data.allSatisfy { $0 == 0x20 || $0 == 0x0A || $0 == 0x0D || $0 == 0x09 }
  }

  /// Parses and validates a sync document; rejects unknown schemas and newer schema versions.
  public static func decode(_ data: Data) throws -> SyncDocument {
    let raw: Any
    do {
      raw = try JSONSerialization.jsonObject(with: data)
    } catch {
      throw MiniPodError(.syncSchema, "Sync file is not valid JSON")
    }
    guard let root = raw as? [String: Any] else {
      throw MiniPodError(.syncSchema, "Sync file root must be a JSON object")
    }
    guard (root["schema"] as? String) == SyncSchema.id else {
      throw MiniPodError(
        .syncSchema, "Unexpected sync schema \"\(String(describing: root["schema"] ?? "nil"))\"")
    }
    let version = Int(try int64(root["schemaVersion"], "schemaVersion"))
    guard version >= 1 else { throw MiniPodError(.syncSchema, "Invalid sync schemaVersion") }
    guard version <= SyncSchema.version else {
      throw MiniPodError(
        .syncSchema,
        "Sync file requires schemaVersion \(version) (this app supports up to \(SyncSchema.version)). Please update MiniPod."
      )
    }
    var devices: [DeviceId: SyncDevice] = [:]
    if let rawDevices = root["devices"] as? [String: Any] {
      for (id, value) in rawDevices {
        guard let d = value as? [String: Any] else { continue }
        devices[id] = SyncDevice(
          name: (d["name"] as? String) ?? "", app: (d["app"] as? String) ?? "",
          lastSeenAt: try int64(d["lastSeenAt"] ?? 0, "devices.\(id).lastSeenAt"))
      }
    }
    let subscriptions = try map(root["subscriptions"], "subscriptions") { o, f in
      SyncSubscription(
        url: try string(o["url"], "\(f).url"), movedTo: optString(o["movedTo"]),
        title: optString(o["title"]), imageUrl: optString(o["imageUrl"]),
        hasCredentials: o["hasCredentials"] as? Bool,
        updatedAt: try int64(o["updatedAt"], "\(f).updatedAt"),
        deleted: try bool(o["deleted"], "\(f).deleted"),
        deviceId: try string(o["deviceId"], "\(f).deviceId"))
    }
    let queue = try map(root["queue"], "queue") { o, f in
      let removed = try bool(o["removed"], "\(f).removed")
      return SyncQueueEntry(
        feedKey: try string(o["feedKey"], "\(f).feedKey"), pos: try string(o["pos"], "\(f).pos"),
        addedAt: try int64(o["addedAt"], "\(f).addedAt"),
        updatedAt: try int64(o["updatedAt"], "\(f).updatedAt"), removed: removed,
        deviceId: try string(o["deviceId"], "\(f).deviceId"),
        stub: removed ? nil : parseStub(o["stub"]))
    }
    let progress = try map(root["progress"], "progress") { o, f in
      guard let state = ProgressState(rawValue: try string(o["state"], "\(f).state")) else {
        throw MiniPodError(.syncSchema, "\(f).state is invalid")
      }
      return SyncProgress(
        feedKey: try string(o["feedKey"], "\(f).feedKey"), identity: optString(o["identity"]),
        positionMs: try int64(o["positionMs"], "\(f).positionMs"),
        durationMs: try optInt64(o["durationMs"], "\(f).durationMs"), state: state,
        playedAt: try optInt64(o["playedAt"], "\(f).playedAt"),
        updatedAt: try int64(o["updatedAt"], "\(f).updatedAt"),
        deviceId: try string(o["deviceId"], "\(f).deviceId"))
    }
    return SyncDocument(
      schema: SyncSchema.id, schemaVersion: version, rev: try int64(root["rev"] ?? 0, "rev"),
      writtenAt: try int64(root["writtenAt"] ?? 0, "writtenAt"),
      writtenBy: (root["writtenBy"] as? String) ?? "",
      hlcMax: try int64(root["hlcMax"] ?? 0, "hlcMax"), devices: devices,
      subscriptions: subscriptions, queue: queue, progress: progress)
  }

  static func stubObject(_ s: QueueStub) -> [String: Any] {
    var o: [String: Any] = ["identity": s.identity, "title": s.title, "feedUrl": s.feedUrl]
    if let v = s.feedTitle { o["feedTitle"] = v }
    if let v = s.enclosureUrl { o["enclosureUrl"] = v }
    if let v = s.enclosureMime { o["enclosureMime"] = v }
    if let v = s.durationMs { o["durationMs"] = v }
    if let v = s.imageUrl { o["imageUrl"] = v }
    if let v = s.pubDate { o["pubDate"] = v }
    return o
  }

  static func object(_ s: SyncSubscription) -> [String: Any] {
    var o: [String: Any] = [
      "url": s.url, "updatedAt": s.updatedAt, "deleted": s.deleted, "deviceId": s.deviceId,
    ]
    if let v = s.movedTo { o["movedTo"] = v }
    if let v = s.title { o["title"] = v }
    if let v = s.imageUrl { o["imageUrl"] = v }
    if let v = s.hasCredentials { o["hasCredentials"] = v }
    return o
  }

  static func object(_ q: SyncQueueEntry) -> [String: Any] {
    var o: [String: Any] = [
      "feedKey": q.feedKey, "pos": q.pos, "addedAt": q.addedAt, "updatedAt": q.updatedAt,
      "removed": q.removed, "deviceId": q.deviceId,
    ]
    if !q.removed, let stub = q.stub { o["stub"] = stubObject(stub) }
    return o
  }

  static func object(_ p: SyncProgress) -> [String: Any] {
    var o: [String: Any] = [
      "feedKey": p.feedKey, "positionMs": p.positionMs, "state": p.state.rawValue,
      "updatedAt": p.updatedAt, "deviceId": p.deviceId,
    ]
    if let v = p.identity { o["identity"] = v }
    if let v = p.durationMs { o["durationMs"] = v }
    if let v = p.playedAt { o["playedAt"] = v }
    return o
  }

  /// Canonical, deterministically ordered (sorted keys) UTF-8 JSON with trailing newline.
  public static func encode(_ doc: SyncDocument) -> Data {
    var devices: [String: Any] = [:]
    for (id, d) in doc.devices {
      devices[id] = ["name": d.name, "app": d.app, "lastSeenAt": d.lastSeenAt] as [String: Any]
    }
    let root: [String: Any] = [
      "schema": doc.schema,
      "schemaVersion": doc.schemaVersion,
      "rev": doc.rev,
      "writtenAt": doc.writtenAt,
      "writtenBy": doc.writtenBy,
      "hlcMax": doc.hlcMax,
      "devices": devices,
      "subscriptions": [
        "floor": doc.subscriptions.floor,
        "items": doc.subscriptions.items.mapValues { object($0) },
      ] as [String: Any],
      "queue": [
        "floor": doc.queue.floor, "items": doc.queue.items.mapValues { object($0) },
      ] as [String: Any],
      "progress": [
        "floor": doc.progress.floor, "items": doc.progress.items.mapValues { object($0) },
      ] as [String: Any],
    ]
    var data =
      (try? JSONSerialization.data(
        withJSONObject: root, options: [.prettyPrinted, .sortedKeys, .withoutEscapingSlashes]))
      ?? Data()
    data.append(0x0A)
    return data
  }

  /// Deterministic string form used for final lexicographic tie-breaks.
  static func canonicalString(_ object: [String: Any]) -> String {
    let data =
      (try? JSONSerialization.data(
        withJSONObject: object, options: [.sortedKeys, .withoutEscapingSlashes])) ?? Data()
    return String(decoding: data, as: UTF8.self)
  }
}
