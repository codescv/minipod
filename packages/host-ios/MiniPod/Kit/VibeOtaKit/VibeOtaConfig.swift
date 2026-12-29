import Foundation

/// Immutable configuration for `VibeOtaManager`.
public struct VibeOtaConfig: Sendable {
  public static let defaultMaxBundleBytes: Int64 = 50 * 1024 * 1024
  public static let defaultMaxUncompressedBytes: Int64 = 100 * 1024 * 1024
  public static let defaultMaxEntryBytes: Int64 = 32 * 1024 * 1024
  public static let defaultMaxEntryCount: Int = 2000
  public static let defaultWatchdogTimeoutSeconds: TimeInterval = 10.0

  public let appId: String
  public let bundledWebVersion: String
  public let nativeBridgeVersion: Int
  public let manifestUrl: String
  public let publicKeySpkiBase64: String
  public let allowedBundleHosts: Set<String>
  public let otaRootDir: URL
  public let maxBundleBytes: Int64
  public let maxUncompressedBytes: Int64
  public let maxEntryBytes: Int64
  public let maxEntryCount: Int
  public let watchdogTimeoutSeconds: TimeInterval
  public let allowLoopbackHttpForTests: Bool

  public init(
    appId: String,
    bundledWebVersion: String,
    nativeBridgeVersion: Int,
    manifestUrl: String,
    publicKeySpkiBase64: String,
    allowedBundleHosts: [String],
    otaRootDir: URL,
    maxBundleBytes: Int64 = VibeOtaConfig.defaultMaxBundleBytes,
    maxUncompressedBytes: Int64 = VibeOtaConfig.defaultMaxUncompressedBytes,
    maxEntryBytes: Int64 = VibeOtaConfig.defaultMaxEntryBytes,
    maxEntryCount: Int = VibeOtaConfig.defaultMaxEntryCount,
    watchdogTimeoutSeconds: TimeInterval = VibeOtaConfig.defaultWatchdogTimeoutSeconds,
    allowLoopbackHttpForTests: Bool = false
  ) {
    self.appId = appId
    self.bundledWebVersion = bundledWebVersion
    self.nativeBridgeVersion = nativeBridgeVersion
    self.manifestUrl = manifestUrl
    self.publicKeySpkiBase64 = publicKeySpkiBase64
    self.allowedBundleHosts = Set(
      allowedBundleHosts
        .map { $0.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() }
        .filter { !$0.isEmpty }
    )
    self.otaRootDir = otaRootDir
    self.maxBundleBytes = maxBundleBytes
    self.maxUncompressedBytes = maxUncompressedBytes
    self.maxEntryBytes = maxEntryBytes
    self.maxEntryCount = maxEntryCount
    self.watchdogTimeoutSeconds = watchdogTimeoutSeconds
    self.allowLoopbackHttpForTests = allowLoopbackHttpForTests
  }
}
