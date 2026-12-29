import Foundation

/// Persisted OTA state storing only validated SemVer strings (never absolute paths, making it
/// completely immune to iOS app sandbox container UUID relocations across app upgrades).
struct VibeOtaState: Codable, Equatable {
  static let maxFailedVersions = 20

  var schema: Int = 1
  var lastNativeBundledVersion: String?
  var activeVersion: String?
  var pendingVersion: String?
  var previousVersion: String?
  var unconfirmedVersion: String?
  var unconfirmedBootAttempts: Int = 0
  var failedVersions: [String] = []

  static func load(from url: URL) -> VibeOtaState {
    guard let data = try? Data(contentsOf: url),
      let decoded = try? JSONDecoder().decode(VibeOtaState.self, from: data)
    else {
      return VibeOtaState()
    }
    var state = VibeOtaState()
    state.lastNativeBundledVersion = validOrNull(decoded.lastNativeBundledVersion)
    state.activeVersion = validOrNull(decoded.activeVersion)
    state.pendingVersion = validOrNull(decoded.pendingVersion)
    state.previousVersion = validOrNull(decoded.previousVersion)
    state.unconfirmedVersion = validOrNull(decoded.unconfirmedVersion)
    state.unconfirmedBootAttempts = max(0, min(10, decoded.unconfirmedBootAttempts))
    var seen: Set<String> = []
    for v in decoded.failedVersions where VibeOtaSemver.isValid(v) {
      if seen.insert(v).inserted { state.failedVersions.append(v) }
    }
    state.trimFailed()
    return state
  }

  mutating func save(to url: URL) throws {
    trimFailed()
    let dir = url.deletingLastPathComponent()
    try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    let encoder = JSONEncoder()
    encoder.outputFormatting = [.prettyPrinted, .sortedKeys]
    let data = try encoder.encode(self)
    try data.write(to: url, options: .atomic)
  }

  mutating func markFailed(_ version: String) {
    guard VibeOtaSemver.isValid(version) else { return }
    failedVersions.removeAll { $0 == version }
    failedVersions.append(version)
    trimFailed()
  }

  func isFailed(_ version: String?) -> Bool {
    guard let version else { return false }
    return failedVersions.contains(version)
  }

  private mutating func trimFailed() {
    if failedVersions.count > Self.maxFailedVersions {
      failedVersions.removeFirst(failedVersions.count - Self.maxFailedVersions)
    }
  }

  private static func validOrNull(_ v: String?) -> String? {
    guard let v, VibeOtaSemver.isValid(v) else { return nil }
    return v
  }
}
