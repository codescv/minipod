import Foundation

/// Stable feed identifier: `"f_" + sha1(schemeLessCanonical(url))` (MiniPod ARCHITECTURE.md §4.1.3).
public typealias FeedKey = String
/// Stable episode identifier: `"e_" + sha1(feedKey + "\n" + identity)` (MiniPod ARCHITECTURE.md §7.2).
public typealias EpisodeKey = String
/// Device identifier, e.g. `d_0123abcd...`.
public typealias DeviceId = String
/// Hybrid-logical-clock milliseconds.
public typealias HlcMs = Int64
/// Wall-clock epoch milliseconds.
public typealias EpochMs = Int64

/// Shared MiniPod tunables, mirrored from `packages/core/src/types.ts`.
public enum MiniPodConstants {
  public static let skipBackMs: Int64 = 15_000
  public static let skipForwardMs: Int64 = 30_000
  public static let resumeRewindMs: Int64 = 3_000
  public static let completionTailMs: Int64 = 1_000
  public static let localProgressIntervalMs: Int64 = 5_000
  public static let hlcMaxForwardSkewMs: Int64 = 5 * 60_000
  public static let tombstoneTtlSubscriptionsMs: Int64 = 180 * 24 * 60 * 60_000
  public static let tombstoneTtlQueueMs: Int64 = 30 * 24 * 60 * 60_000
  public static let progressMaxEntries = 50_000
  public static let queueMaxEntries = 1_000
  public static let subscriptionsMaxEntries = 5_000
  public static let minSpeed: Double = 0.5
  public static let maxSpeed: Double = 3.0
  /// MiniPod's quick-cycle presets; the iOS speed sheet also offers fine-grained 0.5x–3.0x.
  public static let speedPresets: [Double] = [0.8, 1.0, 1.5]
  public static let fineSpeedSteps: [Double] = [
    0.5, 0.75, 0.8, 0.9, 1.0, 1.1, 1.25, 1.5, 1.75, 2.0, 2.25, 2.5, 3.0,
  ]
}

/// Builds a URL from components without force-unwrapping (malformed input throws).
public enum SafeURL {
  public static func make(_ base: String, query: [(String, String)] = []) throws -> URL {
    guard var comps = URLComponents(string: base) else {
      throw MiniPodError(.invalidURL, "Invalid URL: \(base)")
    }
    if !query.isEmpty { comps.queryItems = query.map { URLQueryItem(name: $0.0, value: $0.1) } }
    guard let url = comps.url, url.scheme != nil else {
      throw MiniPodError(.invalidURL, "Invalid URL: \(base)")
    }
    return url
  }

  /// Percent-encodes a single path segment (e.g. a server-returned file id).
  public static func segment(_ raw: String) -> String {
    var allowed = CharacterSet.urlPathAllowed
    allowed.remove(charactersIn: "/?#")
    return raw.addingPercentEncoding(withAllowedCharacters: allowed) ?? ""
  }
}

/// Overflow-safe seconds/ms conversion: `nil` for NaN, infinities and values outside `Int64`
/// (malformed feeds / sync files must never trap).
public enum SafeTime {
  static let limit = 9.0e15  // ~285k years in ms; far beyond any real media timestamp

  public static func ms(fromSeconds seconds: Double) -> Int64? {
    int64(seconds * 1000)
  }

  public static func int64(_ value: Double) -> Int64? {
    guard value.isFinite, abs(value) < limit else { return nil }
    return Int64(value.rounded())
  }
}

public enum MediaType: String, Codable, Sendable, Equatable {
  case audio = "AUDIO"
  case video = "VIDEO"
  case unknown = "UNKNOWN"
}

public enum FeedType: String, Codable, Sendable, Equatable {
  case rss20
  case rss091
  case atom
  case rdf
}

public enum ProgressState: String, Codable, Sendable, Equatable, CaseIterable {
  case new = "NEW"
  case inProgress = "IN_PROGRESS"
  case played = "PLAYED"

  /// `PLAYED > IN_PROGRESS > NEW`, used for identical-HLC tie-breaks (§7.5).
  public var rank: Int {
    switch self {
    case .new: return 0
    case .inProgress: return 1
    case .played: return 2
    }
  }
}

public enum ChapterSource: String, Codable, Sendable, Equatable {
  case podcastIndexJSON = "PI_JSON"
  case psc = "PSC"
  case id3 = "ID3"
  case vorbis = "VORBIS"
  case mp4 = "MP4"
}

public struct Chapter: Codable, Sendable, Equatable, Hashable {
  public var startMs: Int64
  public var endMs: Int64?
  public var title: String
  public var url: String?
  public var imageUrl: String?
  public var source: ChapterSource

  public init(
    startMs: Int64, endMs: Int64? = nil, title: String, url: String? = nil, imageUrl: String? = nil,
    source: ChapterSource
  ) {
    self.startMs = startMs
    self.endMs = endMs
    self.title = title
    self.url = url
    self.imageUrl = imageUrl
    self.source = source
  }
}

public struct FundingLink: Codable, Sendable, Equatable, Hashable {
  public var url: String
  public var message: String

  public init(url: String, message: String) {
    self.url = url
    self.message = message
  }
}

public struct TranscriptLink: Codable, Sendable, Equatable, Hashable {
  public var url: String
  public var type: String
  public var language: String?

  public init(url: String, type: String, language: String? = nil) {
    self.url = url
    self.type = type
    self.language = language
  }
}

/// One parsed `<item>` / `<entry>`.
public struct ParsedEpisode: Codable, Sendable, Equatable {
  public var identity: String
  public var guid: String?
  public var title: String
  public var descriptionHTML: String?
  public var link: String?
  public var imageUrl: String?
  public var pubDate: EpochMs?
  public var durationMs: Int64?
  public var enclosureUrl: String?
  public var enclosureMime: String?
  public var enclosureSize: Int64?
  public var mediaType: MediaType
  public var chaptersUrl: String?
  public var chaptersType: String?
  public var transcripts: [TranscriptLink]
  public var funding: [FundingLink]
  public var chapters: [Chapter]
  public var season: Int?
  public var episodeNumber: Int?
  public var explicit: Bool?

  public init(
    identity: String, guid: String? = nil, title: String, descriptionHTML: String? = nil,
    link: String? = nil, imageUrl: String? = nil, pubDate: EpochMs? = nil,
    durationMs: Int64? = nil, enclosureUrl: String? = nil, enclosureMime: String? = nil,
    enclosureSize: Int64? = nil, mediaType: MediaType = .unknown, chaptersUrl: String? = nil,
    chaptersType: String? = nil, transcripts: [TranscriptLink] = [], funding: [FundingLink] = [],
    chapters: [Chapter] = [], season: Int? = nil, episodeNumber: Int? = nil, explicit: Bool? = nil
  ) {
    self.identity = identity
    self.guid = guid
    self.title = title
    self.descriptionHTML = descriptionHTML
    self.link = link
    self.imageUrl = imageUrl
    self.pubDate = pubDate
    self.durationMs = durationMs
    self.enclosureUrl = enclosureUrl
    self.enclosureMime = enclosureMime
    self.enclosureSize = enclosureSize
    self.mediaType = mediaType
    self.chaptersUrl = chaptersUrl
    self.chaptersType = chaptersType
    self.transcripts = transcripts
    self.funding = funding
    self.chapters = chapters
    self.season = season
    self.episodeNumber = episodeNumber
    self.explicit = explicit
  }

  /// Preferred transcript by MiniPod's ranking: JSON > VTT > SRT > anything else (HTML last).
  public var preferredTranscript: TranscriptLink? {
    func rank(_ t: TranscriptLink) -> Int {
      let type = t.type.lowercased()
      if type.contains("json") { return 0 }
      if type.contains("vtt") { return 1 }
      if type.contains("srt") || type.contains("subrip") { return 2 }
      if type.contains("html") { return 4 }
      return 3
    }
    return transcripts.min { rank($0) < rank($1) }
  }
}

/// A fully parsed podcast feed.
public struct ParsedFeed: Codable, Sendable, Equatable {
  public var type: FeedType
  public var title: String
  public var author: String?
  public var descriptionHTML: String?
  public var link: String?
  public var imageUrl: String?
  public var language: String?
  public var funding: [FundingLink]
  public var newFeedUrl: String?
  public var nextPageUrl: String?
  public var episodes: [ParsedEpisode]

  public init(
    type: FeedType, title: String, author: String? = nil, descriptionHTML: String? = nil,
    link: String? = nil, imageUrl: String? = nil, language: String? = nil,
    funding: [FundingLink] = [], newFeedUrl: String? = nil, nextPageUrl: String? = nil,
    episodes: [ParsedEpisode] = []
  ) {
    self.type = type
    self.title = title
    self.author = author
    self.descriptionHTML = descriptionHTML
    self.link = link
    self.imageUrl = imageUrl
    self.language = language
    self.funding = funding
    self.newFeedUrl = newFeedUrl
    self.nextPageUrl = nextPageUrl
    self.episodes = episodes
  }
}

/// Persisted subscription / feed row.
public struct Podcast: Codable, Sendable, Equatable, Identifiable, Hashable {
  public var feedKey: FeedKey
  public var url: String
  public var title: String
  public var author: String?
  public var descriptionHTML: String?
  public var imageUrl: String?
  public var link: String?
  public var funding: [FundingLink]
  public var subscribed: Bool
  public var lastRefreshedAt: EpochMs?
  public var settings: PodcastPlaybackSettings

  public var id: FeedKey { feedKey }

  public init(
    feedKey: FeedKey, url: String, title: String, author: String? = nil,
    descriptionHTML: String? = nil, imageUrl: String? = nil, link: String? = nil,
    funding: [FundingLink] = [], subscribed: Bool = true, lastRefreshedAt: EpochMs? = nil,
    settings: PodcastPlaybackSettings = PodcastPlaybackSettings()
  ) {
    self.feedKey = feedKey
    self.url = url
    self.title = title
    self.author = author
    self.descriptionHTML = descriptionHTML
    self.imageUrl = imageUrl
    self.link = link
    self.funding = funding
    self.subscribed = subscribed
    self.lastRefreshedAt = lastRefreshedAt
    self.settings = settings
  }
}

/// Persisted episode row.
public struct Episode: Codable, Sendable, Equatable, Identifiable, Hashable {
  public var episodeKey: EpisodeKey
  public var feedKey: FeedKey
  public var identity: String
  public var title: String
  public var feedTitle: String?
  public var descriptionHTML: String?
  public var link: String?
  public var imageUrl: String?
  public var pubDate: EpochMs?
  public var durationMs: Int64?
  public var enclosureUrl: String?
  public var enclosureMime: String?
  public var enclosureSize: Int64?
  public var mediaType: MediaType
  public var chaptersUrl: String?
  public var transcripts: [TranscriptLink]
  public var funding: [FundingLink]
  public var chapters: [Chapter]

  public var id: EpisodeKey { episodeKey }

  public init(
    episodeKey: EpisodeKey, feedKey: FeedKey, identity: String, title: String,
    feedTitle: String? = nil, descriptionHTML: String? = nil, link: String? = nil,
    imageUrl: String? = nil, pubDate: EpochMs? = nil, durationMs: Int64? = nil,
    enclosureUrl: String? = nil, enclosureMime: String? = nil, enclosureSize: Int64? = nil,
    mediaType: MediaType = .audio, chaptersUrl: String? = nil, transcripts: [TranscriptLink] = [],
    funding: [FundingLink] = [], chapters: [Chapter] = []
  ) {
    self.episodeKey = episodeKey
    self.feedKey = feedKey
    self.identity = identity
    self.title = title
    self.feedTitle = feedTitle
    self.descriptionHTML = descriptionHTML
    self.link = link
    self.imageUrl = imageUrl
    self.pubDate = pubDate
    self.durationMs = durationMs
    self.enclosureUrl = enclosureUrl
    self.enclosureMime = enclosureMime
    self.enclosureSize = enclosureSize
    self.mediaType = mediaType
    self.chaptersUrl = chaptersUrl
    self.transcripts = transcripts
    self.funding = funding
    self.chapters = chapters
  }

  public init(parsed: ParsedEpisode, feedKey: FeedKey, feedTitle: String?, feedImageUrl: String?) {
    self.init(
      episodeKey: MiniPodIdentity.episodeKey(feedKey: feedKey, identity: parsed.identity),
      feedKey: feedKey,
      identity: parsed.identity,
      title: parsed.title,
      feedTitle: feedTitle,
      descriptionHTML: parsed.descriptionHTML,
      link: parsed.link,
      imageUrl: parsed.imageUrl ?? feedImageUrl,
      pubDate: parsed.pubDate,
      durationMs: parsed.durationMs,
      enclosureUrl: parsed.enclosureUrl,
      enclosureMime: parsed.enclosureMime,
      enclosureSize: parsed.enclosureSize,
      mediaType: parsed.mediaType,
      chaptersUrl: parsed.chaptersUrl,
      transcripts: parsed.transcripts,
      funding: parsed.funding,
      chapters: parsed.chapters)
  }

  /// Materialises a placeholder episode from a synced queue stub (§7.1).
  public init(stub: QueueStub, episodeKey: EpisodeKey, feedKey: FeedKey) {
    self.init(
      episodeKey: episodeKey, feedKey: feedKey, identity: stub.identity, title: stub.title,
      feedTitle: stub.feedTitle, imageUrl: stub.imageUrl, pubDate: stub.pubDate,
      durationMs: stub.durationMs, enclosureUrl: stub.enclosureUrl,
      enclosureMime: stub.enclosureMime,
      mediaType: MimeTypes.mediaType(mime: stub.enclosureMime, url: stub.enclosureUrl))
  }
}

/// Local progress record (mirrors `ProgressRecord`).
public struct ProgressRecord: Codable, Sendable, Equatable, Hashable {
  public var episodeKey: EpisodeKey
  public var feedKey: FeedKey
  public var positionMs: Int64
  public var durationMs: Int64?
  public var state: ProgressState
  public var playedAt: HlcMs?
  public var updatedAt: HlcMs
  public var deviceId: DeviceId

  public init(
    episodeKey: EpisodeKey, feedKey: FeedKey, positionMs: Int64, durationMs: Int64? = nil,
    state: ProgressState, playedAt: HlcMs? = nil, updatedAt: HlcMs, deviceId: DeviceId
  ) {
    self.episodeKey = episodeKey
    self.feedKey = feedKey
    self.positionMs = positionMs
    self.durationMs = durationMs
    self.state = state
    self.playedAt = playedAt
    self.updatedAt = updatedAt
    self.deviceId = deviceId
  }
}

/// Enough to render and stream a queued episode on a device that has not fetched the feed (§7.1).
public struct QueueStub: Codable, Sendable, Equatable, Hashable {
  public var identity: String
  public var title: String
  public var feedTitle: String?
  public var feedUrl: String
  public var enclosureUrl: String?
  public var enclosureMime: String?
  public var durationMs: Int64?
  public var imageUrl: String?
  public var pubDate: EpochMs?

  public init(
    identity: String, title: String, feedTitle: String? = nil, feedUrl: String,
    enclosureUrl: String? = nil, enclosureMime: String? = nil, durationMs: Int64? = nil,
    imageUrl: String? = nil, pubDate: EpochMs? = nil
  ) {
    self.identity = identity
    self.title = title
    self.feedTitle = feedTitle
    self.feedUrl = feedUrl
    self.enclosureUrl = enclosureUrl
    self.enclosureMime = enclosureMime
    self.durationMs = durationMs
    self.imageUrl = imageUrl
    self.pubDate = pubDate
  }

  public init(episode: Episode, feedUrl: String) {
    self.init(
      identity: episode.identity, title: episode.title, feedTitle: episode.feedTitle,
      feedUrl: feedUrl, enclosureUrl: episode.enclosureUrl, enclosureMime: episode.enclosureMime,
      durationMs: episode.durationMs, imageUrl: episode.imageUrl, pubDate: episode.pubDate)
  }
}

/// Local queue entry (mirrors `QueueEntry`); order = `(pos, addedAt, episodeKey)`.
public struct QueueEntry: Codable, Sendable, Equatable, Hashable {
  public var episodeKey: EpisodeKey
  public var feedKey: FeedKey
  public var pos: String
  public var addedAt: HlcMs
  public var updatedAt: HlcMs
  public var removed: Bool
  public var deviceId: DeviceId
  public var stub: QueueStub?

  public init(
    episodeKey: EpisodeKey, feedKey: FeedKey, pos: String, addedAt: HlcMs, updatedAt: HlcMs,
    removed: Bool, deviceId: DeviceId, stub: QueueStub? = nil
  ) {
    self.episodeKey = episodeKey
    self.feedKey = feedKey
    self.pos = pos
    self.addedAt = addedAt
    self.updatedAt = updatedAt
    self.removed = removed
    self.deviceId = deviceId
    self.stub = stub
  }
}

/// Per-podcast playback rules (AntennaPod "feed preferences" parity).
public struct PodcastPlaybackSettings: Codable, Sendable, Equatable, Hashable {
  /// `nil` = follow the global default speed.
  public var customSpeed: Double?
  public var skipIntroSeconds: Int
  public var skipOutroSeconds: Int
  public var autoDownload: Bool

  public init(
    customSpeed: Double? = nil, skipIntroSeconds: Int = 0, skipOutroSeconds: Int = 0,
    autoDownload: Bool = false
  ) {
    self.customSpeed = customSpeed
    self.skipIntroSeconds = skipIntroSeconds
    self.skipOutroSeconds = skipOutroSeconds
    self.autoDownload = autoDownload
  }
}

public struct SearchResult: Codable, Sendable, Equatable, Hashable, Identifiable {
  public var title: String
  public var author: String?
  public var feedUrl: String
  public var imageUrl: String?
  public var source: String
  public var episodeCount: Int?

  public var id: String { feedUrl }

  public init(
    title: String, author: String? = nil, feedUrl: String, imageUrl: String? = nil,
    source: String, episodeCount: Int? = nil
  ) {
    self.title = title
    self.author = author
    self.feedUrl = feedUrl
    self.imageUrl = imageUrl
    self.source = source
    self.episodeCount = episodeCount
  }
}

public struct MiniPodError: Error, Equatable, CustomStringConvertible, Sendable {
  public enum Code: String, Sendable {
    case invalidURL = "invalid-url"
    case invalidArgument = "invalid-argument"
    case feedParse = "feed-parse"
    case network = "network"
    case syncConflict = "sync-conflict"
    case syncAuth = "sync-auth"
    case syncSchema = "sync-schema"
    case notFound = "not-found"
  }

  public let code: Code
  public let message: String

  public init(_ code: Code, _ message: String) {
    self.code = code
    self.message = message
  }

  public var description: String { "[\(code.rawValue)] \(message)" }
}
