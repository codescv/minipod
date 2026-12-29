import Foundation
import Security

/// User preferences persisted alongside the library.
public struct AppSettings: Codable, Sendable, Equatable {
  public enum SyncBackend: String, Codable, Sendable, CaseIterable {
    case none, folder, webdav, googleDrive
  }

  public var globalSpeed: Double = 1.0
  public var skipForwardSeconds: Int = 30
  public var skipBackSeconds: Int = 15
  public var autoRemoveFinished: Bool = true
  public var autoDeletePlayedDownloads: Bool = true
  public var autoDownloadNewEpisodes: Bool = false
  public var wifiOnlyDownloads: Bool = true
  public var subscriptionsGrid: Bool = true
  public var country: String = "us"
  public var podcastIndexKey: String = ""
  public var podcastIndexSecret: String = ""
  public var deviceName: String = "iPhone"
  public var syncBackend: SyncBackend = .none
  public var syncFolderBookmark: Data?
  public var webdavURL: String = ""
  public var webdavUser: String = ""
  public var webdavPassword: String = ""
  public var googleClientId: String = ""
  public var googleRefreshToken: String = ""
  public var lastSyncAt: EpochMs?
  public var lastAutoRefreshAt: EpochMs?
  public var inboxClearedCutoffMs: EpochMs = 0

  public init() {}

  public init(from decoder: Decoder) throws {
    // Tolerant decoding: unknown / missing keys fall back to defaults (forward compatible).
    let c = try decoder.container(keyedBy: CodingKeys.self)
    let d = AppSettings()
    globalSpeed = (try? c.decode(Double.self, forKey: .globalSpeed)) ?? d.globalSpeed
    skipForwardSeconds =
      (try? c.decode(Int.self, forKey: .skipForwardSeconds)) ?? d.skipForwardSeconds
    skipBackSeconds = (try? c.decode(Int.self, forKey: .skipBackSeconds)) ?? d.skipBackSeconds
    autoRemoveFinished =
      (try? c.decode(Bool.self, forKey: .autoRemoveFinished)) ?? d.autoRemoveFinished
    autoDeletePlayedDownloads =
      (try? c.decode(Bool.self, forKey: .autoDeletePlayedDownloads)) ?? d.autoDeletePlayedDownloads
    autoDownloadNewEpisodes =
      (try? c.decode(Bool.self, forKey: .autoDownloadNewEpisodes)) ?? d.autoDownloadNewEpisodes
    wifiOnlyDownloads =
      (try? c.decode(Bool.self, forKey: .wifiOnlyDownloads)) ?? d.wifiOnlyDownloads
    subscriptionsGrid =
      (try? c.decode(Bool.self, forKey: .subscriptionsGrid)) ?? d.subscriptionsGrid
    country = (try? c.decode(String.self, forKey: .country)) ?? d.country
    podcastIndexKey = (try? c.decode(String.self, forKey: .podcastIndexKey)) ?? ""
    podcastIndexSecret = (try? c.decode(String.self, forKey: .podcastIndexSecret)) ?? ""
    deviceName = (try? c.decode(String.self, forKey: .deviceName)) ?? d.deviceName
    syncBackend = (try? c.decode(SyncBackend.self, forKey: .syncBackend)) ?? .none
    syncFolderBookmark = try? c.decode(Data.self, forKey: .syncFolderBookmark)
    webdavURL = (try? c.decode(String.self, forKey: .webdavURL)) ?? ""
    webdavUser = (try? c.decode(String.self, forKey: .webdavUser)) ?? ""
    webdavPassword = (try? c.decode(String.self, forKey: .webdavPassword)) ?? ""
    googleClientId = (try? c.decode(String.self, forKey: .googleClientId)) ?? ""
    googleRefreshToken = (try? c.decode(String.self, forKey: .googleRefreshToken)) ?? ""
    lastSyncAt = try? c.decode(EpochMs.self, forKey: .lastSyncAt)
    lastAutoRefreshAt = try? c.decode(EpochMs.self, forKey: .lastAutoRefreshAt)
    inboxClearedCutoffMs = (try? c.decode(EpochMs.self, forKey: .inboxClearedCutoffMs)) ?? 0
  }
}

/// On-disk persistence of catalog, CRDT replica, settings and identity (Application Support).
public struct LibraryPersistence: Sendable {
  public let directory: URL
  public let secrets: SecretStore

  /// `secrets` defaults to the Keychain, scoped to this persistence directory so isolated
  /// libraries (tests, multiple profiles) never collide.
  public init(directory: URL, secrets: SecretStore? = nil) {
    self.directory = directory
    self.secrets =
      secrets
      ?? KeychainSecretStore(
        service: "\(Bundle.main.bundleIdentifier ?? "dev.minipod.app").secrets."
          + String(MiniPodIdentity.sha1Hex(directory.standardizedFileURL.path).prefix(16)))
  }

  public static func defaultDirectory() -> URL {
    let base =
      FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first
      ?? FileManager.default.temporaryDirectory
    return base.appendingPathComponent("MiniPod", isDirectory: true)
  }

  struct Catalog: Codable {
    var podcasts: [Podcast]
    var episodes: [Episode]
  }

  struct Identity: Codable {
    var deviceId: DeviceId
    var hlc: HlcMs
  }

  private func url(_ name: String) -> URL { directory.appendingPathComponent(name) }

  private func ensureDir() throws {
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
  }

  private func write(_ data: Data, _ name: String) throws {
    try ensureDir()
    try data.write(to: url(name), options: .atomic)
  }

  public func loadOrCreateDeviceId() -> (DeviceId, HlcMs) {
    if let data = try? Data(contentsOf: url("identity.json")),
      let id = try? JSONDecoder().decode(Identity.self, from: data)
    {
      return (id.deviceId, id.hlc)
    }
    let fresh = Identity(deviceId: MiniPodIdentity.newDeviceId(), hlc: 0)
    try? write((try? JSONEncoder().encode(fresh)) ?? Data(), "identity.json")
    return (fresh.deviceId, 0)
  }

  public func saveIdentity(deviceId: DeviceId, hlc: HlcMs) throws {
    try write(try JSONEncoder().encode(Identity(deviceId: deviceId, hlc: hlc)), "identity.json")
  }

  public func save(library: MiniPodLibrary) throws {
    let catalog = Catalog(
      podcasts: Array(library.podcasts.values), episodes: Array(library.episodes.values))
    try write(try JSONEncoder().encode(catalog), "catalog.json")
    try write(SyncCodec.encode(library.replica), "replica.json")
    try saveIdentity(deviceId: library.deviceId, hlc: library.clock.current)
  }

  /// Loads the library (empty on first launch / corrupt files).
  public func loadLibrary() -> MiniPodLibrary {
    let (deviceId, hlc) = loadOrCreateDeviceId()
    let clock = HybridLogicalClock(initial: hlc)
    let library = MiniPodLibrary(deviceId: deviceId, clock: clock)
    if let data = try? Data(contentsOf: url("replica.json")),
      let doc = try? SyncCodec.decode(data)
    {
      library.restoreReplica(doc)
    }
    if let data = try? Data(contentsOf: url("catalog.json")),
      let catalog = try? JSONDecoder().decode(Catalog.self, from: data)
    {
      library.restoreCatalog(
        podcasts: Dictionary(
          catalog.podcasts.map { ($0.feedKey, $0) }, uniquingKeysWith: { a, _ in a }),
        episodes: Dictionary(
          catalog.episodes.map { ($0.episodeKey, $0) }, uniquingKeysWith: { a, _ in a }))
    }
    return library
  }

  /// Settings fields that are stored in the Keychain and never written to `settings.json`.
  public static let secretKeys = ["webdavPassword", "googleRefreshToken", "podcastIndexSecret"]

  public func loadSettings() -> AppSettings {
    guard let data = try? Data(contentsOf: url("settings.json")),
      var s = try? JSONDecoder().decode(AppSettings.self, from: data)
    else {
      var fresh = AppSettings()
      fillSecrets(&fresh)
      return fresh
    }
    // Migrate legacy plaintext secrets into the secret store, then scrub the file.
    let legacy = [s.webdavPassword, s.googleRefreshToken, s.podcastIndexSecret]
    let hadLegacy = legacy.contains(where: { !$0.isEmpty })
    fillSecrets(&s)
    // Only scrub the file once the secrets are safely in the store.
    if hadLegacy, (try? storeSecrets(s)) != nil { try? save(settings: s) }
    return s
  }

  private func fillSecrets(_ s: inout AppSettings) {
    // Fallback to any legacy in-file value if the secret store is unavailable.
    s.webdavPassword = secrets.get("webdavPassword") ?? s.webdavPassword
    s.googleRefreshToken = secrets.get("googleRefreshToken") ?? s.googleRefreshToken
    s.podcastIndexSecret = secrets.get("podcastIndexSecret") ?? s.podcastIndexSecret
  }

  public func save(settings: AppSettings) throws {
    // Non-secret preferences are always persisted; secrets go only to the secret store.
    var scrubbed = settings
    scrubbed.webdavPassword = ""
    scrubbed.googleRefreshToken = ""
    scrubbed.podcastIndexSecret = ""
    try write(try JSONEncoder().encode(scrubbed), "settings.json")
    try storeSecrets(settings)
  }

  private func storeSecrets(_ settings: AppSettings) throws {
    try secrets.set(settings.webdavPassword, for: "webdavPassword")
    try secrets.set(settings.googleRefreshToken, for: "googleRefreshToken")
    try secrets.set(settings.podcastIndexSecret, for: "podcastIndexSecret")
  }
}

/// Offline download file layout, storage accounting and cleanup policy.
public struct DownloadStore: Sendable {
  public let directory: URL

  public init(directory: URL) {
    self.directory = directory
  }

  public static func defaultDirectory() -> URL {
    LibraryPersistence.defaultDirectory().appendingPathComponent("Downloads", isDirectory: true)
  }

  /// Deterministic local path: `<episodeKey>.<ext>` (extension from URL / MIME, default mp3).
  public func fileURL(for episode: Episode) -> URL {
    directory.appendingPathComponent("\(episode.episodeKey).\(Self.fileExtension(for: episode))")
  }

  public static func fileExtension(for episode: Episode) -> String {
    if let u = episode.enclosureUrl.flatMap(URL.init(string:)) {
      let ext = u.pathExtension.lowercased()
      if !ext.isEmpty && ext.count <= 5 && ext.allSatisfy({ $0.isLetter || $0.isNumber }) {
        return ext
      }
    }
    switch episode.enclosureMime?.lowercased() ?? "" {
    case "audio/mp4", "audio/x-m4a", "audio/aac": return "m4a"
    case "video/mp4": return "mp4"
    case "audio/ogg", "audio/opus": return "ogg"
    default: return episode.mediaType == .video ? "mp4" : "mp3"
    }
  }

  public func localFile(for episode: Episode) -> URL? {
    let url = fileURL(for: episode)
    return FileManager.default.fileExists(atPath: url.path) ? url : nil
  }

  public func isDownloaded(_ episode: Episode) -> Bool { localFile(for: episode) != nil }

  /// All downloaded episode keys with their byte sizes.
  public func inventory() -> [EpisodeKey: Int64] {
    guard
      let files = try? FileManager.default.contentsOfDirectory(
        at: directory, includingPropertiesForKeys: [.fileSizeKey])
    else { return [:] }
    var out: [EpisodeKey: Int64] = [:]
    for f in files where f.lastPathComponent.hasPrefix("e_") && f.pathExtension != "part" {
      let key = f.deletingPathExtension().lastPathComponent
      let size = (try? f.resourceValues(forKeys: [.fileSizeKey]).fileSize) ?? 0
      out[key] = Int64(size)
    }
    return out
  }

  public func totalBytes() -> Int64 { inventory().values.reduce(0, +) }

  public func delete(_ episode: Episode) {
    if let url = localFile(for: episode) { try? FileManager.default.removeItem(at: url) }
  }

  public func delete(key: EpisodeKey) {
    guard
      let files = try? FileManager.default.contentsOfDirectory(
        at: directory, includingPropertiesForKeys: nil)
    else { return }
    for f in files where f.deletingPathExtension().lastPathComponent == key {
      try? FileManager.default.removeItem(at: f)
    }
  }

  /// Episodes whose downloads should be auto-deleted: PLAYED and not queued / playing.
  public static func cleanupCandidates(
    downloaded: Set<EpisodeKey>, library: MiniPodLibrary, currentlyPlaying: EpisodeKey?
  ) -> [EpisodeKey] {
    downloaded.filter { key in
      key != currentlyPlaying && !library.isQueued(key) && library.progress(key)?.state == .played
    }.sorted()
  }

  public static func formatBytes(_ bytes: Int64) -> String {
    ByteCountFormatter.string(fromByteCount: bytes, countStyle: .file)
  }
}

// MARK: - Secret storage

/// Storage for credentials (WebDAV password, Google refresh token, Podcast Index secret).
public protocol SecretStore: Sendable {
  func get(_ key: String) -> String?
  /// Stores `value`; an empty string deletes the entry.
  func set(_ value: String, for key: String) throws
}

/// iOS Keychain-backed store (`kSecClassGenericPassword`,
/// `kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly`).
public struct KeychainSecretStore: SecretStore {
  public let service: String

  public init(service: String) {
    self.service = service
  }

  private func baseQuery(_ key: String) -> [String: Any] {
    [
      kSecClass as String: kSecClassGenericPassword,
      kSecAttrService as String: service,
      kSecAttrAccount as String: key,
    ]
  }

  public func get(_ key: String) -> String? {
    var query = baseQuery(key)
    query[kSecReturnData as String] = true
    query[kSecMatchLimit as String] = kSecMatchLimitOne
    var item: CFTypeRef?
    guard SecItemCopyMatching(query as CFDictionary, &item) == errSecSuccess,
      let data = item as? Data
    else { return nil }
    return String(data: data, encoding: .utf8)
  }

  public func set(_ value: String, for key: String) throws {
    let query = baseQuery(key)
    if value.isEmpty {
      let status = SecItemDelete(query as CFDictionary)
      guard status == errSecSuccess || status == errSecItemNotFound else {
        throw MiniPodError(.invalidArgument, "Keychain delete failed (\(status))")
      }
      return
    }
    let attributes: [String: Any] = [
      kSecValueData as String: Data(value.utf8),
      kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly,
    ]
    var status = SecItemUpdate(query as CFDictionary, attributes as CFDictionary)
    if status == errSecItemNotFound {
      var add = query
      add.merge(attributes) { _, new in new }
      status = SecItemAdd(add as CFDictionary, nil)
    }
    guard status == errSecSuccess else {
      throw MiniPodError(.invalidArgument, "Keychain write failed (\(status))")
    }
  }
}

/// Volatile store for tests and previews.
public final class InMemorySecretStore: SecretStore, @unchecked Sendable {
  private let lock = NSLock()
  private var values: [String: String] = [:]

  public init() {}

  public func get(_ key: String) -> String? { lock.withLock { values[key] } }

  public func set(_ value: String, for key: String) throws {
    lock.withLock { values[key] = value.isEmpty ? nil : value }
  }
}
