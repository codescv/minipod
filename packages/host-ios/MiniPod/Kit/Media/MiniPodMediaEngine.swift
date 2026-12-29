import AVFoundation
import Foundation
import MediaPlayer
import UIKit
// iOS port of the Android `MiniPod` plugin's `media*` methods (`PlaybackService`,
// `PlaybackResumption`, `LockScreenControls`): one `AVPlayer` drives the episode handed over by the
// shared TypeScript `NativeAudioEngine`, keeps playing (and auto-advancing through the native queue)
// while the `WKWebView` is suspended, and journals progress in `UserDefaults` so the WebView can
// reconcile it later (`mediaReadJournal` / `mediaClearJournal`).

// MARK: - JSON helpers

/// Lenient number / string accessors mirroring `org.json` `optLong` / `optDouble` / `optString`.
enum MiniPodJSON {
  static func double(_ value: Any?) -> Double? {
    switch value {
    case let n as NSNumber:
      let d = n.doubleValue
      return d.isFinite ? d : nil
    case let s as String:
      guard let d = Double(s.trimmingCharacters(in: .whitespaces)), d.isFinite else { return nil }
      return d
    default:
      return nil
    }
  }

  static func int(_ value: Any?) -> Int? {
    guard let d = double(value) else { return nil }
    if d >= Double(Int.max) { return Int.max }
    if d <= Double(Int.min) { return Int.min }
    return Int(d)
  }

  static func bool(_ value: Any?) -> Bool? {
    switch value {
    case let b as Bool: return b
    case let n as NSNumber: return n.boolValue
    case let s as String: return s == "true" ? true : (s == "false" ? false : nil)
    default: return nil
    }
  }

  /// Non-null string (`NSNull` / missing → `nil`).
  static func string(_ value: Any?) -> String? {
    switch value {
    case let s as String: return s
    case let n as NSNumber: return n.stringValue
    default: return nil
    }
  }

  static func object(_ value: Any?) -> [String: Any]? { value as? [String: Any] }

  static func parse(_ json: String?) -> Any? {
    guard let json, !json.isEmpty, let data = json.data(using: .utf8) else { return nil }
    return try? JSONSerialization.jsonObject(with: data, options: [.fragmentsAllowed])
  }

  static func encode(_ value: Any) -> String? {
    guard JSONSerialization.isValidJSONObject(value),
      let data = try? JSONSerialization.data(withJSONObject: value, options: [.sortedKeys])
    else { return nil }
    return String(data: data, encoding: .utf8)
  }
}

// MARK: - Track spec

/// One playable episode (`NativeMediaLoadPayload` / `NativeMediaQueuePayloadItem`), the iOS twin
/// of Android `PlaybackService.TrackSpec`.
public struct MiniPodTrackSpec: Equatable, Sendable {
  public var episodeKey: String
  /// `"url"` | `"file"`.
  public var sourceKind: String
  public var uriOrPath: String
  public var mime: String?
  public var headers: [String: String]
  public var startMs: Int
  public var speed: Double
  public var title: String
  public var artist: String?
  public var album: String?
  public var artworkUrl: String?
  public var durationMs: Int
  public var playWhenReady: Bool

  public init(
    episodeKey: String, sourceKind: String, uriOrPath: String, mime: String? = nil,
    headers: [String: String] = [:], startMs: Int = 0, speed: Double = 1.0, title: String = "",
    artist: String? = nil, album: String? = nil, artworkUrl: String? = nil, durationMs: Int = 0,
    playWhenReady: Bool = false
  ) {
    self.episodeKey = episodeKey
    self.sourceKind = sourceKind
    self.uriOrPath = uriOrPath
    self.mime = mime
    self.headers = headers
    self.startMs = max(0, startMs)
    self.speed = speed
    self.title = title
    self.artist = artist
    self.album = album
    self.artworkUrl = artworkUrl
    self.durationMs = durationMs
    self.playWhenReady = playWhenReady
  }

  /// Local (downloaded / imported) audio: still playable offline.
  public var isLocal: Bool { sourceKind == "file" }

  /// Parses a bridge payload exactly like Android `MiniPodPlugin.parseTrackSpec`; `nil` when
  /// `episodeKey` or the source location is missing.
  public static func parse(_ obj: [String: Any], hasSpeed: Bool) -> MiniPodTrackSpec? {
    let episodeKey = MiniPodJSON.string(obj["episodeKey"]) ?? ""
    guard !episodeKey.isEmpty, let source = MiniPodJSON.object(obj["source"]) else { return nil }
    let kind = MiniPodJSON.string(source["kind"]) ?? "url"
    let location =
      (kind == "file" ? MiniPodJSON.string(source["path"]) : MiniPodJSON.string(source["url"]))
      ?? ""
    guard !location.isEmpty else { return nil }
    var headers: [String: String] = [:]
    for (k, v) in MiniPodJSON.object(source["headers"]) ?? [:] {
      if let s = MiniPodJSON.string(v) { headers[k] = s }
    }
    let meta = MiniPodJSON.object(obj["metadata"]) ?? [:]
    return MiniPodTrackSpec(
      episodeKey: episodeKey,
      sourceKind: kind,
      uriOrPath: location,
      mime: MiniPodJSON.string(source["mime"]),
      headers: headers,
      startMs: MiniPodJSON.int(obj["startMs"]) ?? 0,
      speed: hasSpeed ? (MiniPodJSON.double(obj["speed"]) ?? 1.0) : 1.0,
      title: MiniPodJSON.string(meta["title"]) ?? "",
      artist: MiniPodJSON.string(meta["artist"]),
      album: MiniPodJSON.string(meta["album"]),
      artworkUrl: MiniPodJSON.string(meta["artworkUrl"]),
      durationMs: MiniPodJSON.int(meta["durationMs"]) ?? 0,
      playWhenReady: MiniPodJSON.bool(obj["playWhenReady"]) ?? false)
  }

  /// `lastTrack` / `lastQueue` JSON (Android `PlaybackResumption.trackSpecToJson`).
  public func toJSON(positionMs: Int, durationMs: Int, speed: Double, wallMs: Int) -> [String: Any]
  {
    var o: [String: Any] = [
      "episodeKey": episodeKey,
      "sourceKind": sourceKind,
      "uriOrPath": uriOrPath,
      "headers": headers,
      "startMs": max(0, positionMs),
      "positionMs": max(0, positionMs),
      "speed": speed,
      "title": title,
      "durationMs": durationMs > 0 ? durationMs : self.durationMs,
      "wallMs": wallMs,
    ]
    if let mime { o["mime"] = mime }
    if let artist { o["artist"] = artist }
    if let album { o["album"] = album }
    if let artworkUrl { o["artworkUrl"] = artworkUrl }
    return o
  }

  /// Inverse of `toJSON` (Android `PlaybackResumption.parseTrackSpec`).
  public static func fromJSON(_ o: [String: Any]?) -> MiniPodTrackSpec? {
    guard let o else { return nil }
    let episodeKey = MiniPodJSON.string(o["episodeKey"]) ?? ""
    let uriOrPath = MiniPodJSON.string(o["uriOrPath"]) ?? ""
    guard !episodeKey.isEmpty, !uriOrPath.isEmpty else { return nil }
    var headers: [String: String] = [:]
    for (k, v) in MiniPodJSON.object(o["headers"]) ?? [:] {
      if let s = MiniPodJSON.string(v) { headers[k] = s }
    }
    let pos = max(MiniPodJSON.int(o["startMs"]) ?? 0, MiniPodJSON.int(o["positionMs"]) ?? 0)
    return MiniPodTrackSpec(
      episodeKey: episodeKey,
      sourceKind: MiniPodJSON.string(o["sourceKind"]) ?? "url",
      uriOrPath: uriOrPath,
      mime: MiniPodJSON.string(o["mime"]),
      headers: headers,
      startMs: pos,
      speed: MiniPodJSON.double(o["speed"]) ?? 1.0,
      title: MiniPodJSON.string(o["title"]) ?? "",
      artist: MiniPodJSON.string(o["artist"]),
      album: MiniPodJSON.string(o["album"]),
      artworkUrl: MiniPodJSON.string(o["artworkUrl"]),
      durationMs: MiniPodJSON.int(o["durationMs"]) ?? 0,
      playWhenReady: false)
  }
}

// MARK: - Resumption

/// Resolved resume target (Android `PlaybackResumption.Plan`).
public struct MiniPodResumptionPlan: Equatable, Sendable {
  public let spec: MiniPodTrackSpec
  public let positionMs: Int
  /// Best known duration (checkpoint, then spec), `0` when unknown.
  public let durationMs: Int
  public let speed: Double
  /// Queued episodes still to play after `spec`, in order (connectivity-filtered).
  public let upcoming: [MiniPodTrackSpec]
}

/// Pure resume / auto-advance rules (Android `PlaybackResumption`).
public enum MiniPodPlaybackResumption {
  public static let minSpeed = 0.5
  public static let maxSpeed = 3.0

  /// Same clamp as `loadTrack` / `setSpeed` (0.5x – 3.0x, 2 decimals).
  public static func clampSpeed(_ speed: Double) -> Double {
    guard speed.isFinite, speed > 0 else { return 1.0 }
    return (min(maxSpeed, max(minSpeed, speed)) * 100).rounded() / 100
  }

  /// Items of `queue` still to play after `activeKey`: everything after `activeKey` when it is part
  /// of the queue (it was auto-advanced into), else the whole queue; never the active episode
  /// itself or a duplicate, never an episode in `completedKeys`, and (offline) never a remote URL.
  public static func upcomingAfter(
    queue: [MiniPodTrackSpec], activeKey: String?, completedKeys: Set<String> = [], online: Bool
  ) -> [MiniPodTrackSpec] {
    var from = 0
    if let activeKey, let idx = queue.firstIndex(where: { $0.episodeKey == activeKey }) {
      from = idx + 1
    }
    var seen = Set<String>()
    if let activeKey { seen.insert(activeKey) }
    var out: [MiniPodTrackSpec] = []
    for spec in queue[from...] {
      guard seen.insert(spec.episodeKey).inserted else { continue }
      if completedKeys.contains(spec.episodeKey) { continue }
      if !online && !spec.isLocal { continue }
      out.append(spec)
    }
    return out
  }

  /// Episode the engine auto-advances into when `activeKey` finishes (`nil` = queue exhausted).
  public static func nextAutoAdvance(
    queue: [MiniPodTrackSpec], activeKey: String?, online: Bool
  ) -> MiniPodTrackSpec? {
    upcomingAfter(queue: queue, activeKey: activeKey, online: online).first
  }

  /// Resume target from persisted `lastTrack` + `current` checkpoint + `lastQueue` (+ completed
  /// keys). `nil` when there is nothing to resume.
  public static func resolve(
    lastTrack: [String: Any]?, current: [String: Any]?, queue: [MiniPodTrackSpec],
    completedKeys: Set<String>, online: Bool
  ) -> MiniPodResumptionPlan? {
    guard let last = lastTrack, let spec = MiniPodTrackSpec.fromJSON(last) else { return nil }
    var positionMs = max(spec.startMs, MiniPodJSON.int(last["positionMs"]) ?? 0)
    var durationMs = spec.durationMs
    let lastWallMs = MiniPodJSON.int(last["wallMs"]) ?? 0
    if let cur = current, MiniPodJSON.string(cur["episodeKey"]) == spec.episodeKey,
      (MiniPodJSON.int(cur["wallMs"]) ?? 0) >= lastWallMs
    {
      // The checkpoint is newer than `lastTrack`: it wins (incl. a deliberate rewind to 0:00).
      if let p = MiniPodJSON.int(cur["positionMs"]), p >= 0 { positionMs = p }
      if let d = MiniPodJSON.int(cur["durationMs"]), d > 0 { durationMs = d }
    }
    let upcoming = upcomingAfter(
      queue: queue, activeKey: spec.episodeKey, completedKeys: completedKeys, online: online)
    return MiniPodResumptionPlan(
      spec: spec, positionMs: max(0, positionMs), durationMs: max(0, durationMs),
      speed: clampSpeed(spec.speed), upcoming: upcoming)
  }
}

// MARK: - Persistence (checkpoint + completion journal + resume state)

/// `UserDefaults` twin of Android `minipod_playback.xml`: `current` (5 s / pause / seek checkpoint),
/// `completed` (append-only finished-episode journal), `lastTrack` and `lastQueue` (resume state).
/// Values are stored as JSON strings, exactly like the Android `SharedPreferences`.
public struct MiniPodPlaybackStore {
  public static let keyCurrent = "minipod_playback.current"
  public static let keyCompleted = "minipod_playback.completed"
  public static let keyLastTrack = "minipod_playback.lastTrack"
  public static let keyLastQueue = "minipod_playback.lastQueue"

  public let defaults: UserDefaults

  public init(defaults: UserDefaults) { self.defaults = defaults }

  private func json(_ key: String) -> Any? { MiniPodJSON.parse(defaults.string(forKey: key)) }

  private func put(_ key: String, _ value: Any) {
    if let s = MiniPodJSON.encode(value) { defaults.set(s, forKey: key) }
  }

  public func readCurrent() -> [String: Any]? { json(Self.keyCurrent) as? [String: Any] }

  public func readCompleted() -> [[String: Any]] {
    (json(Self.keyCompleted) as? [Any])?.compactMap { $0 as? [String: Any] } ?? []
  }

  public func readLastTrack() -> [String: Any]? { json(Self.keyLastTrack) as? [String: Any] }

  public func readQueue() -> [MiniPodTrackSpec] {
    (json(Self.keyLastQueue) as? [Any])?.compactMap {
      MiniPodTrackSpec.fromJSON($0 as? [String: Any])
    } ?? []
  }

  public func completedKeys() -> Set<String> {
    Set(readCompleted().compactMap { MiniPodJSON.string($0["episodeKey"]) }.filter { !$0.isEmpty })
  }

  /// `NativeJournalSnapshot`: `{ current: checkpoint | null, completed: [...] }`.
  public func readJournal() -> [String: Any] {
    ["current": readCurrent() ?? NSNull(), "completed": readCompleted()]
  }

  /// Writes the `current` checkpoint (and refreshes `lastTrack` for the same episode).
  public func writeCheckpoint(
    episodeKey: String, positionMs: Int, durationMs: Int, wallMs: Int, seeked: Bool,
    lastTrack: MiniPodTrackSpec?, speed: Double
  ) {
    var cur: [String: Any] = [
      "episodeKey": episodeKey, "positionMs": max(0, positionMs), "wallMs": wallMs,
    ]
    if durationMs > 0 { cur["durationMs"] = durationMs }
    // Deliberate seek (e.g. lock-screen -10 s to 0:00): lets the WebView journal reconciliation
    // accept `positionMs: 0` instead of ignoring it as an idle reset.
    if seeked { cur["seeked"] = true }
    put(Self.keyCurrent, cur)
    if let lastTrack, lastTrack.episodeKey == episodeKey {
      put(
        Self.keyLastTrack,
        lastTrack.toJSON(
          positionMs: positionMs, durationMs: durationMs, speed: speed, wallMs: wallMs))
    }
  }

  /// Appends `{episodeKey, durationMs?, endedWallMs}` and drops `current` / `lastTrack` when they
  /// still point at the finished episode.
  public func appendCompleted(episodeKey: String, durationMs: Int, wallMs: Int) {
    var entry: [String: Any] = ["episodeKey": episodeKey, "endedWallMs": wallMs]
    if durationMs > 0 { entry["durationMs"] = durationMs }
    put(Self.keyCompleted, readCompleted() + [entry])
    if let cur = readCurrent(), MiniPodJSON.string(cur["episodeKey"]) == episodeKey {
      defaults.removeObject(forKey: Self.keyCurrent)
    }
    clearLastTrack(onlyIfEpisodeKey: episodeKey)
  }

  /// Drops `current` when `wallMs <= upToWallMs` and every completed entry with
  /// `endedWallMs <= upToWallMs` (Android `PlaybackService.clearJournal`).
  public func clearJournal(upToWallMs: Int) {
    if defaults.object(forKey: Self.keyCurrent) != nil {
      let wall = readCurrent().flatMap { MiniPodJSON.int($0["wallMs"]) }
      if wall == nil || (wall ?? 0) <= upToWallMs {
        defaults.removeObject(forKey: Self.keyCurrent)
      }
    }
    if defaults.object(forKey: Self.keyCompleted) != nil {
      let kept = readCompleted().filter { (MiniPodJSON.int($0["endedWallMs"]) ?? 0) > upToWallMs }
      if kept.isEmpty {
        defaults.removeObject(forKey: Self.keyCompleted)
      } else {
        put(Self.keyCompleted, kept)
      }
    }
  }

  public func persistLastTrack(
    _ spec: MiniPodTrackSpec, positionMs: Int, durationMs: Int, speed: Double, wallMs: Int
  ) {
    put(
      Self.keyLastTrack,
      spec.toJSON(positionMs: positionMs, durationMs: durationMs, speed: speed, wallMs: wallMs))
  }

  public func clearLastTrack(onlyIfEpisodeKey: String? = nil) {
    if let only = onlyIfEpisodeKey {
      guard let last = readLastTrack(), MiniPodJSON.string(last["episodeKey"]) == only else {
        return
      }
    }
    defaults.removeObject(forKey: Self.keyLastTrack)
  }

  /// Persists the upcoming native queue (each item keeps its own resume `startMs`).
  public func persistQueue(_ items: [MiniPodTrackSpec]) {
    if items.isEmpty {
      defaults.removeObject(forKey: Self.keyLastQueue)
    } else {
      put(
        Self.keyLastQueue,
        items.map {
          $0.toJSON(positionMs: $0.startMs, durationMs: $0.durationMs, speed: $0.speed, wallMs: 0)
        })
    }
  }

  public func clearQueue() { defaults.removeObject(forKey: Self.keyLastQueue) }

  /// The user stopped playback: forget the resumable episode + queue (keep `current` for the
  /// journal reconcile).
  public func clearResumeState() {
    defaults.removeObject(forKey: Self.keyLastTrack)
    defaults.removeObject(forKey: Self.keyLastQueue)
  }

  /// Saved paused state (`episodeKey`, `positionMs`, `durationMs`, `speed`, `seeked?`) reported by
  /// `mediaGetState` when nothing is loaded (cold start), so the UI never resets to 0:00.
  public func readSavedIdleState() -> [String: Any]? {
    guard let last = readLastTrack(), let spec = MiniPodTrackSpec.fromJSON(last) else { return nil }
    let lastWallMs = MiniPodJSON.int(last["wallMs"]) ?? 0
    var posMs = spec.startMs
    var durMs = spec.durationMs
    let cur = readCurrent()
    let curSame = cur.map { MiniPodJSON.string($0["episodeKey"]) == spec.episodeKey } ?? false
    if let cur, curSame, (MiniPodJSON.int(cur["wallMs"]) ?? 0) >= lastWallMs {
      posMs = max(0, MiniPodJSON.int(cur["positionMs"]) ?? posMs)
      if let d = MiniPodJSON.int(cur["durationMs"]), d > 0 { durMs = d }
    }
    var out: [String: Any] = [
      "episodeKey": spec.episodeKey, "playing": false, "buffering": false, "positionMs": posMs,
      "speed": MiniPodPlaybackResumption.clampSpeed(spec.speed),
    ]
    if durMs > 0 { out["durationMs"] = durMs }
    if posMs == 0, curSame, let cur, MiniPodJSON.bool(cur["seeked"]) == true {
      out["seeked"] = true
    }
    return out
  }

  public func resolveResumption(online: Bool) -> MiniPodResumptionPlan? {
    MiniPodPlaybackResumption.resolve(
      lastTrack: readLastTrack(), current: readCurrent(), queue: readQueue(),
      completedKeys: completedKeys(), online: online)
  }
}

// MARK: - Sleep timer

/// Native sleep timer state machine (Android `PlaybackService.setSleepTimer` /
/// `computeSleepRemainingMs` / 60 s linear volume fade).
public struct MiniPodSleepTimer: Equatable, Sendable {
  public enum Mode: String, Sendable {
    case off, minutes, endOfEpisode, endOfChapter
  }

  public static let fadeWindowMs = 60_000
  public static let off = MiniPodSleepTimer(
    mode: .off, minutes: 0, chapterEndMs: 0, deadlineUptime: 0)

  public var mode: Mode
  public var minutes: Int
  public var chapterEndMs: Int
  /// `ProcessInfo.systemUptime` (seconds) at which a `minutes` timer fires; `0` otherwise.
  public var deadlineUptime: TimeInterval

  public init(mode: Mode, minutes: Int, chapterEndMs: Int, deadlineUptime: TimeInterval) {
    self.mode = mode
    self.minutes = minutes
    self.chapterEndMs = chapterEndMs
    self.deadlineUptime = deadlineUptime
  }

  /// `mediaSetSleepTimer({mode, minutes?, chapterEndMs?})`; unknown modes mean `off`.
  public static func make(
    mode: String?, minutes: Int, chapterEndMs: Int, nowUptime: TimeInterval
  ) -> MiniPodSleepTimer {
    let m = Mode(rawValue: mode ?? "off") ?? .off
    let mins = max(0, minutes)
    switch m {
    case .off:
      return .off
    case .minutes:
      return MiniPodSleepTimer(
        mode: .minutes, minutes: mins, chapterEndMs: 0,
        deadlineUptime: nowUptime + Double(max(1, mins)) * 60)
    case .endOfEpisode, .endOfChapter:
      return MiniPodSleepTimer(
        mode: m, minutes: mins, chapterEndMs: max(0, chapterEndMs), deadlineUptime: 0)
    }
  }

  /// Wall-clock milliseconds until the timer fires (media time divided by `speed`); `nil` when
  /// unknown (end of episode with no known duration) or `off`.
  public func remainingMs(nowUptime: TimeInterval, positionMs: Int, durationMs: Int, speed: Double)
    -> Int?
  {
    let sp = max(0.5, speed.isFinite ? speed : 1)
    switch mode {
    case .off:
      return nil
    case .minutes:
      return max(0, Int(((deadlineUptime - nowUptime) * 1000).rounded()))
    case .endOfEpisode:
      guard durationMs > 0 else { return nil }
      return Int(Double(max(0, durationMs - max(0, positionMs))) / sp)
    case .endOfChapter:
      let pos = max(0, positionMs)
      if chapterEndMs <= pos { return 0 }
      return Int(Double(chapterEndMs - pos) / sp)
    }
  }

  /// `sleep-timer-state` payload (`NativeSleepTimerPayload`).
  public func payload(remainingMs: Int?) -> [String: Any] {
    var p: [String: Any] = ["mode": mode.rawValue]
    switch mode {
    case .minutes: p["minutes"] = minutes
    case .endOfChapter: p["chapterEndMs"] = chapterEndMs
    default: break
    }
    if mode != .off, let remainingMs { p["remainingMs"] = max(0, remainingMs) }
    return p
  }

  /// Player volume for the last `fadeWindowMs` before expiry (linear 1 → 0).
  public static func fadeVolume(remainingMs: Int?) -> Float {
    guard let r = remainingMs, r <= fadeWindowMs else { return 1 }
    return max(0, min(1, Float(r) / Float(fadeWindowMs)))
  }
}

// MARK: - Engine

/// Native `AVPlayer` audio engine behind the `MiniPod` plugin's `media*` methods (iOS port of
/// Android `PlaybackService` / `PlaybackResumption` / `LockScreenControls`).
///
/// Events (`emit`): `media-state` (`NativeMediaStatePayload`, on load / play / pause / buffering /
/// seek / speed / duration changes and every second while playing), `media-ended`
/// (`{episodeKey, autoAdvancedTo?}`), `media-error` (`{episodeKey?, error: {code, message}}`) and
/// `sleep-timer-state` (`NativeSleepTimerPayload`, every second while armed).
@MainActor
public final class MiniPodMediaEngine {
  /// Resolves the plugin call (`.success(payload)` or `.failure(error)`).
  public typealias Completion = @MainActor (Result<[String: Any], CapacitorPluginError>) -> Void
  /// `(eventName, payload)`: `media-state`, `media-ended`, `media-error`, `sleep-timer-state`.
  public typealias Emitter = @MainActor (String, [String: Any]) -> Void

  public static let methods: Set<String> = [
    "mediaLoad", "mediaSetQueue", "mediaPlay", "mediaPause", "mediaSeekTo", "mediaSetSpeed",
    "mediaSetSleepTimer", "mediaStop", "mediaGetState", "mediaReadJournal", "mediaClearJournal",
    "mediaAckFlush",
  ]

  /// Matches `@minipod/core` `SKIP_BACK_MS` / `SKIP_FORWARD_MS` (lock-screen buttons).
  public static let seekBackMs = 10_000
  public static let seekForwardMs = 30_000
  static let stateTickInterval: TimeInterval = 1.0
  static let journalCheckpointInterval: TimeInterval = 5.0
  static let sleepTickInterval: TimeInterval = 0.5
  static let flushGraceInterval: TimeInterval = 15.0

  public let store: MiniPodPlaybackStore
  private let emitEvent: Emitter
  private let resolveLocalURL: (String) -> URL?
  private let isOnline: () -> Bool
  private let integratesWithSystem: Bool
  /// Whether the app is in the foreground (`UIApplication.State.active`). The 1 s playback tick
  /// only emits `media-state` into the WebView while this is `true`; in the background it keeps Now
  /// Playing and the 5 s checkpoint fresh without flooding the suspended `WKWebView`.
  private let isAppActive: @MainActor () -> Bool

  /// Constant per engine instance; tags live `media-state` / `mediaGetState` payloads so the
  /// WebView can drop stale, out-of-order states (`NativeMediaStatePayload.sessionId`).
  public let sessionId = UUID().uuidString
  /// Strictly increasing per engine (`NativeMediaStatePayload.stateSeq`); bumped for every live
  /// state object built while an episode is active. Main-actor isolated, so no lock is needed.
  public private(set) var stateSeq = 0

  /// The underlying player (exposed for diagnostics / tests).
  public let player = AVPlayer()

  private var activeEpisodeKey: String?
  private var activeTrackSpec: MiniPodTrackSpec?
  private var queuedSpecs: [MiniPodTrackSpec] = []
  private var durationHints: [String: Int] = [:]
  private var lastKnownDurationMs = 0
  private var lastKnownPositionMs = 0
  private var lastJournalWriteUptime: TimeInterval = 0
  /// Active position comes from an explicit seek with no playback progress since.
  private var positionFromSeek = false
  private var speed = 1.0
  /// Desired play state (ExoPlayer `playWhenReady`): playback starts once the item is ready.
  private var playWhenReady = false
  private var playIssued = false
  /// The active episode finished with nothing to advance to (ExoPlayer `STATE_ENDED`).
  private var ended = false
  private var itemFailed = false
  /// Start position applied once the current item is ready (`setMediaItem(item, startMs)`).
  private var pendingStartMs: Int?
  private var pendingSeekMs: Int?
  private var seekGeneration = 0

  private var sleep = MiniPodSleepTimer.off
  private var lastSleepEmitUptime: TimeInterval = 0
  private var tickTimer: Timer?
  private var sleepTimer: Timer?
  private var flushTask: UIBackgroundTaskIdentifier = .invalid
  private var flushReleaseTimer: Timer?

  private var itemObservations: [NSKeyValueObservation] = []
  private var itemNotificationTokens: [NSObjectProtocol] = []
  private var playerObservations: [NSKeyValueObservation] = []
  private var notificationTokens: [NSObjectProtocol] = []
  private var remoteTargets: [(MPRemoteCommand, Any)] = []
  private var lastEmittedPlaying = false
  private var lastEmittedBuffering = false
  private var wasPlayingBeforeInterruption = false
  private var artworkURLString: String?
  private var artworkImage: UIImage?
  private var artworkTask: URLSessionDataTask?
  private var invalidated = false

  /// - Parameters:
  ///   - resolveLocalURL: maps a `file` source path (`/abs`, `file://…`, `minipod-saf://…`, or a
  ///     stale-container path) to a readable local URL (security scope already started).
  ///   - isOnline: used to skip remote queue items while offline during auto-advance.
  public convenience init(
    defaults: UserDefaults = .standard, emit: @escaping Emitter,
    resolveLocalURL: @escaping (String) -> URL?, isOnline: @escaping () -> Bool = { true }
  ) {
    self.init(
      defaults: defaults, emit: emit, resolveLocalURL: resolveLocalURL, isOnline: isOnline,
      integratesWithSystem: true)
  }

  /// - Parameters:
  ///   - integratesWithSystem: `false` skips `AVAudioSession`, Now Playing, remote commands and
  ///     background-task handling (unit tests).
  ///   - isAppActive: foreground check for the 1 s state tick (tests inject it). `nil` means
  ///     `UIApplication.shared.applicationState == .active` when `integratesWithSystem`, else
  ///     always active.
  public init(
    defaults: UserDefaults, emit: @escaping Emitter, resolveLocalURL: @escaping (String) -> URL?,
    isOnline: @escaping () -> Bool, integratesWithSystem: Bool,
    isAppActive: (@MainActor () -> Bool)? = nil
  ) {
    self.store = MiniPodPlaybackStore(defaults: defaults)
    self.emitEvent = emit
    self.resolveLocalURL = resolveLocalURL
    self.isOnline = isOnline
    self.integratesWithSystem = integratesWithSystem
    if let isAppActive {
      self.isAppActive = isAppActive
    } else if integratesWithSystem {
      self.isAppActive = { UIApplication.shared.applicationState == .active }
    } else {
      self.isAppActive = { true }
    }
    player.automaticallyWaitsToMinimizeStalling = true
    observePlayer()
    if integratesWithSystem {
      configureAudioSessionCategory()
      observeSystemNotifications()
      registerRemoteCommands()
    }
  }

  /// Stops playback timers and detaches every system hook (remote commands, notifications).
  public func invalidate() {
    guard !invalidated else { return }
    invalidated = true
    writeCurrentCheckpoint()
    stopTickTimer()
    sleepTimer?.invalidate()
    sleepTimer = nil
    releaseFlush()
    teardownItemObservers()
    playerObservations.forEach { $0.invalidate() }
    playerObservations.removeAll()
    notificationTokens.forEach { NotificationCenter.default.removeObserver($0) }
    notificationTokens.removeAll()
    for (command, target) in remoteTargets { command.removeTarget(target) }
    remoteTargets.removeAll()
    artworkTask?.cancel()
    player.pause()
    player.replaceCurrentItem(with: nil)
  }

  /// Writes the `current` checkpoint now (e.g. app entering background / terminating).
  public func checkpointNow() { writeCurrentCheckpoint() }

  // MARK: Bridge entry point

  public func handle(method: String, options: [String: Any], completion: @escaping Completion) {
    switch method {
    case "mediaLoad":
      guard let spec = MiniPodTrackSpec.parse(options, hasSpeed: true) else {
        completion(
          .failure(CapacitorPluginError("Invalid mediaLoad payload", code: "invalid-argument")))
        return
      }
      completion(.success(loadTrack(spec)))
    case "mediaSetQueue":
      let raw = options["items"] as? [Any] ?? []
      let specs = raw.compactMap {
        ($0 as? [String: Any]).flatMap { MiniPodTrackSpec.parse($0, hasSpeed: false) }
      }
      setQueueTracks(specs)
      completion(.success([:]))
    case "mediaPlay":
      play()
      completion(.success(buildStateObject()))
    case "mediaPause":
      pause()
      completion(.success([:]))
    case "mediaSeekTo":
      seek(toMs: MiniPodJSON.int(options["positionMs"]) ?? 0)
      completion(.success([:]))
    case "mediaSetSpeed":
      setSpeed(MiniPodJSON.double(options["speed"]) ?? 1.0)
      completion(.success([:]))
    case "mediaSetSleepTimer":
      setSleepTimer(
        mode: MiniPodJSON.string(options["mode"]) ?? "off",
        minutes: MiniPodJSON.int(options["minutes"]) ?? 0,
        chapterEndMs: MiniPodJSON.int(options["chapterEndMs"]) ?? 0)
      completion(.success([:]))
    case "mediaStop":
      stopPlayback()
      completion(.success([:]))
    case "mediaGetState":
      completion(.success(stateForQuery()))
    case "mediaReadJournal":
      completion(.success(store.readJournal()))
    case "mediaClearJournal":
      store.clearJournal(upToWallMs: MiniPodJSON.int(options["upToWallMs"]) ?? Self.nowWallMs())
      completion(.success([:]))
    case "mediaAckFlush":
      releaseFlush()
      completion(.success([:]))
    default:
      completion(.failure(CapacitorPluginError.unimplemented(method)))
    }
  }

  // MARK: Commands

  /// `mediaLoad`: replaces the current episode (keeps the queue) and resolves the new state.
  @discardableResult
  public func loadTrack(_ spec: MiniPodTrackSpec) -> [String: Any] {
    stopTickTimer()
    if let active = activeEpisodeKey, active != spec.episodeKey, playWhenReady || isPlayingNow {
      writeCurrentCheckpoint()
    }
    activeEpisodeKey = spec.episodeKey
    activeTrackSpec = spec
    positionFromSeek = false
    lastKnownPositionMs = spec.startMs
    lastKnownDurationMs = spec.durationMs > 0 ? spec.durationMs : 0
    if spec.durationMs > 0 { durationHints[spec.episodeKey] = spec.durationMs }
    speed = MiniPodPlaybackResumption.clampSpeed(spec.speed)
    player.defaultRate = Float(speed)
    player.volume = 1
    playWhenReady = spec.playWhenReady
    if spec.playWhenReady { activateAudioSession() }
    installItem(for: spec, startMs: spec.startMs)
    store.persistLastTrack(
      spec, positionMs: spec.startMs, durationMs: resolveCurrentDurationMs(), speed: speed,
      wallMs: Self.nowWallMs())
    let state = buildStateObject()
    emitState(state)
    return state
  }

  /// `mediaSetQueue`: the remaining queue used for screen-off auto-advance (persisted).
  public func setQueueTracks(_ items: [MiniPodTrackSpec]) {
    queuedSpecs = items
    store.persistQueue(items)
    for spec in items where spec.durationMs > 0 && spec.episodeKey != activeEpisodeKey {
      durationHints[spec.episodeKey] = spec.durationMs
    }
  }

  public func play() {
    if needsRestore { restoreLastTrackIfNeeded() }
    guard player.currentItem != nil, activeEpisodeKey != nil else {
      emitCurrentState()
      return
    }
    activateAudioSession()
    if ended {
      ended = false
      lastKnownPositionMs = 0
      positionFromSeek = false
      if player.currentItem?.status == .readyToPlay {
        player.seek(to: .zero)
      } else {
        pendingStartMs = nil
      }
    }
    player.volume = 1
    playWhenReady = true
    startPlaybackIfWanted()
    emitCurrentState()
  }

  public func pause() {
    playWhenReady = false
    playIssued = false
    player.pause()
    writeCurrentCheckpoint()
    acquireFlush()
    emitCurrentState()
  }

  /// In-app / lock-screen seek: checkpoints and emits `media-state` with `seeked: true`.
  public func seek(toMs positionMs: Int) {
    var target = max(0, positionMs)
    if needsRestore { restoreLastTrackIfNeeded() }
    guard let item = player.currentItem, activeEpisodeKey != nil else {
      emitCurrentState()
      return
    }
    let dur = resolveCurrentDurationMs()
    if dur > 0 { target = min(target, dur) }
    ended = false
    lastKnownPositionMs = target
    positionFromSeek = true
    if item.status == .readyToPlay {
      pendingSeekMs = target
      seekGeneration += 1
      let generation = seekGeneration
      let tolerance = activeTrackSpec?.isLocal == false ? CMTime(value: 1, timescale: 2) : .zero
      player.seek(
        to: Self.time(ms: target), toleranceBefore: tolerance, toleranceAfter: tolerance
      ) { @Sendable [weak self] _ in
        DispatchQueue.main.async { [weak self] in
          MainActor.assumeIsolated { self?.seekCompleted(generation: generation) }
        }
      }
    } else {
      pendingStartMs = target
    }
    writeCurrentCheckpoint()
    if !isPlayingNow { acquireFlush() }
    var state = buildStateObject()
    state["seeked"] = true
    emitState(state)
  }

  public func setSpeed(_ value: Double) {
    speed = MiniPodPlaybackResumption.clampSpeed(value)
    player.defaultRate = Float(speed)
    if player.rate != 0 { player.rate = Float(speed) }
    emitCurrentState()
  }

  public func setSleepTimer(mode: String, minutes: Int, chapterEndMs: Int) {
    sleepTimer?.invalidate()
    sleepTimer = nil
    sleep = MiniPodSleepTimer.make(
      mode: mode, minutes: minutes, chapterEndMs: chapterEndMs, nowUptime: Self.nowUptime())
    if sleep.mode == .off {
      player.volume = 1
      emitSleepTimerState(remainingMs: 0)
      return
    }
    lastSleepEmitUptime = Self.nowUptime()
    emitSleepTimerState(remainingMs: computeSleepRemainingMs())
    let timer = Timer(timeInterval: Self.sleepTickInterval, repeats: true) {
      @Sendable [weak self] _ in
      MainActor.assumeIsolated { self?.sleepTick() }
    }
    RunLoop.main.add(timer, forMode: .common)
    sleepTimer = timer
  }

  public func stopPlayback() {
    stopTickTimer()
    sleepTimer?.invalidate()
    sleepTimer = nil
    if playWhenReady || isPlayingNow {
      writeCurrentCheckpoint()
      acquireFlush()
    }
    sleep = .off
    playWhenReady = false
    playIssued = false
    activeEpisodeKey = nil
    activeTrackSpec = nil
    queuedSpecs.removeAll()
    lastKnownDurationMs = 0
    lastKnownPositionMs = 0
    positionFromSeek = false
    ended = false
    itemFailed = false
    pendingStartMs = nil
    pendingSeekMs = nil
    store.clearLastTrack()
    store.clearQueue()
    player.volume = 1
    player.pause()
    teardownItemObservers()
    player.replaceCurrentItem(with: nil)
    emitCurrentState()
    if integratesWithSystem {
      MPNowPlayingInfoCenter.default().nowPlayingInfo = nil
      try? AVAudioSession.sharedInstance().setActive(false, options: [.notifyOthersOnDeactivation])
    }
  }

  // MARK: State

  /// `NativeMediaStatePayload` for the current player, stamped with `sessionId` + a fresh, strictly
  /// increasing `stateSeq` (every live state, including the idle state after `mediaStop`, so a
  /// stale pre-stop `media-state` can never be accepted after it).
  public func buildStateObject() -> [String: Any] {
    var obj = buildUnstampedState()
    stamp(&obj)
    return obj
  }

  private func stamp(_ obj: inout [String: Any]) {
    stateSeq += 1
    obj["sessionId"] = sessionId
    obj["stateSeq"] = stateSeq
  }

  /// Live state without `sessionId` / `stateSeq` (Now Playing refresh only; never emitted).
  private func buildUnstampedState() -> [String: Any] {
    var obj: [String: Any] = [:]
    if let activeEpisodeKey { obj["episodeKey"] = activeEpisodeKey }
    obj["playing"] = isPlayingNow
    obj["buffering"] = isBufferingNow
    obj["positionMs"] = currentPositionMs()
    let dur = resolveCurrentDurationMs()
    if dur > 0 { obj["durationMs"] = dur }
    obj["speed"] = speed
    return obj
  }

  /// `mediaGetState`: live state, or the saved paused episode when nothing is loaded (cold start).
  public func stateForQuery() -> [String: Any] {
    guard activeEpisodeKey != nil else {
      // Disk-persisted saved idle state: not a live engine state, never stamped.
      if let saved = store.readSavedIdleState() { return saved }
      var idle: [String: Any] = [
        "playing": false, "buffering": false, "positionMs": 0, "speed": 1.0,
      ]
      stamp(&idle)
      return idle
    }
    var obj = buildStateObject()
    if positionFromSeek, !ended, MiniPodJSON.int(obj["positionMs"]) == 0 {
      obj["seeked"] = true
    }
    return obj
  }

  private var isPlayingNow: Bool {
    player.currentItem != nil && !ended && !itemFailed && player.timeControlStatus == .playing
  }

  private var isBufferingNow: Bool {
    guard let item = player.currentItem, !ended, !itemFailed else { return false }
    if item.status == .unknown { return true }
    if item.status == .failed { return false }
    if pendingStartMs != nil { return true }
    return playWhenReady && !isPlayingNow
  }

  private var needsRestore: Bool {
    player.currentItem == nil || activeEpisodeKey == nil || itemFailed
  }

  private func currentPositionMs() -> Int {
    if ended { return 0 }
    guard let item = player.currentItem else {
      return activeEpisodeKey != nil ? lastKnownPositionMs : 0
    }
    if let p = pendingSeekMs ?? pendingStartMs { return p }
    if itemFailed || item.status != .readyToPlay { return lastKnownPositionMs }
    let seconds = item.currentTime().seconds
    guard seconds.isFinite else { return lastKnownPositionMs }
    return max(0, Int((seconds * 1000).rounded()))
  }

  private func resolveCurrentDurationMs() -> Int {
    if let item = player.currentItem, item.status == .readyToPlay {
      let seconds = item.duration.seconds
      if seconds.isFinite, seconds > 0 {
        let d = Int((seconds * 1000).rounded())
        lastKnownDurationMs = d
        if let key = activeEpisodeKey { durationHints[key] = d }
        return d
      }
    }
    if let key = activeEpisodeKey, let hinted = durationHints[key], hinted > 0 { return hinted }
    return lastKnownDurationMs
  }

  private func emitCurrentState() {
    refreshLastKnownPosition()
    emitState(buildStateObject())
  }

  private func refreshLastKnownPosition() {
    if ended {
      lastKnownPositionMs = 0
    } else if player.currentItem != nil, !itemFailed {
      let pos = currentPositionMs()
      if pos > 0 || player.currentItem?.status == .readyToPlay { lastKnownPositionMs = pos }
    }
  }

  private func emitState(_ state: [String: Any]) {
    lastEmittedPlaying = MiniPodJSON.bool(state["playing"]) ?? false
    lastEmittedBuffering = MiniPodJSON.bool(state["buffering"]) ?? false
    emitEvent("media-state", state)
    updateNowPlaying(state)
  }

  private func emitSleepTimerState(remainingMs: Int?) {
    emitEvent("sleep-timer-state", sleep.payload(remainingMs: remainingMs))
  }

  // MARK: Item lifecycle

  private func installItem(for spec: MiniPodTrackSpec, startMs: Int) {
    teardownItemObservers()
    ended = false
    itemFailed = false
    pendingSeekMs = nil
    seekGeneration += 1
    playIssued = false
    guard let asset = makeAsset(for: spec) else {
      player.replaceCurrentItem(with: nil)
      pendingStartMs = nil
      itemFailed = true
      let message =
        spec.isLocal
        ? "Local audio file not found: \(spec.uriOrPath)" : "Invalid audio URL: \(spec.uriOrPath)"
      let key = spec.episodeKey
      // Like an ExoPlayer source error: reported asynchronously after `mediaLoad` resolves.
      DispatchQueue.main.async { [weak self] in
        MainActor.assumeIsolated {
          guard let self, self.activeEpisodeKey == key, self.itemFailed else { return }
          self.emitError(code: spec.isLocal ? "not-found" : "invalid-url", message: message)
          self.emitCurrentState()
        }
      }
      return
    }
    let item = AVPlayerItem(asset: asset)
    item.audioTimePitchAlgorithm = .timeDomain
    // Local files are fully available: start immediately instead of buffering for stalls.
    player.automaticallyWaitsToMinimizeStalling = !asset.url.isFileURL
    pendingStartMs = startMs > 0 ? startMs : nil
    let itemID = ObjectIdentifier(item)
    itemObservations = [
      item.observe(\.status, options: [.new]) { @Sendable [weak self] _, _ in
        DispatchQueue.main.async { [weak self] in
          MainActor.assumeIsolated { self?.itemStatusChanged(itemID) }
        }
      },
      item.observe(\.duration, options: [.new]) { @Sendable [weak self] _, _ in
        DispatchQueue.main.async { [weak self] in
          MainActor.assumeIsolated { self?.itemDurationChanged(itemID) }
        }
      },
    ]
    let center = NotificationCenter.default
    itemNotificationTokens = [
      center.addObserver(
        forName: AVPlayerItem.didPlayToEndTimeNotification, object: item, queue: .main
      ) {
        @Sendable [weak self] _ in
        MainActor.assumeIsolated { self?.itemDidPlayToEnd(itemID) }
      },
      center.addObserver(
        forName: AVPlayerItem.failedToPlayToEndTimeNotification, object: item, queue: .main
      ) { @Sendable [weak self] note in
        let err = note.userInfo?[AVPlayerItemFailedToPlayToEndTimeErrorKey] as? NSError
        let message = err?.localizedDescription ?? "AVPlayer playback error"
        MainActor.assumeIsolated { self?.itemFailed(itemID, message: message) }
      },
    ]
    player.replaceCurrentItem(with: item)
  }

  private func makeAsset(for spec: MiniPodTrackSpec) -> AVURLAsset? {
    var options: [String: Any] = [:]
    let url: URL
    if spec.isLocal {
      guard let resolved = resolveLocalURL(spec.uriOrPath) else { return nil }
      url = resolved
    } else {
      guard let remote = URL(string: spec.uriOrPath), remote.scheme != nil else { return nil }
      url = remote
      if !spec.headers.isEmpty {
        // Basic Auth etc. (Android `ResolvingDataSource` additional headers).
        options["AVURLAssetHTTPHeaderFieldsKey"] = spec.headers
      }
    }
    if let mime = spec.mime, !mime.isEmpty, url.pathExtension.isEmpty {
      // Extension-less downloads / URLs: tell AVFoundation the container type.
      options[AVURLAssetOverrideMIMETypeKey] = mime
    }
    return AVURLAsset(url: url, options: options)
  }

  private func teardownItemObservers() {
    itemObservations.forEach { $0.invalidate() }
    itemObservations.removeAll()
    itemNotificationTokens.forEach { NotificationCenter.default.removeObserver($0) }
    itemNotificationTokens.removeAll()
  }

  private func isCurrent(_ itemID: ObjectIdentifier) -> AVPlayerItem? {
    guard let item = player.currentItem, ObjectIdentifier(item) == itemID else { return nil }
    return item
  }

  private func itemStatusChanged(_ itemID: ObjectIdentifier) {
    guard let item = isCurrent(itemID) else { return }
    switch item.status {
    case .readyToPlay:
      _ = resolveCurrentDurationMs()
      if let start = pendingStartMs {
        seekGeneration += 1
        let generation = seekGeneration
        let tolerance = activeTrackSpec?.isLocal == false ? CMTime(value: 1, timescale: 2) : .zero
        player.seek(
          to: Self.time(ms: start), toleranceBefore: tolerance, toleranceAfter: tolerance
        ) { @Sendable [weak self] _ in
          DispatchQueue.main.async { [weak self] in
            MainActor.assumeIsolated { self?.startSeekCompleted(itemID, generation: generation) }
          }
        }
      } else {
        startPlaybackIfWanted()
        emitCurrentState()
      }
    case .failed:
      itemFailed(itemID, message: item.error?.localizedDescription ?? "AVPlayer playback error")
    default:
      break
    }
  }

  private func startSeekCompleted(_ itemID: ObjectIdentifier, generation: Int) {
    guard isCurrent(itemID) != nil, generation == seekGeneration else { return }
    pendingStartMs = nil
    startPlaybackIfWanted()
    emitCurrentState()
  }

  private func seekCompleted(generation: Int) {
    guard generation == seekGeneration else { return }
    pendingSeekMs = nil
  }

  private func itemDurationChanged(_ itemID: ObjectIdentifier) {
    guard let item = isCurrent(itemID), item.status == .readyToPlay else { return }
    let before = lastKnownDurationMs
    let now = resolveCurrentDurationMs()
    if now > 0, now != before { emitCurrentState() }
  }

  private func startPlaybackIfWanted() {
    guard playWhenReady, let item = player.currentItem, item.status == .readyToPlay,
      pendingStartMs == nil, !ended, !itemFailed
    else { return }
    player.defaultRate = Float(speed)
    player.play()
    playIssued = true
  }

  private func itemFailed(_ itemID: ObjectIdentifier, message: String) {
    guard isCurrent(itemID) != nil, !itemFailed else { return }
    writeCurrentCheckpoint()
    itemFailed = true
    playWhenReady = false
    playIssued = false
    stopTickTimer()
    acquireFlush()
    emitError(code: "network", message: message)
    emitCurrentState()
  }

  private func emitError(code: String, message: String) {
    var payload: [String: Any] = ["error": ["code": code, "message": message]]
    if let activeEpisodeKey { payload["episodeKey"] = activeEpisodeKey }
    emitEvent("media-error", payload)
  }

  /// `AVPlayerItemDidPlayToEndTime`: journal completion, then auto-advance through the native
  /// queue (skipping remote items while offline) unless the sleep timer ends with the episode.
  private func itemDidPlayToEnd(_ itemID: ObjectIdentifier) {
    guard isCurrent(itemID) != nil, let finishedKey = activeEpisodeKey else { return }
    let finishedDuration = resolveCurrentDurationMs()
    lastKnownPositionMs = 0
    stopTickTimer()
    store.appendCompleted(
      episodeKey: finishedKey, durationMs: finishedDuration, wallMs: Self.nowWallMs())
    acquireFlush()

    let next = MiniPodPlaybackResumption.nextAutoAdvance(
      queue: queuedSpecs, activeKey: finishedKey, online: isOnline())
    if let next {
      let stopAfter = sleep.mode == .endOfEpisode
      if stopAfter {
        sleepTimer?.invalidate()
        sleepTimer = nil
        sleep = .off
        player.volume = 1
      }
      adopt(next, playWhenReady: !stopAfter)
      writeCurrentCheckpoint()
      if stopAfter {
        emitSleepTimerState(remainingMs: 0)
        emitEvent("media-ended", ["episodeKey": finishedKey])
      } else {
        emitEvent("media-ended", ["episodeKey": finishedKey, "autoAdvancedTo": next.episodeKey])
      }
      emitCurrentState()
      return
    }

    ended = true
    playWhenReady = false
    playIssued = false
    positionFromSeek = false
    player.pause()
    player.volume = 1
    sleepTimer?.invalidate()
    sleepTimer = nil
    if sleep.mode != .off {
      sleep = .off
      emitSleepTimerState(remainingMs: 0)
    }
    emitEvent("media-ended", ["episodeKey": finishedKey])
    emitCurrentState()
  }

  /// Makes a queued episode the active one (auto-advance / end-of-episode sleep).
  private func adopt(_ spec: MiniPodTrackSpec, playWhenReady play: Bool) {
    activeEpisodeKey = spec.episodeKey
    activeTrackSpec = spec
    positionFromSeek = false
    lastKnownPositionMs = spec.startMs
    lastKnownDurationMs =
      durationHints[spec.episodeKey] ?? (spec.durationMs > 0 ? spec.durationMs : 0)
    playWhenReady = play
    installItem(for: spec, startMs: spec.startMs)
  }

  /// Re-loads the last active track (failed item, or cold start from `lastTrack` + `current` +
  /// `lastQueue`) at the last checkpointed position. Returns `true` if a track was restored.
  @discardableResult
  public func restoreLastTrackIfNeeded() -> Bool {
    guard needsRestore else { return false }
    let plan: MiniPodResumptionPlan
    if let spec = activeTrackSpec {
      let upcoming = MiniPodPlaybackResumption.upcomingAfter(
        queue: queuedSpecs, activeKey: spec.episodeKey, online: isOnline())
      let hinted = durationHints[spec.episodeKey] ?? 0
      plan = MiniPodResumptionPlan(
        spec: spec, positionMs: lastKnownPositionMs,
        durationMs: hinted > 0 ? hinted : spec.durationMs, speed: speed, upcoming: upcoming)
    } else if let persisted = store.resolveResumption(online: isOnline()) {
      plan = persisted
    } else {
      return false
    }
    activeTrackSpec = plan.spec
    activeEpisodeKey = plan.spec.episodeKey
    positionFromSeek = false
    lastKnownDurationMs = plan.durationMs
    if plan.durationMs > 0 { durationHints[plan.spec.episodeKey] = plan.durationMs }
    lastKnownPositionMs = plan.positionMs
    queuedSpecs = plan.upcoming
    for next in plan.upcoming where next.durationMs > 0 {
      durationHints[next.episodeKey] = next.durationMs
    }
    speed = MiniPodPlaybackResumption.clampSpeed(plan.speed)
    player.defaultRate = Float(speed)
    installItem(for: plan.spec, startMs: plan.positionMs)
    return true
  }

  // MARK: Player observation

  private func observePlayer() {
    playerObservations = [
      player.observe(\.timeControlStatus, options: [.new]) { @Sendable [weak self] _, _ in
        DispatchQueue.main.async { [weak self] in
          MainActor.assumeIsolated { self?.timeControlStatusChanged() }
        }
      }
    ]
  }

  /// The current item stopped at its end: `AVPlayerItemDidPlayToEndTime` (auto-advance / ended)
  /// owns this transition, so no intermediate "paused near the end" state is emitted.
  private var isAtItemEnd: Bool {
    guard let item = player.currentItem, item.status == .readyToPlay, !ended else { return false }
    let dur = item.duration.seconds
    let pos = item.currentTime().seconds
    return dur.isFinite && dur > 0 && pos.isFinite && pos >= dur - 0.25
  }

  private func timeControlStatusChanged() {
    let playing = isPlayingNow
    if !playing, player.timeControlStatus == .paused, playIssued, isAtItemEnd {
      stopTickTimer()
      return
    }
    if playing {
      startTickTimer()
    } else {
      stopTickTimer()
      if player.timeControlStatus == .paused, playIssued, playWhenReady, !ended, !itemFailed,
        pendingStartMs == nil, pendingSeekMs == nil, player.currentItem?.status == .readyToPlay
      {
        // Paused by the system (e.g. audio route lost) rather than by us.
        playWhenReady = false
        playIssued = false
      }
      if lastEmittedPlaying, !ended, activeEpisodeKey != nil {
        writeCurrentCheckpoint()
        acquireFlush()
      }
    }
    if playing != lastEmittedPlaying || isBufferingNow != lastEmittedBuffering {
      emitCurrentState()
    }
  }

  private func startTickTimer() {
    guard tickTimer == nil else { return }
    let timer = Timer(timeInterval: Self.stateTickInterval, repeats: true) {
      @Sendable [weak self] _ in
      MainActor.assumeIsolated { self?.tick() }
    }
    RunLoop.main.add(timer, forMode: .common)
    tickTimer = timer
  }

  private func stopTickTimer() {
    tickTimer?.invalidate()
    tickTimer = nil
  }

  private func tick() {
    guard isPlayingNow else {
      stopTickTimer()
      return
    }
    // Playback advanced since any explicit seek.
    positionFromSeek = false
    if isAppActive() {
      emitCurrentState()
    } else {
      // Background: the `WKWebView` is suspended, so don't queue a `media-state` every second
      // (it would replay stale positions on resume). Keep Now Playing + checkpoints current;
      // play / pause / ended / auto-advance transitions are still emitted.
      refreshLastKnownPosition()
      updateNowPlaying(buildUnstampedState())
    }
    if Self.nowUptime() - lastJournalWriteUptime >= Self.journalCheckpointInterval {
      writeCurrentCheckpoint()
    }
  }

  // MARK: Sleep timer

  private func computeSleepRemainingMs() -> Int? {
    sleep.remainingMs(
      nowUptime: Self.nowUptime(), positionMs: currentPositionMs(),
      durationMs: resolveCurrentDurationMs(), speed: speed)
  }

  private func sleepTick() {
    guard sleep.mode != .off else {
      sleepTimer?.invalidate()
      sleepTimer = nil
      return
    }
    let remaining = computeSleepRemainingMs()
    if let remaining, remaining <= 0 {
      expireSleepTimer()
      return
    }
    let volume = MiniPodSleepTimer.fadeVolume(remainingMs: remaining)
    if volume < 1 || player.volume < 1 { player.volume = volume }
    let now = Self.nowUptime()
    if now - lastSleepEmitUptime >= 1.0 {
      lastSleepEmitUptime = now
      emitSleepTimerState(remainingMs: remaining)
    }
  }

  private func expireSleepTimer() {
    sleepTimer?.invalidate()
    sleepTimer = nil
    sleep = .off
    playWhenReady = false
    playIssued = false
    player.pause()
    player.volume = 1
    writeCurrentCheckpoint()
    acquireFlush()
    emitSleepTimerState(remainingMs: 0)
    emitCurrentState()
  }

  // MARK: Journal

  private func writeCurrentCheckpoint() {
    guard let key = activeEpisodeKey else { return }
    if ended {
      // Finished episodes live in `completed`; never re-write a `positionMs: 0` checkpoint.
      lastKnownPositionMs = 0
      return
    }
    var pos = currentPositionMs()
    if pos == 0, itemFailed || player.currentItem == nil, lastKnownPositionMs > 0 {
      pos = lastKnownPositionMs
    }
    lastKnownPositionMs = pos
    lastJournalWriteUptime = Self.nowUptime()
    store.writeCheckpoint(
      episodeKey: key, positionMs: pos, durationMs: resolveCurrentDurationMs(),
      wallMs: Self.nowWallMs(), seeked: positionFromSeek, lastTrack: activeTrackSpec, speed: speed)
  }

  // MARK: Background flush window (Android 15 s `PARTIAL_WAKE_LOCK`)

  private func acquireFlush() {
    guard integratesWithSystem else { return }
    releaseFlush()
    flushTask = UIApplication.shared.beginBackgroundTask(withName: "MiniPod:SyncFlush") {
      @Sendable [weak self] in
      DispatchQueue.main.async { [weak self] in
        MainActor.assumeIsolated { self?.releaseFlush() }
      }
    }
    let timer = Timer(timeInterval: Self.flushGraceInterval, repeats: false) {
      @Sendable [weak self] _ in
      MainActor.assumeIsolated { self?.releaseFlush() }
    }
    RunLoop.main.add(timer, forMode: .common)
    flushReleaseTimer = timer
  }

  private func releaseFlush() {
    flushReleaseTimer?.invalidate()
    flushReleaseTimer = nil
    if flushTask != .invalid {
      UIApplication.shared.endBackgroundTask(flushTask)
      flushTask = .invalid
    }
  }

  // MARK: Audio session, interruptions, route changes

  private func configureAudioSessionCategory() {
    try? AVAudioSession.sharedInstance().setCategory(.playback, mode: .spokenAudio, options: [])
  }

  private func activateAudioSession() {
    guard integratesWithSystem else { return }
    configureAudioSessionCategory()
    try? AVAudioSession.sharedInstance().setActive(true)
  }

  private func observeSystemNotifications() {
    let center = NotificationCenter.default
    notificationTokens.append(
      center.addObserver(
        forName: AVAudioSession.interruptionNotification, object: nil, queue: .main
      ) { @Sendable [weak self] note in
        let typeRaw = (note.userInfo?[AVAudioSessionInterruptionTypeKey] as? NSNumber)?.uintValue
        let optsRaw = (note.userInfo?[AVAudioSessionInterruptionOptionKey] as? NSNumber)?.uintValue
        MainActor.assumeIsolated { self?.handleInterruption(typeRaw: typeRaw, optionsRaw: optsRaw) }
      })
    notificationTokens.append(
      center.addObserver(
        forName: AVAudioSession.routeChangeNotification, object: nil, queue: .main
      ) { @Sendable [weak self] note in
        let reasonRaw = (note.userInfo?[AVAudioSessionRouteChangeReasonKey] as? NSNumber)?.uintValue
        MainActor.assumeIsolated { self?.handleRouteChange(reasonRaw: reasonRaw) }
      })
    for name in [
      UIApplication.didEnterBackgroundNotification, UIApplication.willTerminateNotification,
    ] {
      notificationTokens.append(
        center.addObserver(forName: name, object: nil, queue: .main) { @Sendable [weak self] _ in
          MainActor.assumeIsolated { self?.writeCurrentCheckpoint() }
        })
    }
    // No proactive `media-state` on `didBecomeActive`: the WebView's foreground catch-up
    // (`capacitor-host.ts` `runForegroundCatchUp`) peeks the journal first and then reads the state
    // via `mediaGetState`, so a background auto-advance is reported as a completion, never as a
    // notification "next" skip.
  }

  private func handleInterruption(typeRaw: UInt?, optionsRaw: UInt?) {
    guard let typeRaw, let type = AVAudioSession.InterruptionType(rawValue: typeRaw) else { return }
    switch type {
    case .began:
      wasPlayingBeforeInterruption = playWhenReady
      if playWhenReady { pause() }
    case .ended:
      let options = AVAudioSession.InterruptionOptions(rawValue: optionsRaw ?? 0)
      if wasPlayingBeforeInterruption, options.contains(.shouldResume) { play() }
      wasPlayingBeforeInterruption = false
    @unknown default:
      break
    }
  }

  private func handleRouteChange(reasonRaw: UInt?) {
    guard let reasonRaw, let reason = AVAudioSession.RouteChangeReason(rawValue: reasonRaw) else {
      return
    }
    // Headphones unplugged / Bluetooth disconnected (Android `AudioBecomingNoisy`).
    if reason == .oldDeviceUnavailable, playWhenReady || isPlayingNow {
      pause()
    }
  }

  // MARK: Lock screen / Control Center / headset (`MPRemoteCommandCenter`)

  private func registerRemoteCommands() {
    let center = MPRemoteCommandCenter.shared()
    func add(
      _ command: MPRemoteCommand,
      _ handler: @escaping @MainActor (MPRemoteCommandEvent) -> MPRemoteCommandHandlerStatus
    ) {
      command.isEnabled = true
      let target = command.addTarget { @Sendable event in
        let box = UncheckedEvent(event)
        if Thread.isMainThread {
          return MainActor.assumeIsolated { handler(box.event) }
        }
        DispatchQueue.main.async { MainActor.assumeIsolated { _ = handler(box.event) } }
        return .success
      }
      remoteTargets.append((command, target))
    }
    add(center.playCommand) { [weak self] _ in self?.remotePlay() ?? .commandFailed }
    add(center.pauseCommand) { [weak self] _ in
      guard let self else { return .commandFailed }
      self.pause()
      return .success
    }
    add(center.togglePlayPauseCommand) { [weak self] _ in
      guard let self else { return .commandFailed }
      if self.playWhenReady || self.isPlayingNow {
        self.pause()
        return .success
      }
      return self.remotePlay()
    }
    center.skipBackwardCommand.preferredIntervals = [NSNumber(value: Self.seekBackMs / 1000)]
    add(center.skipBackwardCommand) { [weak self] _ in
      self?.remoteSeek(by: -Self.seekBackMs) ?? .commandFailed
    }
    center.skipForwardCommand.preferredIntervals = [NSNumber(value: Self.seekForwardMs / 1000)]
    add(center.skipForwardCommand) { [weak self] _ in
      self?.remoteSeek(by: Self.seekForwardMs) ?? .commandFailed
    }
    add(center.changePlaybackPositionCommand) { [weak self] event in
      guard let self, let e = event as? MPChangePlaybackPositionCommandEvent else {
        return .commandFailed
      }
      return self.remoteSeek(toMs: Int((e.positionTime * 1000).rounded()))
    }
    // Rewind -10 s | Play/Pause | Fast-forward +30 s only: no track skipping (Android parity).
    center.nextTrackCommand.isEnabled = false
    center.previousTrackCommand.isEnabled = false
    center.seekForwardCommand.isEnabled = false
    center.seekBackwardCommand.isEnabled = false
  }

  private func remotePlay() -> MPRemoteCommandHandlerStatus {
    play()
    return activeEpisodeKey == nil ? .noActionableNowPlayingItem : .success
  }

  private func remoteSeek(by deltaMs: Int) -> MPRemoteCommandHandlerStatus {
    if needsRestore { restoreLastTrackIfNeeded() }
    guard activeEpisodeKey != nil else { return .noActionableNowPlayingItem }
    return remoteSeek(toMs: currentPositionMs() + deltaMs)
  }

  private func remoteSeek(toMs: Int) -> MPRemoteCommandHandlerStatus {
    seek(toMs: toMs)
    return activeEpisodeKey == nil ? .noActionableNowPlayingItem : .success
  }

  // MARK: Now Playing

  private func updateNowPlaying(_ state: [String: Any]) {
    guard integratesWithSystem else { return }
    let center = MPNowPlayingInfoCenter.default()
    guard let spec = activeTrackSpec, activeEpisodeKey != nil else {
      center.nowPlayingInfo = nil
      return
    }
    var info: [String: Any] = [
      MPMediaItemPropertyTitle: spec.title,
      MPNowPlayingInfoPropertyMediaType: MPNowPlayingInfoMediaType.audio.rawValue,
      MPNowPlayingInfoPropertyElapsedPlaybackTime:
        Double(MiniPodJSON.int(state["positionMs"]) ?? 0) / 1000,
      MPNowPlayingInfoPropertyPlaybackRate: (MiniPodJSON.bool(state["playing"]) ?? false)
        ? speed : 0,
      MPNowPlayingInfoPropertyDefaultPlaybackRate: speed,
    ]
    if let artist = spec.artist, !artist.isEmpty { info[MPMediaItemPropertyArtist] = artist }
    if let album = spec.album, !album.isEmpty { info[MPMediaItemPropertyAlbumTitle] = album }
    if let dur = MiniPodJSON.int(state["durationMs"]), dur > 0 {
      info[MPMediaItemPropertyPlaybackDuration] = Double(dur) / 1000
    }
    if let image = artworkImage, artworkURLString == spec.artworkUrl {
      info[MPMediaItemPropertyArtwork] = Self.artwork(image)
    }
    center.nowPlayingInfo = info
    loadArtworkIfNeeded(spec.artworkUrl)
  }

  private func loadArtworkIfNeeded(_ urlString: String?) {
    guard urlString != artworkURLString else { return }
    artworkTask?.cancel()
    artworkTask = nil
    artworkURLString = urlString
    artworkImage = nil
    guard let urlString, !urlString.isEmpty, !urlString.hasPrefix("data:"),
      let url = URL(string: urlString)
    else { return }
    let task = URLSession.shared.dataTask(with: url) { @Sendable [weak self] data, _, _ in
      guard let data, let image = UIImage(data: data) else { return }
      let box = UncheckedImage(image)
      DispatchQueue.main.async { [weak self] in
        MainActor.assumeIsolated { self?.artworkLoaded(box.image, for: urlString) }
      }
    }
    artworkTask = task
    task.resume()
  }

  private func artworkLoaded(_ image: UIImage, for urlString: String) {
    guard artworkURLString == urlString else { return }
    artworkImage = image
    artworkTask = nil
    guard integratesWithSystem, activeTrackSpec?.artworkUrl == urlString,
      var info = MPNowPlayingInfoCenter.default().nowPlayingInfo
    else { return }
    info[MPMediaItemPropertyArtwork] = Self.artwork(image)
    MPNowPlayingInfoCenter.default().nowPlayingInfo = info
  }

  private nonisolated static func artwork(_ image: UIImage) -> MPMediaItemArtwork {
    let box = UncheckedImage(image)
    return MPMediaItemArtwork(boundsSize: image.size) { @Sendable _ in box.image }
  }

  // MARK: Clocks

  static func nowWallMs() -> Int { Int((Date().timeIntervalSince1970 * 1000).rounded()) }
  static func nowUptime() -> TimeInterval { ProcessInfo.processInfo.systemUptime }
  static func time(ms: Int) -> CMTime { CMTime(value: CMTimeValue(max(0, ms)), timescale: 1000) }
}

/// Sendable carriers for framework objects handed between queues (main-thread use only).
private final class UncheckedImage: @unchecked Sendable {
  let image: UIImage
  init(_ image: UIImage) { self.image = image }
}

private final class UncheckedEvent: @unchecked Sendable {
  let event: MPRemoteCommandEvent
  init(_ event: MPRemoteCommandEvent) { self.event = event }
}
