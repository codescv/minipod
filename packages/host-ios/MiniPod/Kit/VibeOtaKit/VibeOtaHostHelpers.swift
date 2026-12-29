import Foundation

/// Shared Foundation-only helpers for iOS Capacitor hosts integrating `VibeOtaKit`.
public enum VibeOtaHostHelpers {
  /// Default GitHub Releases bundle host allowlist shared across Vibe Coding iOS apps.
  public static let defaultGitHubReleaseHosts: [String] = [
    "github.com",
    "objects.githubusercontent.com",
    "release-assets.githubusercontent.com",
  ]

  /// Promise methods exposed by each app's `*OtaPlugin`.
  public static let pluginPromiseMethods: [String] = [
    "notifyAppReady",
    "sync",
    "getStatus",
    "resetToBundled",
  ]

  /// Capacitor listener event name emitted whenever OTA status or sync progress changes.
  public static let statusChangeEvent = "statusChange"

  /// Resolves the OTA storage directory.
  ///
  /// When `dataRoot` is `nil` (production app launch), uses `<Application Support>/VibeOTA`. When a
  /// custom `dataRoot` is supplied (unit tests or custom host storage), places `VibeOTA` as a
  /// sibling directory (`<parent>/VibeOTA`) so OTA bundles stay outside app data roots, sandbox
  /// `/_capacitor_file_` jails, and `isExcludedFromBackup = false` rules.
  public static func defaultOtaRoot(dataRoot: URL? = nil) -> URL {
    if let dataRoot {
      return dataRoot.standardizedFileURL
        .deletingLastPathComponent()
        .appendingPathComponent("VibeOTA", isDirectory: true)
    }
    let fm = FileManager.default
    let appSupport =
      (try? fm.url(
        for: .applicationSupportDirectory, in: .userDomainMask, appropriateFor: nil, create: true))
      ?? fm.temporaryDirectory
    return appSupport.appendingPathComponent("VibeOTA", isDirectory: true)
  }

  /// Resolves the app's bundled SemVer web version from `bundle`'s `CFBundleShortVersionString`,
  /// skipping `xctest` test runner bundles and non-SemVer strings.
  public static func resolveBundledWebVersion(
    bundle: Bundle = .main,
    fallback: String
  ) -> String {
    resolveBundledWebVersion(
      bundleIdentifier: bundle.bundleIdentifier,
      infoDictionary: bundle.infoDictionary,
      fallback: fallback
    )
  }

  /// Pure metadata overload of `resolveBundledWebVersion(bundle:fallback:)` for deterministic unit
  /// testing.
  public static func resolveBundledWebVersion(
    bundleIdentifier: String?,
    infoDictionary: [String: Any]?,
    fallback: String
  ) -> String {
    let bundleId = bundleIdentifier ?? ""
    guard !bundleId.isEmpty, !bundleId.contains("xctest"),
      let version = infoDictionary?["CFBundleShortVersionString"] as? String,
      VibeOtaSemver.isValid(version)
    else {
      return fallback
    }
    return version
  }

  /// Serializes `VibeOtaStatus` into the Capacitor JS response dictionary shape.
  public static func statusPayload(
    _ status: VibeOtaStatus,
    confirmed: Bool? = nil,
    includeManifestUrl: Bool = false
  ) -> [String: Any] {
    var payload: [String: Any] = [
      "bundledVersion": status.bundledVersion,
      "activeVersion": status.activeVersion,
      "isOtaActive": status.isOtaActive,
      "nativeBridgeVersion": status.nativeBridgeVersion,
      "isSyncing": status.isSyncing,
      "syncPhase": status.syncPhase.rawValue,
    ]
    if let pending = status.pendingVersion {
      payload["pendingVersion"] = pending
    }
    if let target = status.syncTargetVersion {
      payload["syncTargetVersion"] = target
    }
    if let downloaded = status.syncDownloadedBytes {
      payload["syncDownloadedBytes"] = downloaded
    }
    if let total = status.syncTotalBytes {
      payload["syncTotalBytes"] = total
    }
    if let confirmed {
      payload["confirmed"] = confirmed
    }
    if includeManifestUrl {
      payload["manifestUrl"] = status.manifestUrl
    }
    return payload
  }

  /// Serializes `VibeOtaSyncResult` into the Capacitor JS response dictionary shape.
  public static func syncPayload(_ result: VibeOtaSyncResult) -> [String: Any] {
    var payload: [String: Any] = [
      "status": result.status.rawValue,
      "bundledVersion": result.bundledVersion,
      "activeVersion": result.activeVersion,
      "nativeBridgeVersion": result.nativeBridgeVersion,
    ]
    if let pending = result.pendingVersion { payload["pendingVersion"] = pending }
    if let latest = result.latestVersion { payload["latestVersion"] = latest }
    if let minBridge = result.minNativeBridgeVersion {
      payload["minNativeBridgeVersion"] = minBridge
    }
    if let error = result.error { payload["error"] = error }
    return payload
  }

  /// Builds a cache-bypassing `URLRequest` for reloading the root page after an OTA rollback.
  public static func makeNoCacheReloadRequest(url: URL) -> URLRequest {
    var request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData)
    request.setValue("no-cache", forHTTPHeaderField: "Cache-Control")
    return request
  }
}
