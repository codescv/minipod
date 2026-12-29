// Copyright 2026 Google LLC

import Darwin
import Foundation
import OSLog
import os

// MARK: - Module-level uncaught NSException handler state (non-capturing `@convention(c)` safe)

private let gCrashStateLock = NSLock()
private nonisolated(unsafe) var gPreviousExceptionHandler: (@convention(c) (NSException) -> Void)?
private nonisolated(unsafe) var gCrashHandlerInstalled = false
private nonisolated(unsafe) var gCrashFileURL: URL?
private nonisolated(unsafe) var gCrashLogSource: VibeDiagnosticLog?

/// Non-capturing C-convention uncaught Objective-C `NSException` handler.
///
/// Uses non-blocking `NSLock.try()` for both crash-state lookup and ring-buffer snapshot so a crash
/// occurring while either lock is held never deadlocks.
private func vibeUncaughtExceptionHandler(_ exception: NSException) {
  let state: (URL?, VibeDiagnosticLog?, (@convention(c) (NSException) -> Void)?) =
    gCrashStateLock.try()
    ? {
      defer { gCrashStateLock.unlock() }
      return (gCrashFileURL, gCrashLogSource, gPreviousExceptionHandler)
    }()
    : (nil, nil, nil)

  if let crashURL = state.0 {
    let recentLines = state.1?.recentLinesSnapshotNonBlocking(limit: 40) ?? []
    let crashRedactor = state.1?.extraRedactorNonBlocking()
    VibeDiagnosticLog.recordCrash(
      name: exception.name.rawValue,
      reason: exception.reason,
      stack: exception.callStackSymbols,
      ringLines: recentLines,
      to: crashURL,
      extraRedactor: crashRedactor
    )
  }
  state.2?(exception)
}

// MARK: - Supporting Types

/// A single timestamped diagnostic ring-buffer entry.
public struct VibeDiagnosticEntry: Sendable, Equatable {
  public let timestamp: Date
  public let tag: String
  public let formattedLine: String
  public let utf8ByteCount: Int

  public init(timestamp: Date, tag: String, formattedLine: String, utf8ByteCount: Int) {
    self.timestamp = timestamp
    self.tag = tag
    self.formattedLine = formattedLine
    self.utf8ByteCount = utf8ByteCount
  }
}

/// Snapshot of in-memory ring-buffer occupancy.
public struct VibeDiagnosticStats: Sendable, Equatable {
  public let entryCount: Int
  public let totalBytes: Int
  public let droppedCount: Int

  public init(entryCount: Int, totalBytes: Int, droppedCount: Int) {
    self.entryCount = entryCount
    self.totalBytes = totalBytes
    self.droppedCount = droppedCount
  }
}

/// Additional diagnostic text section merged into the single exported `.txt` payload (e.g.,
/// Capacitor Web JS ring buffer or MiniFile verbose disk log tail).
public struct VibeDiagnosticExtraSection: Sendable, Equatable {
  public let title: String
  public let content: String
  public let maxBytes: Int

  public init(title: String, content: String, maxBytes: Int = 48 * 1024) {
    self.title = title
    self.content = content
    self.maxBytes = maxBytes
  }
}

/// Metadata embedded into the exported diagnostic `.txt` header so the attachment is
/// self-identifying and routable even if an email client drops Subject or Body.
public struct VibeDiagnosticExportContext: Sendable, Equatable {
  public let appName: String
  public let appSlug: String
  public let projectAlias: String
  public let appVersion: String
  public let appBuild: String
  public let subject: String?
  public let userTitle: String?
  public let userDescription: String?
  public let stateLines: [String]
  public let extraSections: [VibeDiagnosticExtraSection]

  public init(
    appName: String,
    appSlug: String,
    projectAlias: String? = nil,
    appVersion: String,
    appBuild: String = "",
    subject: String? = nil,
    userTitle: String? = nil,
    userDescription: String? = nil,
    stateLines: [String] = [],
    extraSections: [VibeDiagnosticExtraSection] = []
  ) {
    self.appName = appName
    self.appSlug = appSlug
    let resolvedAlias = (projectAlias ?? appSlug).trimmingCharacters(in: .whitespacesAndNewlines)
    self.projectAlias = resolvedAlias.isEmpty ? appSlug : resolvedAlias
    self.appVersion = appVersion
    self.appBuild = appBuild
    self.subject = subject
    self.userTitle = userTitle
    self.userDescription = userDescription
    self.stateLines = stateLines
    self.extraSections = extraSections
  }
}

// MARK: - VibeDiagnosticLog

/// Pure in-memory bounded diagnostic ring buffer with crash-only persistence and on-demand
/// 10-minute log export (`<= 192 KiB` UTF-8).
///
/// Normal operation performs **strictly zero disk writes**.
public final class VibeDiagnosticLog: @unchecked Sendable {
  public static let shared = VibeDiagnosticLog()

  public static let defaultMaxEntries = 2000
  public static let defaultMaxBytes = 256 * 1024
  public static let defaultWindowSeconds: TimeInterval = 600
  public static let defaultMaxExportBytes = 192 * 1024
  public static let maxCrashFileBytes = 32 * 1024
  public static let crashInclusionWindowSeconds: TimeInterval = 1800
  public static let maxMessageChars = 4000
  public static let tempFileRetentionSeconds: TimeInterval = 24 * 3600
  public static let defaultOSLogMaxLines = 500
  public static let defaultOSLogMaxBytes = 64 * 1024
  public static let defaultOSLogDeadlineSeconds: TimeInterval = 1.5

  private static let defaultRingSectionBudget = 112 * 1024
  private static let defaultSystemLogSectionBudget = 64 * 1024
  private static let internalLogger = Logger(
    subsystem: "dev.minipod.app.feedback",
    category: "VibeDiagnosticLog"
  )

  public let maxEntries: Int
  public let maxBytes: Int

  private let lock = NSLock()
  private let redactorLock = NSLock()
  private var storage: [VibeDiagnosticEntry] = []
  private var headIndex = 0
  private var totalBytes = 0
  private var droppedCount = 0
  private var configuredCrashFileURL: URL?
  private var configuredExtraRedactor: (@Sendable (String) -> String)?

  public init(
    maxEntries: Int = VibeDiagnosticLog.defaultMaxEntries,
    maxBytes: Int = VibeDiagnosticLog.defaultMaxBytes,
    crashFileURL: URL? = nil,
    extraRedactor: (@Sendable (String) -> String)? = nil
  ) {
    self.maxEntries = max(1, maxEntries)
    self.maxBytes = max(64, maxBytes)
    self.configuredCrashFileURL = crashFileURL
    self.configuredExtraRedactor = extraRedactor
  }

  /// Optional app-specific redactor invoked after `VibeLogRedactor.redact` across ring-buffer,
  /// crash, `OSLogStore`, header, and extra-section text before newline escaping or truncation.
  public var extraRedactor: (@Sendable (String) -> String)? {
    get {
      redactorLock.lock()
      defer { redactorLock.unlock() }
      return configuredExtraRedactor
    }
    set {
      redactorLock.lock()
      configuredExtraRedactor = newValue
      redactorLock.unlock()
    }
  }

  /// Installs or clears an app-specific redactor on this diagnostic logger.
  public func setExtraRedactor(_ redactor: (@Sendable (String) -> String)?) {
    extraRedactor = redactor
  }

  fileprivate func extraRedactorNonBlocking() -> (@Sendable (String) -> String)? {
    guard redactorLock.try() else { return nil }
    defer { redactorLock.unlock() }
    return configuredExtraRedactor
  }

  /// Current ring-buffer occupancy statistics.
  public var stats: VibeDiagnosticStats {
    lock.lock()
    defer { lock.unlock() }
    return VibeDiagnosticStats(
      entryCount: storage.count - headIndex,
      totalBytes: totalBytes,
      droppedCount: droppedCount
    )
  }

  /// Configured `last_crash.txt` location, if crash recording has been configured.
  public var crashFileURL: URL? {
    lock.lock()
    defer { lock.unlock() }
    return configuredCrashFileURL
  }

  /// Appends a single-line, redacted breadcrumb to the in-memory ring buffer.
  ///
  /// Performs zero disk I/O. Redacts secrets BEFORE truncating to `maxMessageChars` (4000 chars).
  public func log(
    _ tag: String,
    _ message: @autoclosure () -> String,
    date: Date = Date(),
    timeZone: TimeZone = .current
  ) {
    let raw = message()
    var line = Self.formatLine(
      date: date,
      timeZone: timeZone,
      tag: tag,
      message: raw,
      extraRedactor: extraRedactor
    )
    var byteCount = line.utf8.count
    if byteCount > maxBytes {
      line = Self.truncateUTF8Prefix(line, maxBytes: maxBytes, ensureTrailingNewline: true)
      byteCount = line.utf8.count
    }
    let cleanTag = Self.sanitizeTag(tag)
    let entry = VibeDiagnosticEntry(
      timestamp: date,
      tag: cleanTag,
      formattedLine: line,
      utf8ByteCount: byteCount
    )

    lock.lock()
    defer { lock.unlock() }
    storage.append(entry)
    totalBytes += byteCount

    while (storage.count - headIndex) > maxEntries || totalBytes > maxBytes {
      let evicted = storage[headIndex]
      headIndex += 1
      totalBytes -= evicted.utf8ByteCount
      droppedCount += 1
    }

    if headIndex >= 512 && headIndex * 2 >= storage.count {
      storage.removeFirst(headIndex)
      headIndex = 0
    }
  }

  /// Removes all entries from the in-memory ring buffer.
  public func clear() {
    lock.lock()
    defer { lock.unlock() }
    storage.removeAll(keepingCapacity: false)
    headIndex = 0
    totalBytes = 0
    droppedCount = 0
  }

  /// Returns entries recorded within `[now - windowSeconds, +inf)` in chronological order.
  public func recentEntries(
    windowSeconds: TimeInterval = VibeDiagnosticLog.defaultWindowSeconds,
    now: Date = Date()
  ) -> [VibeDiagnosticEntry] {
    let cutoff = now.addingTimeInterval(-max(0, windowSeconds))
    lock.lock()
    defer { lock.unlock() }
    guard headIndex < storage.count else { return [] }
    return storage[headIndex...].filter { $0.timestamp >= cutoff }
  }

  /// Non-blocking snapshot of up to `limit` newest formatted lines for crash-handler use.
  ///
  /// Returns `[]` immediately if `lock` is currently held, avoiding deadlocks inside crash hooks.
  public func recentLinesSnapshotNonBlocking(limit: Int = 40) -> [String] {
    guard limit > 0, lock.try() else { return [] }
    defer { lock.unlock() }
    let count = storage.count - headIndex
    guard count > 0 else { return [] }
    let start = max(headIndex, storage.count - limit)
    return storage[start...].map { line in
      line.formattedLine.hasSuffix("\n")
        ? String(line.formattedLine.dropLast()) : line.formattedLine
    }
  }

  // MARK: - Crash-Only Persistence

  /// Default path `<Application Support>/<storageSubdir>/diag/last_crash.txt` (not created on disk
  /// until an actual crash is recorded).
  public static func defaultCrashFileURL(storageSubdir: String) -> URL {
    let cleanSubdir = sanitizeSlug(storageSubdir, fallback: "VibeApp")
    let appSupport =
      FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first
      ?? FileManager.default.temporaryDirectory
    return
      appSupport
      .appendingPathComponent(cleanSubdir, isDirectory: true)
      .appendingPathComponent("diag", isDirectory: true)
      .appendingPathComponent("last_crash.txt")
  }

  /// Installs the non-capturing `@convention(c)` uncaught Objective-C `NSException` handler.
  ///
  /// Performs **zero disk writes** during installation.
  ///
  /// Scope caveat: On iOS, Swift runtime traps (`fatalError`, force-unwrap `nil`, array bounds)
  /// terminate via `SIGTRAP`/`SIGILL` rather than Objective-C `NSException`. We intentionally do
  /// not install async-signal-unsafe Swift/Foundation code in POSIX signal handlers;
  /// `[PREVIOUS CRASH]` covers Objective-C `NSException`s while `OSLogStore` and the ring buffer
  /// provide runtime diagnostics leading up to failures.
  public func installCrashHandler(storageSubdir: String, crashFileURL overrideURL: URL? = nil) {
    let targetURL = overrideURL ?? Self.defaultCrashFileURL(storageSubdir: storageSubdir)
    lock.lock()
    configuredCrashFileURL = targetURL
    lock.unlock()

    gCrashStateLock.lock()
    gCrashFileURL = targetURL
    gCrashLogSource = self
    if !gCrashHandlerInstalled {
      gPreviousExceptionHandler = NSGetUncaughtExceptionHandler()
      gCrashHandlerInstalled = true
      NSSetUncaughtExceptionHandler(vibeUncaughtExceptionHandler)
    }
    gCrashStateLock.unlock()
  }

  /// Deterministic crash-recording seam callable from both the uncaught `NSException` handler and
  /// XCTests. Redacts all secrets, caps UTF-8 output to `<= 32 KiB`, and writes atomically.
  @discardableResult
  public static func recordCrash(
    name: String,
    reason: String?,
    stack: [String],
    ringLines: [String] = [],
    to fileURL: URL,
    date: Date = Date(),
    timeZone: TimeZone = .current,
    maxBytes: Int = VibeDiagnosticLog.maxCrashFileBytes,
    extraRedactor: (@Sendable (String) -> String)? = nil
  ) -> Bool {
    let ts = formatTimestamp(date, timeZone: timeZone)
    var sections: [String] = [
      "# crash_time: \(ts)",
      "# exception: \(name)",
      "# reason: \(reason ?? "")",
    ]
    if !stack.isEmpty {
      sections.append("[STACK]")
      sections.append(stack.joined(separator: "\n"))
    }
    if !ringLines.isEmpty {
      sections.append("[RECENT LOGS]")
      sections.append(ringLines.joined(separator: "\n"))
    }
    let rawPayload = sections.joined(separator: "\n") + "\n"
    let redacted = applyRedaction(rawPayload, extraRedactor: extraRedactor)
    let capped = truncateUTF8Prefix(
      redacted,
      maxBytes: max(64, maxBytes),
      ensureTrailingNewline: true
    )

    let fm = FileManager.default
    do {
      try fm.createDirectory(
        at: fileURL.deletingLastPathComponent(),
        withIntermediateDirectories: true
      )
      try Data(capped.utf8).write(
        to: fileURL,
        options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication]
      )
      return true
    } catch {
      internalLogger.error(
        "Failed to write crash log: \(error.localizedDescription, privacy: .public)")
      return false
    }
  }

  /// Instance convenience seam writing to this logger's configured `crashFileURL` (plus recent
  /// non-blocking ring lines).
  @discardableResult
  public func recordCrash(
    name: String,
    reason: String?,
    stack: [String],
    to overrideURL: URL? = nil,
    date: Date = Date(),
    timeZone: TimeZone = .current
  ) -> Bool {
    guard let targetURL = overrideURL ?? crashFileURL else { return false }
    let recentLines = recentLinesSnapshotNonBlocking(limit: 40)
    return Self.recordCrash(
      name: name,
      reason: reason,
      stack: stack,
      ringLines: recentLines,
      to: targetURL,
      date: date,
      timeZone: timeZone,
      extraRedactor: extraRedactor
    )
  }

  // MARK: - System OSLog Collection

  /// Collects recent process-scoped `OSLogStore` entries within `windowSeconds`, enforcing an
  /// explicit in-loop `entry.date >= cutoff` check, a hard monotonic `deadlineSeconds` (1.5 s), and
  /// `maxLines` (500) / `maxBytes` (64 KiB) output caps. Degrades gracefully to `[]`.
  public static func collectOSLogLines(
    windowSeconds: TimeInterval = VibeDiagnosticLog.defaultWindowSeconds,
    maxLines: Int = VibeDiagnosticLog.defaultOSLogMaxLines,
    maxBytes: Int = VibeDiagnosticLog.defaultOSLogMaxBytes,
    deadlineSeconds: TimeInterval = VibeDiagnosticLog.defaultOSLogDeadlineSeconds,
    now: Date = Date(),
    timeZone: TimeZone = .current,
    extraRedactor: (@Sendable (String) -> String)? = nil
  ) -> [String] {
    guard maxLines > 0, maxBytes > 0 else { return [] }
    let cutoff = now.addingTimeInterval(-max(0, windowSeconds))
    let startNanos = DispatchTime.now().uptimeNanoseconds
    let deadlineNanos = UInt64(max(0.05, deadlineSeconds) * 1_000_000_000.0)

    do {
      let store = try OSLogStore(scope: .currentProcessIdentifier)
      let position = store.position(date: cutoff)
      let entries = try store.getEntries(at: position)

      var lines: [String] = []
      var head = 0
      var bytes = 0

      for entry in entries {
        let elapsed = DispatchTime.now().uptimeNanoseconds &- startNanos
        if elapsed >= deadlineNanos {
          break
        }
        guard entry.date >= cutoff else { continue }
        let msg = entry.composedMessage
        guard !msg.isEmpty else { continue }

        let category: String
        if let logEntry = entry as? OSLogEntryLog, !logEntry.category.isEmpty {
          category = "OSLOG_\(logEntry.category)"
        } else {
          category = "OSLOG"
        }

        let formatted = formatLine(
          date: entry.date,
          timeZone: timeZone,
          tag: category,
          message: msg,
          extraRedactor: extraRedactor
        )
        let lineNoNL = formatted.hasSuffix("\n") ? String(formatted.dropLast()) : formatted
        let lineBytes = lineNoNL.utf8.count + 1
        if lineBytes > maxBytes {
          continue
        }

        lines.append(lineNoNL)
        bytes += lineBytes
        while (lines.count - head) > maxLines || bytes > maxBytes {
          bytes -= (lines[head].utf8.count + 1)
          head += 1
        }
        if head >= 256 && head * 2 >= lines.count {
          lines.removeFirst(head)
          head = 0
        }
      }

      if head > 0 {
        return Array(lines[head...])
      }
      return lines
    } catch {
      internalLogger.debug(
        "OSLogStore unavailable: \(error.localizedDescription, privacy: .public)")
      return []
    }
  }

  /// Off-main-thread wrapper around `collectOSLogLines(...)`.
  public static func collectOSLogLinesAsync(
    windowSeconds: TimeInterval = VibeDiagnosticLog.defaultWindowSeconds,
    maxLines: Int = VibeDiagnosticLog.defaultOSLogMaxLines,
    maxBytes: Int = VibeDiagnosticLog.defaultOSLogMaxBytes,
    deadlineSeconds: TimeInterval = VibeDiagnosticLog.defaultOSLogDeadlineSeconds,
    now: Date = Date(),
    timeZone: TimeZone = .current,
    extraRedactor: (@Sendable (String) -> String)? = nil
  ) async -> [String] {
    await Task.detached(priority: .utility) {
      Self.collectOSLogLines(
        windowSeconds: windowSeconds,
        maxLines: maxLines,
        maxBytes: maxBytes,
        deadlineSeconds: deadlineSeconds,
        now: now,
        timeZone: timeZone,
        extraRedactor: extraRedactor
      )
    }.value
  }

  // MARK: - Export & Temp Attachment Staging

  /// Builds the self-contained `<= 192 KiB` UTF-8 diagnostic report merging header, user title &
  /// description, `<= 30 min` previous crash, last 10-minute in-memory ring buffer, extra sections,
  /// and last 10-minute process `OSLogStore` output.
  public func exportRecentLog(
    context: VibeDiagnosticExportContext,
    windowSeconds: TimeInterval = VibeDiagnosticLog.defaultWindowSeconds,
    maxBytes: Int = VibeDiagnosticLog.defaultMaxExportBytes,
    includeOSLog: Bool = true,
    osLogLines overrideOSLogLines: [String]? = nil,
    crashFileURL overrideCrashFileURL: URL? = nil,
    extraRedactor overrideExtraRedactor: (@Sendable (String) -> String)? = nil,
    now: Date = Date(),
    timeZone: TimeZone = .current
  ) -> String {
    let totalBudget = max(512, maxBytes)
    let snapshotStats = stats
    let recent = recentEntries(windowSeconds: windowSeconds, now: now)
    let effectiveRedactor = resolvedRedactor(override: overrideExtraRedactor)

    // 1. Header & user report (always preserved; embeds Subject: & Project: for self-routing).
    let header = buildExportHeader(
      context: context,
      ringCount: recent.count,
      droppedCount: snapshotStats.droppedCount,
      windowSeconds: windowSeconds,
      now: now,
      timeZone: timeZone,
      extraRedactor: effectiveRedactor
    )
    var output = header
    var remaining = max(0, totalBudget - output.utf8.count)

    // 2. Previous crash (included ONLY if file exists AND mtime <= 30 min old; lazily purge > 24h).
    if let crashURL = overrideCrashFileURL ?? crashFileURL,
      let crashText = loadRecentCrashText(at: crashURL, now: now),
      !crashText.isEmpty
    {
      let sectionHeader = "\n[PREVIOUS CRASH]\n"
      let sectionBudget = min(Self.maxCrashFileBytes, max(0, remaining - sectionHeader.utf8.count))
      if sectionBudget > 64 {
        let redactedCrash = Self.applyRedaction(crashText, extraRedactor: effectiveRedactor)
        let cappedCrash = Self.truncateUTF8Prefix(
          redactedCrash,
          maxBytes: sectionBudget,
          ensureTrailingNewline: true
        )
        let block = sectionHeader + cappedCrash
        if block.utf8.count <= remaining {
          output.append(block)
          remaining -= block.utf8.count
        }
      }
    }

    // 3. App ring buffer (last 10m, priority budget up to 112 KiB, newest-preserving truncation).
    let windowMinutes = max(1, Int((windowSeconds / 60.0).rounded()))
    let ringText: String
    if let effectiveRedactor {
      ringText =
        recent
        .map { Self.applyRedaction($0.formattedLine, extraRedactor: effectiveRedactor) }
        .joined()
    } else {
      ringText = recent.map(\.formattedLine).joined()
    }
    if !ringText.isEmpty && remaining > 64 {
      let sectionHeader = "\n[APP RING BUFFER — last \(windowMinutes)m]\n"
      let ringBudget = min(
        Self.defaultRingSectionBudget,
        max(0, remaining - sectionHeader.utf8.count)
      )
      if ringBudget > 64 {
        let truncatedRing = Self.truncateNewestPreserving(ringText, maxBytes: ringBudget)
        var block = sectionHeader + truncatedRing
        if !block.hasSuffix("\n") { block.append("\n") }
        if block.utf8.count <= remaining {
          output.append(block)
          remaining -= block.utf8.count
        }
      }
    }

    // 4. Extra sections (Web JS ring buffer, MiniFile verbose disk log tail, etc.).
    // Pre-cap raw content to <= 64 KiB (newest-preserving) before running redaction regexes so
    // oversized bridge payloads cannot stall export.
    for section in context.extraSections {
      let trimmed = section.content.trimmingCharacters(in: .whitespacesAndNewlines)
      guard !trimmed.isEmpty, remaining > 64 else { continue }
      let cleanTitle = section.title.trimmingCharacters(in: .whitespacesAndNewlines)
      let sectionHeader = "\n[\(cleanTitle.isEmpty ? "EXTRA LOGS" : cleanTitle)]\n"
      let budget = min(max(64, section.maxBytes), max(0, remaining - sectionHeader.utf8.count))
      guard budget > 64 else { continue }
      let preRedactCap = min(max(64, section.maxBytes), 64 * 1024)
      let boundedRaw = Self.truncateNewestPreserving(trimmed + "\n", maxBytes: preRedactCap)
      let redacted = Self.applyRedaction(boundedRaw, extraRedactor: effectiveRedactor)
      let truncated = Self.truncateNewestPreserving(redacted, maxBytes: budget)
      var block = sectionHeader + truncated
      if !block.hasSuffix("\n") { block.append("\n") }
      if block.utf8.count <= remaining {
        output.append(block)
        remaining -= block.utf8.count
      }
    }

    // 5. System OSLog (remaining budget, max 64 KiB, newest-preserving truncation).
    let systemLines: [String]
    if let overrideOSLogLines {
      systemLines = overrideOSLogLines
    } else if includeOSLog {
      systemLines = Self.collectOSLogLines(
        windowSeconds: windowSeconds,
        now: now,
        timeZone: timeZone,
        extraRedactor: effectiveRedactor
      )
    } else {
      systemLines = []
    }

    if !systemLines.isEmpty && remaining > 64 {
      let sectionHeader = "\n[SYSTEM LOG — last \(windowMinutes)m]\n"
      let osBudget = min(
        Self.defaultSystemLogSectionBudget,
        max(0, remaining - sectionHeader.utf8.count)
      )
      if osBudget > 64 {
        let rawOS =
          systemLines
          .map { Self.applyRedaction($0, extraRedactor: effectiveRedactor) }
          .joined(separator: "\n") + "\n"
        let truncatedOS = Self.truncateNewestPreserving(rawOS, maxBytes: osBudget)
        var block = sectionHeader + truncatedOS
        if !block.hasSuffix("\n") { block.append("\n") }
        if block.utf8.count <= remaining {
          output.append(block)
          remaining -= block.utf8.count
        }
      }
    }

    if !output.hasSuffix("\n") {
      output.append("\n")
    }
    if output.utf8.count > totalBudget {
      return Self.truncateUTF8Prefix(output, maxBytes: totalBudget, ensureTrailingNewline: true)
    }
    return output
  }

  /// Runs OSLog collection and report assembly on a detached `.utility` task so `@MainActor` UI
  /// callers never block the main thread.
  public func exportRecentLogAsync(
    context: VibeDiagnosticExportContext,
    windowSeconds: TimeInterval = VibeDiagnosticLog.defaultWindowSeconds,
    maxBytes: Int = VibeDiagnosticLog.defaultMaxExportBytes,
    includeOSLog: Bool = true,
    osLogLines overrideOSLogLines: [String]? = nil,
    crashFileURL overrideCrashFileURL: URL? = nil,
    extraRedactor overrideExtraRedactor: (@Sendable (String) -> String)? = nil,
    now: Date = Date(),
    timeZone: TimeZone = .current
  ) async -> String {
    let effectiveRedactor = resolvedRedactor(override: overrideExtraRedactor)
    let osLines: [String]
    if let overrideOSLogLines {
      osLines = overrideOSLogLines
    } else if includeOSLog {
      osLines = await Self.collectOSLogLinesAsync(
        windowSeconds: windowSeconds,
        now: now,
        timeZone: timeZone,
        extraRedactor: effectiveRedactor
      )
    } else {
      osLines = []
    }
    return await Task.detached(priority: .utility) {
      self.exportRecentLog(
        context: context,
        windowSeconds: windowSeconds,
        maxBytes: maxBytes,
        includeOSLog: includeOSLog,
        osLogLines: osLines,
        crashFileURL: overrideCrashFileURL,
        extraRedactor: overrideExtraRedactor,
        now: now,
        timeZone: timeZone
      )
    }.value
  }

  /// Default staging directory `tmp/feedback/`.
  public static var defaultTempFeedbackDirectory: URL {
    FileManager.default.temporaryDirectory.appendingPathComponent("feedback", isDirectory: true)
  }

  /// Builds the canonical attachment filename `<slug>-ios-diag-YYYYMMDD-HHmmss.txt`.
  public static func makeLogFileName(
    appSlug: String,
    date: Date = Date(),
    timeZone: TimeZone = .current
  ) -> String {
    let slug = sanitizeSlug(appSlug, fallback: "app").lowercased()
    let stamp = formatFilenameTimestamp(date, timeZone: timeZone)
    return "\(slug)-ios-diag-\(stamp).txt"
  }

  /// Purges ONLY files older than 24 hours in `directory`, preserving all recent sibling files.
  public static func purgeExpiredTempFiles(
    in directory: URL = defaultTempFeedbackDirectory,
    now: Date = Date(),
    maxAgeSeconds: TimeInterval = tempFileRetentionSeconds
  ) {
    let fm = FileManager.default
    guard
      let urls = try? fm.contentsOfDirectory(
        at: directory,
        includingPropertiesForKeys: [.contentModificationDateKey],
        options: [.skipsHiddenFiles]
      )
    else { return }
    let cutoff = now.addingTimeInterval(-max(0, maxAgeSeconds))
    for url in urls {
      guard
        let values = try? url.resourceValues(forKeys: [.contentModificationDateKey]),
        let mtime = values.contentModificationDate
      else { continue }
      if mtime < cutoff {
        try? fm.removeItem(at: url)
      }
    }
  }

  /// Stages an arbitrary feedback attachment in `tmp/feedback/` without deleting recent sibling
  /// files (purges only files older than 24 hours).
  public static func stageTempFile(
    data: Data,
    fileName: String,
    directory: URL = defaultTempFeedbackDirectory,
    now: Date = Date()
  ) throws -> URL {
    let fm = FileManager.default
    try fm.createDirectory(at: directory, withIntermediateDirectories: true)
    purgeExpiredTempFiles(in: directory, now: now)

    let cleanName = sanitizeAttachmentFileName(fileName, fallback: "feedback-attachment.dat")
    var candidate = directory.appendingPathComponent(cleanName)
    if fm.fileExists(atPath: candidate.path) {
      let base = candidate.deletingPathExtension().lastPathComponent
      let ext = candidate.pathExtension
      for suffix in 2...999 {
        let nextName = ext.isEmpty ? "\(base)-\(suffix)" : "\(base)-\(suffix).\(ext)"
        let nextURL = directory.appendingPathComponent(nextName)
        if !fm.fileExists(atPath: nextURL.path) {
          candidate = nextURL
          break
        }
      }
    }
    try data.write(
      to: candidate,
      options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication]
    )
    return candidate
  }

  /// Writes `tmp/feedback/<slug>-ios-diag-YYYYMMDD-HHmmss.txt`, purging ONLY files older than 24h.
  public static func writeTempLogFile(
    text: String,
    appSlug: String,
    directory: URL = defaultTempFeedbackDirectory,
    date: Date = Date(),
    timeZone: TimeZone = .current
  ) throws -> URL {
    let fileName = makeLogFileName(appSlug: appSlug, date: date, timeZone: timeZone)
    return try stageTempFile(
      data: Data(text.utf8),
      fileName: fileName,
      directory: directory,
      now: date
    )
  }

  /// Exports recent logs and writes them to `tmp/feedback/<slug>-ios-diag-YYYYMMDD-HHmmss.txt`.
  public func writeTempLogFile(
    context: VibeDiagnosticExportContext,
    directory: URL = defaultTempFeedbackDirectory,
    windowSeconds: TimeInterval = VibeDiagnosticLog.defaultWindowSeconds,
    maxBytes: Int = VibeDiagnosticLog.defaultMaxExportBytes,
    includeOSLog: Bool = true,
    osLogLines: [String]? = nil,
    crashFileURL: URL? = nil,
    extraRedactor: (@Sendable (String) -> String)? = nil,
    date: Date = Date(),
    timeZone: TimeZone = .current
  ) throws -> URL {
    let text = exportRecentLog(
      context: context,
      windowSeconds: windowSeconds,
      maxBytes: maxBytes,
      includeOSLog: includeOSLog,
      osLogLines: osLogLines,
      crashFileURL: crashFileURL,
      extraRedactor: extraRedactor,
      now: date,
      timeZone: timeZone
    )
    return try Self.writeTempLogFile(
      text: text,
      appSlug: context.appSlug,
      directory: directory,
      date: date,
      timeZone: timeZone
    )
  }

  // MARK: - Formatting & Truncation Helpers

  /// Formats `YYYY-MM-DDTHH:mm:ss.SSS±HH:MM` (local numeric UTC offset, never `Z`).
  public static func formatTimestamp(_ date: Date, timeZone: TimeZone = .current) -> String {
    let totalMillis = Int64(floor(date.timeIntervalSince1970 * 1000.0))
    let wholeSeconds = totalMillis >= 0 ? (totalMillis / 1000) : ((totalMillis - 999) / 1000)
    let millis = Int(totalMillis - wholeSeconds * 1000)
    let secDate = Date(timeIntervalSince1970: TimeInterval(wholeSeconds))
    var cal = Calendar(identifier: .gregorian)
    cal.timeZone = timeZone
    let c = cal.dateComponents([.year, .month, .day, .hour, .minute, .second], from: secDate)
    let offsetSec = timeZone.secondsFromGMT(for: secDate)
    let sign = offsetSec >= 0 ? "+" : "-"
    let absMin = abs(offsetSec) / 60
    let offH = absMin / 60
    let offM = absMin % 60
    return String(
      format: "%04d-%02d-%02dT%02d:%02d:%02d.%03d%@%02d:%02d",
      c.year ?? 1970, c.month ?? 1, c.day ?? 1,
      c.hour ?? 0, c.minute ?? 0, c.second ?? 0,
      millis, sign, offH, offM
    )
  }

  /// Formats `YYYYMMDD-HHmmss` for diagnostic export filenames.
  public static func formatFilenameTimestamp(_ date: Date, timeZone: TimeZone = .current) -> String
  {
    var cal = Calendar(identifier: .gregorian)
    cal.timeZone = timeZone
    let c = cal.dateComponents([.year, .month, .day, .hour, .minute, .second], from: date)
    return String(
      format: "%04d%02d%02d-%02d%02d%02d",
      c.year ?? 1970, c.month ?? 1, c.day ?? 1,
      c.hour ?? 0, c.minute ?? 0, c.second ?? 0
    )
  }

  /// Sanitizes a log tag to `[A-Z0-9_-]` with `"APP"` fallback.
  public static func sanitizeTag(_ raw: String) -> String {
    let upper = raw.trimmingCharacters(in: .whitespacesAndNewlines).uppercased()
    var out = ""
    out.reserveCapacity(min(32, upper.count))
    var lastWasUnderscore = false
    for scalar in upper.unicodeScalars {
      if (scalar.value >= 65 && scalar.value <= 90)
        || (scalar.value >= 48 && scalar.value <= 57)
        || scalar == "-"
      {
        out.unicodeScalars.append(scalar)
        lastWasUnderscore = false
      } else if scalar == "_" || CharacterSet.whitespacesAndNewlines.contains(scalar) {
        if !out.isEmpty && !lastWasUnderscore {
          out.append("_")
          lastWasUnderscore = true
        }
      }
      if out.count >= 32 { break }
    }
    let trimmed = out.trimmingCharacters(in: CharacterSet(charactersIn: "_"))
    return trimmed.isEmpty ? "APP" : trimmed
  }

  /// Formats `YYYY-MM-DDTHH:mm:ss.SSS±HH:MM [TAG] <redacted single-line message>\n`.
  ///
  /// Redacts the raw message **before** collapsing newlines to `\\n` and **before** truncating at
  /// `maxMessageChars` (4000) so secrets at the start of continuation lines are never missed and
  /// truncation never bisects a secret token.
  public static func formatLine(
    date: Date = Date(),
    timeZone: TimeZone = .current,
    tag: String,
    message: String,
    extraRedactor: (@Sendable (String) -> String)? = nil
  ) -> String {
    let ts = formatTimestamp(date, timeZone: timeZone)
    let cleanTag = sanitizeTag(tag)
    let redacted = applyRedaction(message, extraRedactor: extraRedactor)
    let escaped =
      redacted
      .replacingOccurrences(of: "\r\n", with: "\\n")
      .replacingOccurrences(of: "\r", with: "\\n")
      .replacingOccurrences(of: "\n", with: "\\n")
    let capped: String
    if escaped.count > maxMessageChars {
      capped = String(escaped.prefix(maxMessageChars - 1)) + "…"
    } else {
      capped = escaped
    }
    return "\(ts) [\(cleanTag)] \(capped)\n"
  }

  /// Hardware machine identifier from `uname` (e.g., `iPhone16,2`, `iPad14,6`, or `arm64`).
  public static func hardwareModelIdentifier() -> String {
    var sysinfo = utsname()
    uname(&sysinfo)
    let bytes = withUnsafeBytes(of: &sysinfo.machine) { raw -> [UInt8] in
      raw.prefix { $0 != 0 }
    }
    let s = String(decoding: bytes, as: UTF8.self).trimmingCharacters(in: .whitespacesAndNewlines)
    return s.isEmpty ? "unknown" : s
  }

  /// Truncates `text` to `<= maxBytes` UTF-8 bytes while preserving the **newest** (trailing)
  /// complete lines and prepending `# … truncated <N> earlier bytes …\n`.
  public static func truncateNewestPreserving(_ text: String, maxBytes: Int) -> String {
    guard maxBytes > 0 else { return "" }
    let totalBytes = text.utf8.count
    guard totalBytes > maxBytes else { return text }

    let maxMarkerBytes = 64
    if maxBytes <= maxMarkerBytes {
      return trailingUTF8SafeSlice(text, maxBytes: maxBytes)
    }

    let lines = splitLinesPreservingNewlines(text)
    var keptReversed: [String] = []
    var keptBytes = 0

    for line in lines.reversed() {
      let lineBytes = line.utf8.count
      let nextKept = keptBytes + lineBytes
      let nextDropped = totalBytes - nextKept
      let marker = "# … truncated \(nextDropped) earlier bytes …\n"
      if nextKept + marker.utf8.count <= maxBytes {
        keptReversed.append(line)
        keptBytes = nextKept
      } else {
        break
      }
    }

    if keptReversed.isEmpty {
      let newest = lines.last ?? text
      let tentativeDropped = max(1, totalBytes - max(0, maxBytes - maxMarkerBytes))
      let tentativeMarker = "# … truncated \(tentativeDropped) earlier bytes …\n"
      let tail = trailingUTF8SafeSlice(
        newest, maxBytes: max(0, maxBytes - tentativeMarker.utf8.count))
      let exactDropped = max(1, totalBytes - tail.utf8.count)
      let marker = "# … truncated \(exactDropped) earlier bytes …\n"
      if marker.utf8.count + tail.utf8.count <= maxBytes {
        return marker + tail
      }
      let adjustedTail = trailingUTF8SafeSlice(
        newest, maxBytes: max(0, maxBytes - marker.utf8.count))
      return marker + adjustedTail
    }

    let droppedBytes = totalBytes - keptBytes
    let marker = "# … truncated \(droppedBytes) earlier bytes …\n"
    var out = marker
    out.reserveCapacity(marker.count + keptBytes)
    for line in keptReversed.reversed() {
      out.append(line)
    }
    return out
  }

  /// Sanitizes a filename (strips directory components and unsafe characters while preserving
  /// extensions such as `.txt`, `.png`, `.jpg`).
  public static func sanitizeAttachmentFileName(_ raw: String?, fallback: String) -> String {
    let base =
      (raw ?? "")
      .split(whereSeparator: { $0 == "/" || $0 == "\\" })
      .last
      .map(String.init) ?? ""
    if base.isEmpty || base.allSatisfy({ $0 == "." }) {
      return fallback
    }
    let allowed = CharacterSet(
      charactersIn: "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789._-")
    let sanitized = String(
      base.unicodeScalars.map { allowed.contains($0) ? Character($0) : "_" }
    ).trimmingCharacters(in: CharacterSet(charactersIn: "._"))
    return sanitized.isEmpty ? fallback : String(sanitized.suffix(80))
  }

  // MARK: - Private Helpers

  private static func applyRedaction(
    _ text: String,
    extraRedactor: (@Sendable (String) -> String)?
  ) -> String {
    let base = VibeLogRedactor.redact(text)
    guard let extraRedactor else { return base }
    return extraRedactor(base)
  }

  private func resolvedRedactor(
    override extra: (@Sendable (String) -> String)?
  ) -> (@Sendable (String) -> String)? {
    let installed = extraRedactor
    switch (installed, extra) {
    case (nil, nil):
      return nil
    case (let hook?, nil), (nil, let hook?):
      return hook
    case (let first?, let second?):
      return { second(first($0)) }
    }
  }

  private func buildExportHeader(
    context: VibeDiagnosticExportContext,
    ringCount: Int,
    droppedCount: Int,
    windowSeconds: TimeInterval,
    now: Date,
    timeZone: TimeZone,
    extraRedactor: (@Sendable (String) -> String)?
  ) -> String {
    let cleanVersion = Self.normalizeVersion(context.appVersion)
    let cleanTitle = Self.singleLine(
      Self.applyRedaction(context.userTitle ?? "", extraRedactor: extraRedactor))
    let resolvedSubject: String
    if let rawSubj = context.subject?.trimmingCharacters(in: .whitespacesAndNewlines),
      !rawSubj.isEmpty
    {
      resolvedSubject = Self.singleLine(
        Self.applyRedaction(rawSubj, extraRedactor: extraRedactor))
    } else {
      let summary = cleanTitle.isEmpty ? "Diagnostic Report" : cleanTitle
      resolvedSubject = "\(context.projectAlias): [v\(cleanVersion)] \(summary)"
    }

    var lines: [String] = [
      "# \(context.appName) Diagnostic Log",
      "Subject: \(resolvedSubject)",
      "Project: \(context.projectAlias)",
    ]

    if !cleanTitle.isEmpty {
      lines.append("User Title: \(cleanTitle)")
    }
    if let rawDesc = context.userDescription?.trimmingCharacters(in: .whitespacesAndNewlines),
      !rawDesc.isEmpty
    {
      let normDesc =
        Self.applyRedaction(rawDesc, extraRedactor: extraRedactor)
        .replacingOccurrences(of: "\r\n", with: "\n")
        .replacingOccurrences(of: "\r", with: "\n")
      lines.append("User Description:")
      lines.append(normDesc)
    }

    let appVersionLine =
      context.appBuild.isEmpty
      ? "\(context.appName) \(cleanVersion)"
      : "\(context.appName) \(cleanVersion) (\(context.appBuild))"
    let windowMinutes = max(1, Int((windowSeconds / 60.0).rounded()))
    let uptimeSec = Int(max(0, ProcessInfo.processInfo.systemUptime))

    lines.append("# generated: \(Self.formatTimestamp(now, timeZone: timeZone))")
    lines.append("# app: \(appVersionLine)")
    lines.append("# os: \(ProcessInfo.processInfo.operatingSystemVersionString)")
    lines.append("# device: \(Self.hardwareModelIdentifier())")
    lines.append("# locale: \(Locale.current.identifier)")
    lines.append("# uptime: \(uptimeSec)s")
    lines.append("# window: \(windowMinutes)m")
    lines.append("# ring: entries=\(ringCount) dropped=\(droppedCount)")

    for rawState in context.stateLines {
      let clean = Self.singleLine(Self.applyRedaction(rawState, extraRedactor: extraRedactor))
      guard !clean.isEmpty else { continue }
      if clean.hasPrefix("#") {
        lines.append(clean)
      } else {
        lines.append("# \(clean)")
      }
    }

    return lines.joined(separator: "\n") + "\n"
  }

  private func loadRecentCrashText(at url: URL, now: Date) -> String? {
    let fm = FileManager.default
    guard fm.fileExists(atPath: url.path) else { return nil }
    guard
      let attrs = try? fm.attributesOfItem(atPath: url.path),
      let mtime = attrs[.modificationDate] as? Date
    else { return nil }

    let age = now.timeIntervalSince(mtime)
    if age > Self.tempFileRetentionSeconds {
      try? fm.removeItem(at: url)
      return nil
    }
    guard age <= Self.crashInclusionWindowSeconds else {
      return nil
    }
    guard let data = try? Data(contentsOf: url), !data.isEmpty else { return nil }
    return String(decoding: data, as: UTF8.self)
  }

  private static func sanitizeSlug(_ raw: String, fallback: String) -> String {
    let allowed = CharacterSet(
      charactersIn: "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-")
    let filtered = String(raw.unicodeScalars.filter { allowed.contains($0) })
    return filtered.isEmpty ? fallback : filtered
  }

  private static func normalizeVersion(_ raw: String) -> String {
    var clean = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    if clean.hasPrefix("v") || clean.hasPrefix("V") {
      clean.removeFirst()
    }
    clean = clean.trimmingCharacters(in: .whitespacesAndNewlines)
    return clean.isEmpty ? "0.0.0" : clean
  }

  private static func singleLine(_ raw: String) -> String {
    raw
      .replacingOccurrences(of: "\r\n", with: " ")
      .replacingOccurrences(of: "\r", with: " ")
      .replacingOccurrences(of: "\n", with: " ")
      .trimmingCharacters(in: .whitespacesAndNewlines)
  }

  private static func splitLinesPreservingNewlines(_ text: String) -> [String] {
    var result: [String] = []
    var start = text.startIndex
    var idx = start
    while idx < text.endIndex {
      if text[idx] == "\n" {
        let next = text.index(after: idx)
        result.append(String(text[start..<next]))
        start = next
        idx = next
      } else {
        idx = text.index(after: idx)
      }
    }
    if start < text.endIndex {
      result.append(String(text[start..<text.endIndex]))
    }
    return result
  }

  private static func trailingUTF8SafeSlice(_ text: String, maxBytes: Int) -> String {
    guard maxBytes > 0 else { return "" }
    let raw = Array(text.utf8)
    guard raw.count > maxBytes else { return text }
    var start = raw.count - maxBytes
    // Advance past any UTF-8 continuation bytes (10xxxxxx) to land on a valid scalar start.
    while start < raw.count && (raw[start] & 0xC0) == 0x80 {
      start += 1
    }
    return String(decoding: raw[start...], as: UTF8.self)
  }

  private static func truncateUTF8Prefix(
    _ text: String,
    maxBytes: Int,
    ensureTrailingNewline: Bool
  ) -> String {
    guard maxBytes > 0 else { return "" }
    let raw = Array(text.utf8)
    if raw.count <= maxBytes {
      if ensureTrailingNewline && !text.hasSuffix("\n") {
        if raw.count + 1 <= maxBytes {
          return text + "\n"
        }
      } else {
        return text
      }
    }

    let suffix = ensureTrailingNewline ? "\n# … truncated …\n" : "…"
    let suffixBytes = Array(suffix.utf8)
    guard maxBytes > suffixBytes.count else {
      let sliceEnd = leadingUTF8SafeEnd(raw, limit: maxBytes)
      return String(decoding: raw[..<sliceEnd], as: UTF8.self)
    }

    let bodyLimit = maxBytes - suffixBytes.count
    var cut = leadingUTF8SafeEnd(raw, limit: bodyLimit)
    // Prefer cutting on a newline boundary if one exists in the second half of the kept prefix.
    if let lastNL = raw[..<cut].lastIndex(of: UInt8(ascii: "\n")), lastNL > bodyLimit / 2 {
      cut = lastNL
    }
    return String(decoding: raw[..<cut], as: UTF8.self) + suffix
  }

  private static func leadingUTF8SafeEnd(_ bytes: [UInt8], limit: Int) -> Int {
    guard limit < bytes.count else { return bytes.count }
    var end = max(0, limit)
    // If bytes[end] is a continuation byte (10xxxxxx), back up to the leading byte.
    while end > 0 && (bytes[end] & 0xC0) == 0x80 {
      end -= 1
    }
    return end
  }
}
