import Foundation

public struct VibeOtaLaunchDecision: Equatable, Sendable {
  public let bundledVersion: String
  public let activeVersion: String
  public let otaDirectory: URL?
  public let needsConfirmation: Bool
  public let rolledBackFromVersion: String?

  public var isOtaActive: Bool { otaDirectory != nil }
}

public struct VibeOtaRollbackResult: Equatable, Sendable {
  public let rolledBack: Bool
  public let failedVersion: String?
  public let targetVersion: String
  public let targetDirectory: URL?
  public let needsConfirmation: Bool
}

public enum VibeOtaSyncPhase: String, Equatable, Sendable {
  case idle = "idle"
  case checking = "checking"
  case downloading = "downloading"
  case installing = "installing"
}

public struct VibeOtaStatus: Equatable, Sendable {
  public let bundledVersion: String
  public let activeVersion: String
  public let isOtaActive: Bool
  public let pendingVersion: String?
  public let nativeBridgeVersion: Int
  public let manifestUrl: String
  public let isSyncing: Bool
  public let syncPhase: VibeOtaSyncPhase
  public let syncTargetVersion: String?
  public let syncDownloadedBytes: Int64?
  public let syncTotalBytes: Int64?

  public init(
    bundledVersion: String,
    activeVersion: String,
    isOtaActive: Bool,
    pendingVersion: String?,
    nativeBridgeVersion: Int,
    manifestUrl: String,
    isSyncing: Bool = false,
    syncPhase: VibeOtaSyncPhase = .idle,
    syncTargetVersion: String? = nil,
    syncDownloadedBytes: Int64? = nil,
    syncTotalBytes: Int64? = nil
  ) {
    self.bundledVersion = bundledVersion
    self.activeVersion = activeVersion
    self.isOtaActive = isOtaActive
    self.pendingVersion = pendingVersion
    self.nativeBridgeVersion = nativeBridgeVersion
    self.manifestUrl = manifestUrl
    self.isSyncing = isSyncing
    self.syncPhase = syncPhase
    self.syncTargetVersion = syncTargetVersion
    self.syncDownloadedBytes = syncDownloadedBytes
    self.syncTotalBytes = syncTotalBytes
  }
}

public enum VibeOtaSyncStatus: String, Sendable {
  case upToDate = "up_to_date"
  case staged = "staged"
  case alreadyStaged = "already_staged"
  case inProgress = "in_progress"
  case incompatibleBridge = "incompatible_bridge"
  case blockedVersion = "blocked_version"
  case disabled = "disabled"
  case error = "error"
}

public struct VibeOtaSyncResult: Equatable, Sendable {
  public let status: VibeOtaSyncStatus
  public let bundledVersion: String
  public let activeVersion: String
  public let pendingVersion: String?
  public let latestVersion: String?
  public let minNativeBridgeVersion: Int?
  public let nativeBridgeVersion: Int
  public let error: String?
}

/// Thread-safe silent next-launch OTA manager shared across iOS WebView apps. Matches the state
/// machine, security checks, and rollback semantics of Android `VibeOtaManager`.
public final class VibeOtaManager: @unchecked Sendable {
  public static let maxUnconfirmedBootAttempts = 2
  public static let progressEmitIntervalSeconds: TimeInterval = 0.1
  private static let stateFileName = "ota-state.json"
  private static let bundlesDirName = "bundles"
  private static let stagingDirName = "staging"

  public let config: VibeOtaConfig
  private let http: VibeOtaHttpClient
  private let logger: @Sendable (String) -> Void
  private let stateURL: URL
  private let bundlesDir: URL
  private let stagingDir: URL
  private let lock = NSLock()
  private let ioQueue = DispatchQueue(label: "vibe.ota.io", qos: .utility)

  private var state: VibeOtaState
  private var launchPrepared = false
  private var runningOtaDir: URL?
  private var runningVersion: String
  private var syncInFlight = false
  private var syncPhase: VibeOtaSyncPhase = .idle
  private var syncTargetVersion: String?
  private var syncDownloadedBytes: Int64?
  private var syncTotalBytes: Int64?
  private var lastProgressEmitUptime: TimeInterval = 0
  private var statusListener: (@Sendable (VibeOtaStatus) -> Void)?
  private var statusListenerQueue: DispatchQueue?

  public init(
    config: VibeOtaConfig,
    http: VibeOtaHttpClient = URLSessionVibeOtaHttpClient(),
    logger: @escaping @Sendable (String) -> Void = { _ in }
  ) {
    self.config = config
    self.http = http
    self.logger = logger
    self.stateURL = config.otaRootDir.appendingPathComponent(Self.stateFileName)
    self.bundlesDir = config.otaRootDir.appendingPathComponent(
      Self.bundlesDirName, isDirectory: true)
    self.stagingDir = config.otaRootDir.appendingPathComponent(
      Self.stagingDirName, isDirectory: true)
    self.runningVersion = config.bundledWebVersion
    self.state = VibeOtaState.load(from: stateURL)
    Self.ensureOtaRootExcludedFromBackup(config.otaRootDir)
  }

  private static func ensureOtaRootExcludedFromBackup(_ root: URL) {
    let fm = FileManager.default
    try? fm.createDirectory(at: root, withIntermediateDirectories: true)
    var mutableURL = root
    var values = URLResourceValues()
    values.isExcludedFromBackup = true
    try? mutableURL.setResourceValues(values)
  }

  /// Evaluates persisted OTA state before `WKWebView` loads its initial page.
  public func prepareLaunch() -> VibeOtaLaunchDecision {
    lock.lock()
    defer { lock.unlock() }

    state = VibeOtaState.load(from: stateURL)
    let bundled = config.bundledWebVersion
    var rolledBackFrom: String?

    // 1. Native binary upgrade supersedes older OTA bundles and clears previous failures.
    if bundled != "0.0.0",
      state.lastNativeBundledVersion == nil || state.lastNativeBundledVersion != bundled
    {
      if let prevBundled = state.lastNativeBundledVersion {
        logger("native bundled version changed \(prevBundled) -> \(bundled)")
        state.failedVersions.removeAll()
      }
      state.lastNativeBundledVersion = bundled
    }
    if let pending = state.pendingVersion, VibeOtaSemver.compare(pending, bundled) <= 0 {
      logger("dropping pending OTA \(pending) <= bundled \(bundled)")
      state.pendingVersion = nil
    }
    if let active = state.activeVersion, VibeOtaSemver.compare(active, bundled) <= 0 {
      logger("dropping active OTA \(active) <= bundled \(bundled)")
      state.activeVersion = nil
      state.unconfirmedVersion = nil
      state.unconfirmedBootAttempts = 0
    }
    if let prev = state.previousVersion, VibeOtaSemver.compare(prev, bundled) <= 0 {
      state.previousVersion = nil
    }

    // 2. Crash-loop rollback if the previous unconfirmed launch failed repeatedly.
    if let unconfirmed = state.unconfirmedVersion {
      if state.unconfirmedBootAttempts >= Self.maxUnconfirmedBootAttempts {
        rolledBackFrom = unconfirmed
        logger(
          "rolling back unconfirmed OTA \(unconfirmed) after \(state.unconfirmedBootAttempts) unconfirmed launch(es)"
        )
        state.markFailed(unconfirmed)
        if state.pendingVersion == unconfirmed {
          state.pendingVersion = nil
        }
        let fallback =
          state.activeVersion == unconfirmed
          ? usableVersionOrNil(state.previousVersion, bundled: bundled)
          : usableVersionOrNil(state.activeVersion, bundled: bundled)
        state.activeVersion = fallback
        state.previousVersion = nil
        if let fallback {
          state.unconfirmedVersion = fallback
          state.unconfirmedBootAttempts = 1
        } else {
          state.unconfirmedVersion = nil
          state.unconfirmedBootAttempts = 0
        }
      } else {
        state.unconfirmedBootAttempts += 1
      }
    }

    // 3. Silently promote staged pendingVersion for this cold launch.
    if state.unconfirmedVersion == nil, let candidate = state.pendingVersion {
      if !state.isFailed(candidate),
        VibeOtaSemver.compare(candidate, bundled) > 0,
        hasValidBundleOnDisk(candidate)
      {
        logger("promoting staged OTA \(candidate) for cold launch")
        state.previousVersion = usableVersionOrNil(state.activeVersion, bundled: bundled)
        state.activeVersion = candidate
        state.pendingVersion = nil
        state.unconfirmedVersion = candidate
        state.unconfirmedBootAttempts = 1
      } else {
        logger("discarding unusable pending OTA \(candidate)")
        state.pendingVersion = nil
      }
    }

    // 4. Verify active bundle exists on disk (fall back to previous before bundled).
    if let active = state.activeVersion, !hasValidBundleOnDisk(active) {
      logger("active OTA missing on disk, attempting fallback: \(active)")
      let fallback = usableVersionOrNil(state.previousVersion, bundled: bundled)
      state.activeVersion = fallback
      state.previousVersion = nil
      if let fallback {
        state.unconfirmedVersion = fallback
        state.unconfirmedBootAttempts = 1
      } else {
        state.unconfirmedVersion = nil
        state.unconfirmedBootAttempts = 0
      }
    }

    launchPrepared = true
    if let active = state.activeVersion {
      runningOtaDir = bundleDir(active)
      runningVersion = active
    } else {
      runningOtaDir = nil
      runningVersion = bundled
    }
    persistQuietlyLocked()
    garbageCollectBundlesLocked()
    garbageCollectStagingWhenIdleLocked()

    if let dir = runningOtaDir {
      let needsConfirm = (state.unconfirmedVersion == runningVersion)
      logger("launch target=ota version=\(runningVersion) needsConfirm=\(needsConfirm)")
      return VibeOtaLaunchDecision(
        bundledVersion: bundled,
        activeVersion: runningVersion,
        otaDirectory: dir,
        needsConfirmation: needsConfirm,
        rolledBackFromVersion: rolledBackFrom
      )
    } else {
      logger("launch target=bundled version=\(bundled)")
      return VibeOtaLaunchDecision(
        bundledVersion: bundled,
        activeVersion: bundled,
        otaDirectory: nil,
        needsConfirmation: false,
        rolledBackFromVersion: rolledBackFrom
      )
    }
  }

  /// Registers a single listener invoked whenever OTA status or sync progress transitions.
  ///
  /// When `queue` is provided, callbacks are enqueued onto `queue` asynchronously while holding the
  /// internal lock so emission strictly matches state-transition order without ever invoking
  /// `listener` under lock. When `queue` is `nil`, `listener` runs synchronously outside the lock
  /// on the calling thread (useful in deterministic unit tests).
  public func setStatusListener(
    on queue: DispatchQueue? = nil,
    _ listener: (@Sendable (VibeOtaStatus) -> Void)?
  ) {
    lock.withLock {
      statusListenerQueue = listener == nil ? nil : queue
      statusListener = listener
    }
  }

  /// Confirms the active OTA bundle mounted cleanly and clears rollback tracking.
  public func notifyAppReady() -> VibeOtaStatus {
    let (status, notify): (VibeOtaStatus, (@Sendable () -> Void)?) = lock.withLock {
      var changed = false
      if let unconfirmed = state.unconfirmedVersion {
        logger("confirmed OTA boot version=\(unconfirmed)")
        state.unconfirmedVersion = nil
        state.unconfirmedBootAttempts = 0
        state.previousVersion = nil
        persistQuietlyLocked()
        garbageCollectBundlesLocked()
        changed = true
      }
      let current = buildStatusLocked()
      return (current, changed ? dispatchStatusLocked(current) : nil)
    }
    notify?()
    return status
  }

  /// Rolls back an unconfirmed active OTA bundle when the startup watchdog times out.
  public func rollbackUnconfirmedLaunch(reason: String) -> VibeOtaRollbackResult {
    let (result, notify): (VibeOtaRollbackResult, (@Sendable () -> Void)?) = lock.withLock {
      guard let failed = state.unconfirmedVersion else {
        return (
          VibeOtaRollbackResult(
            rolledBack: false,
            failedVersion: nil,
            targetVersion: runningVersion,
            targetDirectory: runningOtaDir,
            needsConfirmation: false
          ),
          nil
        )
      }
      logger("watchdog rollback version=\(failed) reason=\(reason)")
      state.markFailed(failed)
      let fallback = usableVersionOrNil(state.previousVersion, bundled: config.bundledWebVersion)
      state.activeVersion = fallback
      state.previousVersion = nil
      if state.pendingVersion == failed { state.pendingVersion = nil }
      let needsConfirm: Bool
      if let fallback {
        runningVersion = fallback
        runningOtaDir = bundleDir(fallback)
        state.unconfirmedVersion = fallback
        state.unconfirmedBootAttempts = 1
        needsConfirm = true
      } else {
        runningVersion = config.bundledWebVersion
        runningOtaDir = nil
        state.unconfirmedVersion = nil
        state.unconfirmedBootAttempts = 0
        needsConfirm = false
      }
      persistQuietlyLocked()
      garbageCollectBundlesLocked()
      return (
        VibeOtaRollbackResult(
          rolledBack: true,
          failedVersion: failed,
          targetVersion: runningVersion,
          targetDirectory: runningOtaDir,
          needsConfirmation: needsConfirm
        ),
        dispatchStatusLocked(buildStatusLocked())
      )
    }
    notify?()
    return result
  }

  public func getStatus() -> VibeOtaStatus {
    lock.lock()
    defer { lock.unlock() }
    return buildStatusLocked()
  }

  public func resetToBundled() {
    let notify: (@Sendable () -> Void)? = lock.withLock {
      state.activeVersion = nil
      state.pendingVersion = nil
      state.previousVersion = nil
      state.unconfirmedVersion = nil
      state.unconfirmedBootAttempts = 0
      persistQuietlyLocked()
      garbageCollectBundlesLocked()
      logger("reset OTA state to bundled (effective next launch)")
      return dispatchStatusLocked(buildStatusLocked())
    }
    notify?()
  }

  /// Silently checks the signed manifest and stages a newer compatible bundle for the next cold
  /// launch without disrupting the running WebView.
  public func sync() async -> VibeOtaSyncResult {
    let trimmedURL = config.manifestUrl.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmedURL.isEmpty, let manifestURL = URL(string: trimmedURL) else {
      let st = getStatus()
      return VibeOtaSyncResult(
        status: .disabled,
        bundledVersion: st.bundledVersion,
        activeVersion: st.activeVersion,
        pendingVersion: st.pendingVersion,
        latestVersion: nil,
        minNativeBridgeVersion: nil,
        nativeBridgeVersion: config.nativeBridgeVersion,
        error: nil
      )
    }

    let (acquired, startNotify): (Bool, (@Sendable () -> Void)?) = lock.withLock {
      if syncInFlight { return (false, nil) }
      syncInFlight = true
      syncPhase = .checking
      syncTargetVersion = nil
      syncDownloadedBytes = nil
      syncTotalBytes = nil
      lastProgressEmitUptime = 0
      return (true, dispatchStatusLocked(buildStatusLocked()))
    }
    guard acquired else {
      let st = getStatus()
      return VibeOtaSyncResult(
        status: .inProgress,
        bundledVersion: st.bundledVersion,
        activeVersion: st.activeVersion,
        pendingVersion: st.pendingVersion,
        latestVersion: nil,
        minNativeBridgeVersion: nil,
        nativeBridgeVersion: config.nativeBridgeVersion,
        error: nil
      )
    }
    startNotify?()

    let fm = FileManager.default
    var tmpZipURL: URL?
    var tmpExtractURL: URL?
    defer {
      if let tmpZipURL { try? fm.removeItem(at: tmpZipURL) }
      if let tmpExtractURL { try? fm.removeItem(at: tmpExtractURL) }
      let endNotify: (@Sendable () -> Void)? = lock.withLock {
        syncInFlight = false
        syncPhase = .idle
        syncTargetVersion = nil
        syncDownloadedBytes = nil
        syncTotalBytes = nil
        lastProgressEmitUptime = 0
        return dispatchStatusLocked(buildStatusLocked())
      }
      endNotify?()
    }

    do {
      let manifestData = try await http.fetchData(
        url: manifestURL,
        config: config,
        maxBytes: URLSessionVibeOtaHttpClient.maxManifestBytes
      )
      let manifest = try VibeOtaManifest.parseAndVerify(data: manifestData, config: config)

      if manifest.minNativeBridgeVersion > config.nativeBridgeVersion {
        logger(
          "skipping OTA \(manifest.webVersion): requires bridge \(manifest.minNativeBridgeVersion) > \(config.nativeBridgeVersion)"
        )
        let st = getStatus()
        return VibeOtaSyncResult(
          status: .incompatibleBridge,
          bundledVersion: st.bundledVersion,
          activeVersion: st.activeVersion,
          pendingVersion: st.pendingVersion,
          latestVersion: manifest.webVersion,
          minNativeBridgeVersion: manifest.minNativeBridgeVersion,
          nativeBridgeVersion: config.nativeBridgeVersion,
          error: nil
        )
      }

      if let earlyResult = checkPreDownloadState(manifest: manifest) {
        return earlyResult
      }

      try fm.createDirectory(at: bundlesDir, withIntermediateDirectories: true)
      try fm.createDirectory(at: stagingDir, withIntermediateDirectories: true)
      let token = UUID().uuidString
      let zipStaging = stagingDir.appendingPathComponent("bundle-\(token).zip")
      let extractStaging = stagingDir.appendingPathComponent("extract-\(token)", isDirectory: true)
      tmpZipURL = zipStaging
      tmpExtractURL = extractStaging

      guard let bundleURL = URL(string: manifest.bundleUrl) else {
        throw VibeOtaError.disallowedUrl("invalid bundleUrl")
      }
      let targetVersion = manifest.webVersion
      let expectedSize = manifest.sizeBytes
      updateSyncPhase(
        .downloading,
        targetVersion: targetVersion,
        downloadedBytes: 0,
        totalBytes: expectedSize
      )
      let downloadedBytes = try await http.downloadFile(
        url: bundleURL,
        to: zipStaging,
        config: config,
        maxBytes: config.maxBundleBytes,
        onProgress: { [weak self] received, _ in
          self?.recordDownloadProgress(
            targetVersion: targetVersion, receivedBytes: received, totalBytes: expectedSize)
        }
      )
      guard downloadedBytes == manifest.sizeBytes else {
        throw VibeOtaError.sizeMismatch(expected: manifest.sizeBytes, actual: downloadedBytes)
      }

      updateSyncPhase(
        .installing,
        targetVersion: targetVersion,
        downloadedBytes: expectedSize,
        totalBytes: expectedSize
      )

      // Offload synchronous SHA-256 hashing and ZIP extraction off Swift's cooperative pool.
      let expectedSha = manifest.sha256
      let otaCfg = config
      try await runOnIoQueue {
        let actualSha = try VibeOtaCrypto.sha256Hex(fileURL: zipStaging)
        guard VibeOtaCrypto.constantTimeEquals(actualSha, expectedSha) else {
          throw VibeOtaError.sha256Mismatch
        }
        try VibeOtaZip.extractSafe(zipURL: zipStaging, to: extractStaging, config: otaCfg)
      }
      try? fm.removeItem(at: zipStaging)
      tmpZipURL = nil

      let result = try commitStagedBundle(manifest: manifest, extractStaging: extractStaging)
      tmpExtractURL = nil
      return result
    } catch {
      logger("OTA sync error: \(error.localizedDescription)")
      let st = getStatus()
      return VibeOtaSyncResult(
        status: .error,
        bundledVersion: st.bundledVersion,
        activeVersion: st.activeVersion,
        pendingVersion: st.pendingVersion,
        latestVersion: nil,
        minNativeBridgeVersion: nil,
        nativeBridgeVersion: config.nativeBridgeVersion,
        error: error.localizedDescription
      )
    }
  }

  private func checkPreDownloadState(manifest: VibeOtaManifest) -> VibeOtaSyncResult? {
    lock.lock()
    defer { lock.unlock() }
    if state.isFailed(manifest.webVersion) {
      logger("skipping previously failed OTA \(manifest.webVersion)")
      let st = buildStatusLocked()
      return VibeOtaSyncResult(
        status: .blockedVersion,
        bundledVersion: st.bundledVersion,
        activeVersion: st.activeVersion,
        pendingVersion: st.pendingVersion,
        latestVersion: manifest.webVersion,
        minNativeBridgeVersion: manifest.minNativeBridgeVersion,
        nativeBridgeVersion: config.nativeBridgeVersion,
        error: nil
      )
    }
    if state.pendingVersion == manifest.webVersion && hasValidBundleOnDisk(manifest.webVersion) {
      let st = buildStatusLocked()
      return VibeOtaSyncResult(
        status: .alreadyStaged,
        bundledVersion: st.bundledVersion,
        activeVersion: st.activeVersion,
        pendingVersion: st.pendingVersion,
        latestVersion: manifest.webVersion,
        minNativeBridgeVersion: manifest.minNativeBridgeVersion,
        nativeBridgeVersion: config.nativeBridgeVersion,
        error: nil
      )
    }
    let validPending = state.pendingVersion.flatMap { hasValidBundleOnDisk($0) ? $0 : nil }
    let floor = highestVersion([
      config.bundledWebVersion, runningVersion, state.activeVersion, validPending,
    ])
    if VibeOtaSemver.compare(manifest.webVersion, floor) <= 0 {
      let st = buildStatusLocked()
      return VibeOtaSyncResult(
        status: .upToDate,
        bundledVersion: st.bundledVersion,
        activeVersion: st.activeVersion,
        pendingVersion: st.pendingVersion,
        latestVersion: manifest.webVersion,
        minNativeBridgeVersion: manifest.minNativeBridgeVersion,
        nativeBridgeVersion: config.nativeBridgeVersion,
        error: nil
      )
    }
    return nil
  }

  private func runOnIoQueue(_ work: @escaping @Sendable () throws -> Void) async throws {
    try await withCheckedThrowingContinuation { continuation in
      ioQueue.async {
        do {
          try work()
          continuation.resume()
        } catch {
          continuation.resume(throwing: error)
        }
      }
    }
  }

  private func commitStagedBundle(
    manifest: VibeOtaManifest, extractStaging: URL
  ) throws -> VibeOtaSyncResult {
    lock.lock()
    defer { lock.unlock() }

    let fm = FileManager.default
    if state.isFailed(manifest.webVersion) {
      try? fm.removeItem(at: extractStaging)
      let st = buildStatusLocked()
      return VibeOtaSyncResult(
        status: .blockedVersion,
        bundledVersion: st.bundledVersion,
        activeVersion: st.activeVersion,
        pendingVersion: st.pendingVersion,
        latestVersion: manifest.webVersion,
        minNativeBridgeVersion: manifest.minNativeBridgeVersion,
        nativeBridgeVersion: config.nativeBridgeVersion,
        error: nil
      )
    }
    let validPending = state.pendingVersion.flatMap { hasValidBundleOnDisk($0) ? $0 : nil }
    let floor = highestVersion([
      config.bundledWebVersion, runningVersion, state.activeVersion, validPending,
    ])
    if VibeOtaSemver.compare(manifest.webVersion, floor) <= 0 {
      try? fm.removeItem(at: extractStaging)
      let st = buildStatusLocked()
      return VibeOtaSyncResult(
        status: .upToDate,
        bundledVersion: st.bundledVersion,
        activeVersion: st.activeVersion,
        pendingVersion: st.pendingVersion,
        latestVersion: manifest.webVersion,
        minNativeBridgeVersion: manifest.minNativeBridgeVersion,
        nativeBridgeVersion: config.nativeBridgeVersion,
        error: nil
      )
    }

    let targetDir = bundleDir(manifest.webVersion)
    if fm.fileExists(atPath: targetDir.path) {
      try fm.removeItem(at: targetDir)
    }
    try fm.moveItem(at: extractStaging, to: targetDir)
    let priorPending = state.pendingVersion
    state.pendingVersion = manifest.webVersion
    do {
      try state.save(to: stateURL)
    } catch {
      state.pendingVersion = priorPending
      try? fm.removeItem(at: targetDir)
      throw error
    }
    garbageCollectBundlesLocked()
    logger("staged OTA version=\(manifest.webVersion) for next launch")

    let st = buildStatusLocked()
    return VibeOtaSyncResult(
      status: .staged,
      bundledVersion: st.bundledVersion,
      activeVersion: st.activeVersion,
      pendingVersion: st.pendingVersion,
      latestVersion: manifest.webVersion,
      minNativeBridgeVersion: manifest.minNativeBridgeVersion,
      nativeBridgeVersion: config.nativeBridgeVersion,
      error: nil
    )
  }

  private func updateSyncPhase(
    _ phase: VibeOtaSyncPhase,
    targetVersion: String? = nil,
    downloadedBytes: Int64? = nil,
    totalBytes: Int64? = nil
  ) {
    let notify: (@Sendable () -> Void)? = lock.withLock {
      guard syncInFlight else { return nil }
      syncPhase = phase
      syncTargetVersion = targetVersion
      syncDownloadedBytes = downloadedBytes
      syncTotalBytes = totalBytes
      lastProgressEmitUptime = ProcessInfo.processInfo.systemUptime
      return dispatchStatusLocked(buildStatusLocked())
    }
    notify?()
  }

  private func recordDownloadProgress(
    targetVersion: String, receivedBytes: Int64, totalBytes: Int64
  ) {
    guard totalBytes > 0 else { return }
    let clamped = max(0, min(receivedBytes, totalBytes))
    let now = ProcessInfo.processInfo.systemUptime
    let notify: (@Sendable () -> Void)? = lock.withLock {
      guard syncInFlight, syncPhase == .downloading, syncTargetVersion == targetVersion else {
        return nil
      }
      if let prev = syncDownloadedBytes, clamped <= prev { return nil }
      if clamped < totalBytes, now - lastProgressEmitUptime < Self.progressEmitIntervalSeconds {
        return nil
      }
      syncDownloadedBytes = clamped
      syncTotalBytes = totalBytes
      lastProgressEmitUptime = now
      return dispatchStatusLocked(buildStatusLocked())
    }
    notify?()
  }

  private func dispatchStatusLocked(_ status: VibeOtaStatus) -> (@Sendable () -> Void)? {
    guard let listener = statusListener else { return nil }
    if let queue = statusListenerQueue {
      queue.async { listener(status) }
      return nil
    }
    return { listener(status) }
  }

  private func buildStatusLocked() -> VibeOtaStatus {
    let active =
      launchPrepared ? runningVersion : (state.activeVersion ?? config.bundledWebVersion)
    let isOta = launchPrepared ? (runningOtaDir != nil) : (state.activeVersion != nil)
    return VibeOtaStatus(
      bundledVersion: config.bundledWebVersion,
      activeVersion: active,
      isOtaActive: isOta,
      pendingVersion: state.pendingVersion,
      nativeBridgeVersion: config.nativeBridgeVersion,
      manifestUrl: config.manifestUrl,
      isSyncing: syncInFlight,
      syncPhase: syncInFlight ? syncPhase : .idle,
      syncTargetVersion: syncInFlight ? syncTargetVersion : nil,
      syncDownloadedBytes: syncInFlight ? syncDownloadedBytes : nil,
      syncTotalBytes: syncInFlight ? syncTotalBytes : nil
    )
  }

  private func usableVersionOrNil(_ candidate: String?, bundled: String) -> String? {
    guard let candidate, !state.isFailed(candidate),
      VibeOtaSemver.compare(candidate, bundled) > 0,
      hasValidBundleOnDisk(candidate)
    else { return nil }
    return candidate
  }

  private func hasValidBundleOnDisk(_ version: String) -> Bool {
    guard VibeOtaSemver.isValid(version) else { return false }
    let dir = bundleDir(version)
    let index = dir.appendingPathComponent("index.html")
    var isDir: ObjCBool = false
    guard FileManager.default.fileExists(atPath: index.path, isDirectory: &isDir),
      !isDir.boolValue,
      let attrs = try? FileManager.default.attributesOfItem(atPath: index.path),
      let size = attrs[.size] as? Int64
    else { return false }
    return size > 0
  }

  private func bundleDir(_ version: String) -> URL {
    precondition(VibeOtaSemver.isValid(version), "Invalid OTA version: \(version)")
    return bundlesDir.appendingPathComponent(version, isDirectory: true)
  }

  private func highestVersion(_ versions: [String?]) -> String {
    var best = "0.0.0"
    for v in versions {
      if let v, VibeOtaSemver.isValid(v), VibeOtaSemver.compare(v, best) > 0 {
        best = v
      }
    }
    return best
  }

  private func garbageCollectBundlesLocked() {
    let fm = FileManager.default
    guard
      let children = try? fm.contentsOfDirectory(
        at: bundlesDir, includingPropertiesForKeys: nil)
    else { return }
    var keep: Set<String> = []
    if let v = state.activeVersion { keep.insert(v) }
    if let v = state.pendingVersion { keep.insert(v) }
    if let v = state.previousVersion { keep.insert(v) }
    if let dir = runningOtaDir { keep.insert(dir.lastPathComponent) }
    for child in children where !keep.contains(child.lastPathComponent) {
      try? fm.removeItem(at: child)
    }
  }

  private func garbageCollectStagingWhenIdleLocked() {
    guard !syncInFlight else { return }
    let fm = FileManager.default
    guard
      let children = try? fm.contentsOfDirectory(
        at: stagingDir, includingPropertiesForKeys: nil)
    else { return }
    for child in children {
      try? fm.removeItem(at: child)
    }
  }

  private func persistQuietlyLocked() {
    do {
      try state.save(to: stateURL)
    } catch {
      logger("failed to persist OTA state: \(error.localizedDescription)")
    }
  }
}
