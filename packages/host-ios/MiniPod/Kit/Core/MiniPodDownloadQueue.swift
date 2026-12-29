import Foundation

/// Native process-wide 3-slot FIFO episode download queue: the iOS port of the Android host's
/// `EpisodeDownloadManager` + `DownloadQueue` + `DownloadTransfer` + `RetryingDownload` +
/// `DownloadRetryPolicy` + `DownloadResultStore` + `DownloadHttpOpener` + `DownloadCancelToken`,
/// so the shared `capacitor-host.ts` download code (`httpToFile`, `cancelDownload`,
/// `cancelAllDownloads`, `getDownloadSnapshot`, `ackDownloadResults`, `download-progress`,
/// `download-state`) behaves identically on both hosts.
///
/// - At most ``maxConcurrentDownloads`` jobs are `RUNNING`; the rest wait `QUEUED` in FIFO order.
/// - ``enqueue(_:completion:)`` is single-flight per `episodeKey`: a key already QUEUED / RUNNING
///   joins the existing job instead of restarting the transfer. ``attach(episodeKey:completion:)``
///   never starts a transfer (joins the live job, or settles from the journaled result).
/// - Bytes stream into `<destination>.part` (HTTP `Range` resume from its length; `206` appends,
///   `200` restarts, `416` deletes the `.part` and restarts) and are atomically renamed on success.
/// - Transient failures (network errors, premature EOF, HTTP 408/429/500/502/503/504) are retried
///   with Range resume after ~1.5 s / ~4 s / ~10 s (+-25 % jitter, `Retry-After` honored on
///   429/503, capped at 30 s). The episode stays `RUNNING` (`download-state` carries `attempt` /
///   `retryInMs`); only when the policy gives up does it become `FAILED` (`.part` kept).
/// - Terminal `DONE` / `FAILED` results are journaled as JSON at `resultStoreURL` until acked, so a
///   reloaded WebView can reconcile through ``snapshot()`` / ``ack(episodeKeys:)``.
/// - Cancelling (``cancel(episodeKey:)`` / ``cancelAll()``) rejects waiters with code `cancelled`,
///   deletes the `.part` (exactly like Android `EpisodeDownloadManager`), forgets any terminal
///   result and emits `download-state` `NONE`.
///
/// Thread-safe; completions and events are delivered on arbitrary (background) queues.
public final class MiniPodDownloadQueue: @unchecked Sendable {
  public static let maxConcurrentDownloads = 3
  /// Minimum interval between `download-progress` events of one transfer (Android parity).
  public static let progressThrottleMs: Int64 = 250
  /// Manual redirect hops per request (Android `DownloadHttpOpener.MAX_REDIRECTS`).
  public static let maxRedirects = 10

  public struct Spec: Sendable {
    public let episodeKey: String
    public let url: URL
    /// Final file; bytes stream into `<destination>.part` and are atomically renamed on success.
    public let destination: URL
    public let headers: [String: String]
    public let authUser: String?
    public let authPassword: String
    public let title: String?
    /// RSS `<enclosure length>` fallback when `Content-Length` is absent (`-1` = unknown).
    public let enclosureSize: Int64
    public let resumeFrom: Int64?

    public init(
      episodeKey: String, url: URL, destination: URL, headers: [String: String] = [:],
      authUser: String? = nil, authPassword: String = "", title: String? = nil,
      enclosureSize: Int64 = -1, resumeFrom: Int64? = nil
    ) {
      self.episodeKey = episodeKey
      self.url = url
      self.destination = destination
      self.headers = headers
      self.authUser = authUser
      self.authPassword = authPassword
      self.title = title
      self.enclosureSize = enclosureSize
      self.resumeFrom = resumeFrom
    }

    /// `<destination>.part`.
    public var partURL: URL { URL(fileURLWithPath: destination.path + ".part") }
  }

  /// `.success(["path": String, "size": Int64, "mime": String?])`, or `.failure` with code
  /// `cancelled` / `network` / `not-found`. Called on an arbitrary queue.
  public typealias Completion = @Sendable (Result<[String: Any], CapacitorPluginError>) -> Void
  /// `(eventName, payload)` for `download-progress` / `download-state`; called on any queue.
  public typealias Emitter = @Sendable (String, [String: Any]) -> Void

  /// Aggregated progress of the queue (Android `notificationCounts()`), e.g. for a background task
  /// / notification. `percent` is `-1` when no running job has a known (or RSS-declared) size.
  public struct ProgressSummary: Equatable, Sendable {
    public let running: Int
    public let queued: Int
    public let percent: Int
    public let firstRunningTitle: String?
  }

  // MARK: - State

  private let lock = NSLock()
  private var queued: [Job] = []
  /// Identity list (start order): a cancelled job may still be unwinding while its key was
  /// re-enqueued.
  private var running: [Job] = []
  private var byKey: [String: Job] = [:]
  private var countsObserver: (@Sendable (Int, Int) -> Void)?
  private var threadSeq = 0

  private let results: ResultStore
  private let emitter: Emitter
  private let policy: RetryPolicy
  private let session: URLSession
  private let sessionDelegate = SessionDelegate()

  public init(
    resultStoreURL: URL, sessionConfiguration: URLSessionConfiguration = .default,
    retryDelays: [TimeInterval] = [1.5, 4, 10], emit: @escaping Emitter
  ) {
    results = ResultStore(url: resultStoreURL)
    emitter = emit
    policy = RetryPolicy(delaysMs: retryDelays.map { Int64(($0 * 1000).rounded()) })
    let config = (sessionConfiguration.copy() as? URLSessionConfiguration) ?? .default
    config.urlCache = nil
    config.requestCachePolicy = .reloadIgnoringLocalCacheData
    // Basic Auth is applied manually (no-auth -> ISO-8859-1 -> UTF-8 on 401, like Android).
    config.urlCredentialStorage = nil
    let delegateQueue = OperationQueue()
    delegateQueue.name = "minipod-download-session"
    delegateQueue.maxConcurrentOperationCount = 1
    session = URLSession(
      configuration: config, delegate: sessionDelegate, delegateQueue: delegateQueue)
  }

  deinit {
    session.invalidateAndCancel()
  }

  // MARK: - Public API

  /// Enqueues (or joins) the download of `spec.episodeKey`.
  public func enqueue(_ spec: Spec, completion: @escaping Completion) {
    let job: Job
    var created = false
    var started: [Job] = []
    lock.lock()
    if let existing = byKey[spec.episodeKey], !existing.token.isCancelled {
      job = existing
    } else {
      job = Job(key: spec.episodeKey, spec: spec, enqueuedWallMs: Self.wallMs())
      byKey[spec.episodeKey] = job
      queued.append(job)
      created = true
    }
    job.waiters.append(completion)
    if created { started = pumpLocked() }
    let counts = (running.count, queued.count)
    lock.unlock()
    if created { onQueued(job) }
    dispatch(started)
    if created { notifyCounts(counts) }
  }

  /// Re-attach only (never starts a transfer): joins the live QUEUED / RUNNING job, or settles
  /// immediately from the journaled result (DONE resolves, FAILED rejects `network`), else
  /// rejects `not-found`.
  public func attach(episodeKey: String, completion: @escaping Completion) {
    lock.lock()
    if let job = byKey[episodeKey], !job.token.isCancelled {
      job.waiters.append(completion)
      lock.unlock()
      return
    }
    lock.unlock()
    for e in results.list() where e.episodeKey == episodeKey {
      if e.state == "DONE", let path = e.path, FileManager.default.fileExists(atPath: path) {
        var res: [String: Any] = ["path": path, "size": max(0, e.size)]
        if let mime = e.mime { res["mime"] = mime }
        completion(.success(res))
        return
      }
      if e.state == "FAILED" {
        completion(
          .failure(
            CapacitorPluginError(
              e.errorMessage ?? "Episode download failed", code: e.errorCode ?? "network")))
        return
      }
    }
    completion(
      .failure(
        CapacitorPluginError(
          "No native download task for \(episodeKey)", code: "not-found")))
  }

  /// Stops a queued / running download, deletes its `.part` and forgets any terminal result.
  public func cancel(episodeKey: String) {
    results.remove(episodeKey)
    var removedQueued: Job?
    var runningJob: Job?
    lock.lock()
    if let job = byKey[episodeKey] {
      if job.state == .queued {
        queued.removeAll { $0 === job }
        byKey[episodeKey] = nil
        removedQueued = job
      } else {
        runningJob = job
      }
    }
    let counts = (running.count, queued.count)
    lock.unlock()
    if let job = removedQueued {
      job.token.cancel()
      finishCancelledQueued(job)
      notifyCounts(counts)
    } else if let job = runningJob {
      // The runner observes the token (aborted request / woken backoff) and settles itself.
      job.token.cancel()
    }
  }

  /// Stops every RUNNING and QUEUED download (queued ones never start).
  public func cancelAll() {
    lock.lock()
    let drained = queued
    queued.removeAll()
    for j in drained where byKey[j.key] === j { byKey[j.key] = nil }
    let active = running
    let counts = (running.count, queued.count)
    lock.unlock()
    for j in active { j.token.cancel() }
    for j in drained {
      j.token.cancel()
      finishCancelledQueued(j)
    }
    for j in drained + active { results.remove(j.key) }
    if !drained.isEmpty { notifyCounts(counts) }
  }

  /// `{ entries: [...active RUNNING/QUEUED, ...unacked DONE/FAILED], maxConcurrent }`.
  public func snapshot() -> [String: Any] {
    var entries: [[String: Any]] = []
    var activeKeys = Set<String>()
    let now = Self.wallMs()
    lock.lock()
    let jobs = running + queued
    let progress = jobs.map { ($0.state, $0.bytesDownloaded, $0.totalBytes) }
    lock.unlock()
    for (job, (state, bytesDone, total)) in zip(jobs, progress) {
      if job.token.isCancelled { continue }
      activeKeys.insert(job.key)
      var bytes = bytesDone
      if bytes <= 0 { bytes = Self.fileSize(job.spec.partURL) }
      var o: [String: Any] = [
        "episodeKey": job.key,
        "state": state == .running ? "RUNNING" : "QUEUED",
        "bytesDownloaded": bytes,
        "updatedWallMs": now,
      ]
      if total > 0 { o["totalBytes"] = total }
      entries.append(o)
    }
    for e in results.list() {
      if activeKeys.contains(e.episodeKey) { continue }
      if e.state == "DONE" {
        // File vanished (user cleared storage): nothing to adopt.
        guard let path = e.path, FileManager.default.fileExists(atPath: path) else { continue }
      }
      entries.append(e.json())
    }
    return ["entries": entries, "maxConcurrent": Self.maxConcurrentDownloads]
  }

  /// Drops the journaled terminal results the WebView has applied.
  public func ack(episodeKeys: [String]) {
    results.ack(episodeKeys)
  }

  // MARK: - Additional public API (introspection for background tasks / notifications)

  public var runningCount: Int {
    lock.lock()
    defer { lock.unlock() }
    return running.count
  }

  public var queuedCount: Int {
    lock.lock()
    defer { lock.unlock() }
    return queued.count
  }

  public var isIdle: Bool {
    lock.lock()
    defer { lock.unlock() }
    return running.isEmpty && queued.isEmpty
  }

  /// Called with `(running, queued)` after every queue transition (e.g. to hold a
  /// `UIApplication` background task while downloads are active). Called on any queue.
  public func setCountsObserver(_ observer: (@Sendable (Int, Int) -> Void)?) {
    lock.lock()
    countsObserver = observer
    lock.unlock()
  }

  /// Running / queued counts and aggregate percent, using the RSS `enclosureSize` when the server
  /// sent no `Content-Length` (Android `notificationCounts()`).
  public func progressSummary() -> ProgressSummary {
    lock.lock()
    defer { lock.unlock() }
    var sumDone: Int64 = 0
    var sumTotal: Int64 = 0
    var title: String?
    for j in running {
      let total = j.totalBytes > 0 ? j.totalBytes : j.spec.enclosureSize
      if total > 0 {
        sumTotal += total
        sumDone += min(max(0, j.bytesDownloaded), total)
      }
      if title == nil, let t = j.spec.title, !t.trimmingCharacters(in: .whitespaces).isEmpty {
        title = t
      }
    }
    let percent = sumTotal > 0 ? Int(max(0, min(100, sumDone * 100 / sumTotal))) : -1
    return ProgressSummary(
      running: running.count, queued: queued.count, percent: percent, firstRunningTitle: title)
  }

  // MARK: - Scheduler internals (mirror `DownloadQueue.java`)

  private func pumpLocked() -> [Job] {
    var started: [Job] = []
    while running.count < Self.maxConcurrentDownloads {
      var nextIndex: Int?
      var i = 0
      while i < queued.count {
        let candidate = queued[i]
        if candidate.token.isCancelled {
          queued.remove(at: i)
          if byKey[candidate.key] === candidate { byKey[candidate.key] = nil }
          continue
        }
        if running.contains(where: { $0.key == candidate.key }) {
          // A cancelled transfer of the same episode is still unwinding: never run two transfers
          // on one `.part`. Promoted once it settles.
          i += 1
          continue
        }
        nextIndex = i
        break
      }
      guard let idx = nextIndex else { break }
      let next = queued.remove(at: idx)
      next.state = .running
      running.append(next)
      started.append(next)
    }
    return started
  }

  private func dispatch(_ started: [Job]) {
    for job in started {
      onStarted(job)
      lock.lock()
      threadSeq += 1
      let seq = threadSeq
      lock.unlock()
      let thread = Thread { [self] in self.runJobThread(job) }
      thread.name = "minipod-download-\(seq)"
      thread.qualityOfService = .utility
      thread.start()
    }
  }

  private func runJobThread(_ job: Job) {
    var result: TransferResult?
    var error: Error?
    do {
      if job.token.isCancelled { throw DownloadError.cancelled }
      result = try runJob(job)
    } catch let e {
      error = e
    }
    job.token.clearActiveAbort()
    onJobDone(job, result: result, error: error)
  }

  private func onJobDone(_ job: Job, result: TransferResult?, error: Error?) {
    let cancelled = job.token.isCancelled
    lock.lock()
    running.removeAll { $0 === job }
    if byKey[job.key] === job { byKey[job.key] = nil }
    let waiters = job.waiters
    job.waiters.removeAll()
    let started = pumpLocked()
    let counts = (running.count, queued.count)
    lock.unlock()
    if cancelled {
      onFinished(job, result: result, error: error, cancelled: true)
    } else {
      onFinished(job, result: error == nil ? result : nil, error: error, cancelled: false)
    }
    notifyWaiters(
      waiters, job: job, result: cancelled ? nil : result, error: error, cancelled: cancelled)
    dispatch(started)
    notifyCounts(counts)
  }

  private func finishCancelledQueued(_ job: Job) {
    lock.lock()
    let waiters = job.waiters
    job.waiters.removeAll()
    lock.unlock()
    onFinished(job, result: nil, error: nil, cancelled: true)
    notifyWaiters(waiters, job: job, result: nil, error: nil, cancelled: true)
  }

  private func notifyWaiters(
    _ waiters: [Completion], job: Job, result: TransferResult?, error: Error?, cancelled: Bool
  ) {
    let outcome: Result<[String: Any], CapacitorPluginError>
    if cancelled {
      outcome = .failure(CapacitorPluginError("Download cancelled", code: "cancelled"))
    } else if let error {
      outcome = .failure(CapacitorPluginError(Self.message(for: error), code: "network"))
    } else if let result {
      var res: [String: Any] = ["path": job.spec.destination.path, "size": result.size]
      if let mime = result.contentType { res["mime"] = mime }
      outcome = .success(res)
    } else {
      outcome = .failure(CapacitorPluginError("Episode download failed", code: "network"))
    }
    for w in waiters { w(outcome) }
  }

  private func notifyCounts(_ counts: (Int, Int)) {
    lock.lock()
    let observer = countsObserver
    lock.unlock()
    observer?(counts.0, counts.1)
  }

  // MARK: - Listener (mirror `EpisodeDownloadManager.QueueListener`)

  private func onQueued(_ job: Job) {
    results.remove(job.key)
    let partial = Self.fileSize(job.spec.partURL)
    lock.lock()
    job.bytesDownloaded = partial
    lock.unlock()
    emitState(job.key, "QUEUED", ["bytesDownloaded": partial])
  }

  private func onStarted(_ job: Job) {
    lock.lock()
    let bytes = job.bytesDownloaded
    lock.unlock()
    emitState(job.key, "RUNNING", ["attempt": 1, "bytesDownloaded": bytes])
  }

  private func onFinished(_ job: Job, result: TransferResult?, error: Error?, cancelled: Bool) {
    let spec = job.spec
    let now = Self.wallMs()
    if cancelled {
      Self.deleteQuietly(spec.partURL)
      if result != nil {
        // Stopped right as it finished: discard the fresh file too.
        Self.deleteQuietly(spec.destination)
      }
      results.remove(job.key)
      emitState(job.key, "NONE", [:])
      return
    }
    if error == nil, let result {
      results.put(
        ResultEntry(
          episodeKey: job.key, state: "DONE", path: spec.destination.path, size: result.size,
          mime: result.contentType, errorCode: nil, errorMessage: nil, updatedWallMs: now))
      var extra: [String: Any] = ["path": spec.destination.path, "size": result.size]
      if let mime = result.contentType { extra["mime"] = mime }
      emitState(job.key, "DONE", extra)
      return
    }
    let message = error.map(Self.message(for:)) ?? "Episode download failed"
    results.put(
      ResultEntry(
        episodeKey: job.key, state: "FAILED", path: nil, size: -1, mime: nil, errorCode: "network",
        errorMessage: message, updatedWallMs: now))
    emitState(job.key, "FAILED", ["error": ["code": "network", "message": message]])
  }

  private func emitState(_ episodeKey: String, _ state: String, _ extra: [String: Any]) {
    var o = extra
    o["episodeKey"] = episodeKey
    o["state"] = state
    emitter("download-state", o)
  }

  // MARK: - Retrying transfer (mirror `RetryingDownload.java`)

  private func runJob(_ job: Job) throws -> TransferResult {
    let spec = job.spec
    let parent = spec.destination.deletingLastPathComponent()
    do {
      try FileManager.default.createDirectory(at: parent, withIntermediateDirectories: true)
    } catch {
      throw DownloadError.file("Unable to create downloads directory")
    }
    let tracker = RetryTracker(policy: policy)
    var requestedResume = spec.resumeFrom
    while true {
      if job.token.isCancelled {
        Self.deleteQuietly(spec.partURL)
        throw DownloadError.cancelled
      }
      tracker.beginAttempt()
      let onDisk = Self.fileSize(spec.partURL)
      let startOffset = requestedResume ?? onDisk
      requestedResume = nil
      let attemptStart = AttemptStart()
      do {
        return try transfer(job: job, resumeFrom: startOffset) { [self] done, total, emit in
          if attemptStart.value < 0 { attemptStart.value = done }
          self.onProgress(job, done: done, total: total, emit: emit)
        }
      } catch let error {
        if job.token.isCancelled {
          Self.deleteQuietly(spec.partURL)
          throw DownloadError.cancelled
        }
        let nowOnDisk = Self.fileSize(spec.partURL)
        let base = attemptStart.value >= 0 ? attemptStart.value : min(startOffset, onDisk)
        let writtenThisAttempt = max(0, nowOnDisk - base)
        let decision = tracker.onFailure(
          error, bytesWrittenThisAttempt: writtenThisAttempt, random: Double.random(in: 0..<1),
          nowWallMs: Self.wallMs())
        guard decision.retry else { throw error }
        lock.lock()
        let bytes = job.bytesDownloaded
        let total = job.totalBytes
        lock.unlock()
        var extra: [String: Any] = [
          "attempt": decision.nextAttempt, "retryInMs": decision.delayMs, "bytesDownloaded": bytes,
        ]
        if total > 0 { extra["totalBytes"] = total }
        emitState(job.key, "RUNNING", extra)
        if job.token.awaitCancelled(ms: decision.delayMs) {
          Self.deleteQuietly(spec.partURL)
          throw DownloadError.cancelled
        }
      }
    }
  }

  /// Every chunk updates the job's counters (snapshot / retry events); `download-progress` is only
  /// emitted when `emit` (the immediate first snapshot, then throttled like Android).
  private func onProgress(_ job: Job, done: Int64, total: Int64, emit: Bool) {
    lock.lock()
    job.bytesDownloaded = done
    if total > 0 { job.totalBytes = total }
    lock.unlock()
    if !emit { return }
    var prog: [String: Any] = ["episodeKey": job.key, "bytesDownloaded": done]
    if total > 0 { prog["totalBytes"] = total }
    emitter("download-progress", prog)
  }

  // MARK: - One attempt (mirror `DownloadTransfer.java`)

  private func transfer(
    job: Job, resumeFrom requested: Int64,
    sink: @escaping (_ done: Int64, _ total: Int64, _ emit: Bool) -> Void
  ) throws -> TransferResult {
    let partURL = job.spec.partURL
    let finalURL = job.spec.destination
    let token = job.token
    var resumeFrom = requested
    var restarts = 0
    while true {
      // Never resume past what is actually on disk (would leave a hole of zero bytes).
      let onDisk = Self.fileSize(partURL)
      if resumeFrom < 0 || resumeFrom > onDisk { resumeFrom = onDisk }

      var conn = try open(job: job, resumeFrom: resumeFrom)
      if conn.status == 416 && resumeFrom > 0 {
        // Range not satisfiable: the `.part` is stale/oversized. Restart once from scratch.
        conn.cancel()
        Self.deleteQuietly(partURL)
        resumeFrom = 0
        conn = try open(job: job, resumeFrom: 0)
      }
      defer { conn.cancel() }
      let code = conn.status
      guard (200..<300).contains(code) else {
        throw DownloadError.http(code: code, retryAfter: conn.header("Retry-After"))
      }
      let appending = code == 206 && resumeFrom > 0
      let contentLen = conn.contentLength
      var totalBytes: Int64 = -1
      if appending {
        let range = Self.parseContentRange(conn.header("Content-Range"))
        if let range, range.start != resumeFrom, restarts < 1 {
          // Server returned a different window than requested; restart cleanly.
          conn.cancel()
          Self.deleteQuietly(partURL)
          resumeFrom = 0
          restarts += 1
          continue
        }
        if let range, range.total > 0 {
          totalBytes = range.total
        } else if contentLen > 0 {
          totalBytes = resumeFrom + contentLen
        }
      } else if code == 206 {
        if let range = Self.parseContentRange(conn.header("Content-Range")), range.total > 0 {
          totalBytes = range.total
        } else if contentLen > 0 {
          totalBytes = contentLen
        }
      } else if contentLen > 0 {
        totalBytes = contentLen
      }

      var written: Int64 = appending ? resumeFrom : 0
      let fm = FileManager.default
      if !fm.fileExists(atPath: partURL.path) && !fm.createFile(atPath: partURL.path, contents: nil)
      {
        throw DownloadError.file("Unable to open \(partURL.path)")
      }
      let handle: FileHandle
      do {
        handle = try FileHandle(forWritingTo: partURL)
      } catch {
        throw DownloadError.file("Unable to open \(partURL.path): \(error.localizedDescription)")
      }
      defer { try? handle.close() }
      do {
        try handle.truncate(atOffset: UInt64(written))
        try handle.seek(toOffset: UInt64(written))
      } catch {
        throw DownloadError.file("Unable to prepare \(partURL.path): \(error.localizedDescription)")
      }
      // Immediate snapshot so the UI shows % (incl. resumed offset) without waiting.
      sink(written, totalBytes, true)
      var lastEmitMs = Self.monotonicMs()
      var lastEmittedBytes = written
      var fileError: DownloadError?
      let streamError = conn.stream { data in
        if token.isCancelled { return false }
        do {
          try handle.write(contentsOf: data)
        } catch {
          fileError = .file("Unable to write \(partURL.path): \(error.localizedDescription)")
          return false
        }
        written += Int64(data.count)
        let now = Self.monotonicMs()
        let emit = now - lastEmitMs >= Self.progressThrottleMs
        if emit {
          lastEmitMs = now
          lastEmittedBytes = written
        }
        sink(written, totalBytes, emit)
        return true
      }
      // The last chunk(s) may have been throttled: always report the final byte count.
      if !token.isCancelled, written != lastEmittedBytes {
        sink(written, totalBytes, true)
      }
      if token.isCancelled { throw DownloadError.cancelled }
      if let fileError { throw fileError }
      if let streamError { throw Self.classify(streamError) }
      if totalBytes > 0 && written < totalBytes {
        // Server / proxy closed the connection early: keep `.part` and resume via Range.
        throw DownloadError.network("Premature end of stream (\(written) of \(totalBytes) bytes)")
      }
      do {
        try handle.synchronize()
      } catch {
        throw DownloadError.file("Unable to sync \(partURL.path): \(error.localizedDescription)")
      }
      try? handle.close()
      if token.isCancelled { throw DownloadError.cancelled }
      if fm.fileExists(atPath: finalURL.path) {
        do {
          try fm.removeItem(at: finalURL)
        } catch {
          throw DownloadError.file("Unable to replace existing file \(finalURL.path)")
        }
      }
      do {
        try fm.moveItem(at: partURL, to: finalURL)
      } catch {
        throw DownloadError.file("Unable to rename .part file to \(finalURL.path)")
      }
      return TransferResult(size: Self.fileSize(finalURL), contentType: conn.header("Content-Type"))
    }
  }

  // MARK: - HTTP opener (mirror `DownloadHttpOpener.java`)

  /// Opens the response (headers received, body not yet consumed): manual redirect loop, `Range:
  /// bytes=<resumeFrom>-`, Basic Auth retry on 401 (no auth -> ISO-8859-1 -> UTF-8), credentials
  /// stripped on cross-origin redirects. Every in-flight request is registered on the cancel token.
  private func open(job: Job, resumeFrom: Int64) throws -> StreamTask {
    let spec = job.spec
    guard let scheme = spec.url.scheme?.lowercased(), scheme == "http" || scheme == "https",
      spec.url.host != nil
    else {
      throw DownloadError.invalidURL("Invalid download URL: \(spec.url.absoluteString)")
    }
    let encodings: [String.Encoding?] =
      spec.authUser != nil ? [nil, .isoLatin1, .utf8] : [nil]
    var lastResp: StreamTask?
    var targetURL = spec.url
    for encoding in encodings {
      lastResp?.cancel()
      lastResp = nil
      var authHeader = encoding.map {
        Self.basicAuth(user: spec.authUser ?? "", password: spec.authPassword, encoding: $0)
      }
      var cur = targetURL
      var hop = 0
      while hop <= Self.maxRedirects {
        if job.token.isCancelled { throw DownloadError.cancelled }
        var req = URLRequest(url: cur)
        req.httpMethod = "GET"
        for (k, v) in spec.headers { req.setValue(v, forHTTPHeaderField: k) }
        if req.value(forHTTPHeaderField: "Accept-Encoding") == nil {
          // Byte offsets must refer to the stored representation (Range resume / Content-Length).
          req.setValue("identity", forHTTPHeaderField: "Accept-Encoding")
        }
        if resumeFrom > 0 { req.setValue("bytes=\(resumeFrom)-", forHTTPHeaderField: "Range") }
        if let authHeader { req.setValue(authHeader, forHTTPHeaderField: "Authorization") }
        let task = StreamTask(session: session, request: req, registry: sessionDelegate)
        job.token.setActiveAbort { task.cancel() }
        task.resume()
        do {
          try task.waitForResponse()
        } catch {
          if job.token.isCancelled { throw DownloadError.cancelled }
          throw Self.classify(error)
        }
        let code = task.status
        if [301, 302, 303, 307, 308].contains(code), let loc = task.header("Location"),
          hop < Self.maxRedirects
        {
          task.cancel()
          guard
            var next = URL(string: loc.trimmingCharacters(in: .whitespaces), relativeTo: cur)?
              .absoluteURL
          else {
            throw DownloadError.network("Invalid redirect Location: \(loc)")
          }
          if let user = next.user, !user.isEmpty {
            // Credentials embedded in the redirect target apply to that origin only.
            authHeader = Self.basicAuth(
              user: user.removingPercentEncoding ?? user,
              password: next.password.map { $0.removingPercentEncoding ?? $0 } ?? "",
              encoding: .utf8)
            if var comps = URLComponents(url: next, resolvingAgainstBaseURL: false) {
              comps.user = nil
              comps.password = nil
              next = comps.url ?? next
            }
          } else if !Self.sameOrigin(cur, next) {
            // Never leak Basic Auth to another origin (CDN / S3 / GCS pre-signed URLs).
            authHeader = nil
          }
          cur = next
          hop += 1
          continue
        }
        targetURL = cur
        lastResp = task
        break
      }
      if let r = lastResp, r.status != 401 { return r }
    }
    guard let r = lastResp else { throw DownloadError.network("Download failed with no response") }
    return r
  }

  // MARK: - Helpers

  public static func basicAuth(user: String, password: String, encoding: String.Encoding) -> String
  {
    let raw = "\(user):\(password)"
    let data = raw.data(using: encoding, allowLossyConversion: true) ?? Data(raw.utf8)
    return "Basic " + data.base64EncodedString()
  }

  /// Same host and port + scheme, also allowing the same-host `http:80` -> `https:443` upgrade.
  public static func sameOrigin(_ a: URL, _ b: URL) -> Bool {
    guard let ha = a.host?.lowercased(), let hb = b.host?.lowercased(), ha == hb else {
      return false
    }
    let sa = a.scheme?.lowercased() ?? ""
    let sb = b.scheme?.lowercased() ?? ""
    let pa = a.port ?? (sa == "https" ? 443 : 80)
    let pb = b.port ?? (sb == "https" ? 443 : 80)
    if pa != pb { return sa == "http" && pa == 80 && sb == "https" && pb == 443 }
    return sa == sb || (sa == "http" && sb == "https")
  }

  private static let contentRangeRegex = try? NSRegularExpression(
    pattern: #"^\s*bytes\s+(\d+)-(\d+)/(\d+|\*)\s*$"#, options: [.caseInsensitive])

  /// `(start, end, total (-1 if '*'))` or nil if absent / unparseable.
  public static func parseContentRange(_ header: String?) -> (
    start: Int64, end: Int64, total: Int64
  )? {
    guard let header, let regex = contentRangeRegex else { return nil }
    let ns = header as NSString
    guard let m = regex.firstMatch(in: header, range: NSRange(location: 0, length: ns.length)),
      let start = Int64(ns.substring(with: m.range(at: 1))),
      let end = Int64(ns.substring(with: m.range(at: 2)))
    else { return nil }
    let t = ns.substring(with: m.range(at: 3))
    if t == "*" { return (start, end, -1) }
    guard let total = Int64(t) else { return nil }
    return (start, end, total)
  }

  /// `Retry-After` (delta-seconds or HTTP-date) in ms, or -1 when absent / unparseable.
  public static func parseRetryAfterMs(_ header: String?, nowWallMs: Int64) -> Int64 {
    guard let v = header?.trimmingCharacters(in: .whitespaces), !v.isEmpty else { return -1 }
    if v.allSatisfy({ $0.isASCII && $0.isNumber }) {
      guard let secs = Int64(v) else { return -1 }
      return secs > Int64.max / 1000 ? Int64.max : secs * 1000
    }
    for pattern in [
      "EEE, dd MMM yyyy HH:mm:ss zzz", "EEEE, dd-MMM-yy HH:mm:ss zzz",
      "EEE MMM d HH:mm:ss yyyy",
    ] {
      let fmt = DateFormatter()
      fmt.locale = Locale(identifier: "en_US_POSIX")
      fmt.timeZone = TimeZone(identifier: "GMT")
      fmt.dateFormat = pattern
      if let d = fmt.date(from: v) {
        return max(0, Int64(d.timeIntervalSince1970 * 1000) - nowWallMs)
      }
    }
    return -1
  }

  private static func classify(_ error: Error) -> DownloadError {
    if let e = error as? DownloadError { return e }
    if let u = error as? URLError {
      switch u.code {
      case .badURL, .unsupportedURL, .appTransportSecurityRequiresSecureConnection:
        return .invalidURL(u.localizedDescription)
      default:
        return .network(u.localizedDescription)
      }
    }
    return .network(error.localizedDescription)
  }

  private static func message(for error: Error) -> String {
    if let e = error as? DownloadError { return e.message }
    return error.localizedDescription
  }

  static func fileSize(_ url: URL) -> Int64 {
    guard let attrs = try? FileManager.default.attributesOfItem(atPath: url.path),
      let n = attrs[.size] as? NSNumber
    else { return 0 }
    return n.int64Value
  }

  static func deleteQuietly(_ url: URL) {
    try? FileManager.default.removeItem(at: url)
  }

  static func wallMs() -> Int64 { Int64((Date().timeIntervalSince1970 * 1000).rounded()) }

  static func monotonicMs() -> Int64 { Int64(ProcessInfo.processInfo.systemUptime * 1000) }
}

// MARK: - Private types

private enum JobState { case queued, running }

private final class Job: @unchecked Sendable {
  let key: String
  let spec: MiniPodDownloadQueue.Spec
  let token = CancelToken()
  let enqueuedWallMs: Int64
  // Guarded by the queue lock.
  var state: JobState = .queued
  var waiters: [MiniPodDownloadQueue.Completion] = []
  var bytesDownloaded: Int64 = 0
  var totalBytes: Int64 = -1

  init(key: String, spec: MiniPodDownloadQueue.Spec, enqueuedWallMs: Int64) {
    self.key = key
    self.spec = spec
    self.enqueuedWallMs = enqueuedWallMs
  }
}

private final class AttemptStart: @unchecked Sendable {
  var value: Int64 = -1
}

private struct TransferResult {
  let size: Int64
  /// Raw `Content-Type` response header, or nil.
  let contentType: String?
}

/// Typed failures so the retry policy can tell transient from permanent errors.
private enum DownloadError: Error {
  /// Non-2xx HTTP status (after the 416 restart); carries `Retry-After` for 429 / 503.
  case http(code: Int, retryAfter: String?)
  /// Local file-system failure (disk full, unwritable path, rename failure): never retried.
  case file(String)
  /// The user stopped the download.
  case cancelled
  /// Invalid / unsupported URL: never retried.
  case invalidURL(String)
  /// Network-level failure (timeout, reset, premature EOF, DNS, TLS, ...): retried.
  case network(String)

  var message: String {
    switch self {
    case .http(let code, _): return "Download failed with HTTP \(code)"
    case .file(let m), .invalidURL(let m), .network(let m): return m
    case .cancelled: return "Canceled"
    }
  }

  var isTransient: Bool {
    switch self {
    case .http(let code, _): return [408, 429, 500, 502, 503, 504].contains(code)
    case .network: return true
    case .file, .cancelled, .invalidURL: return false
    }
  }
}

/// Mirror of `DownloadRetryPolicy.java`.
private struct RetryPolicy {
  let maxRetries = 3
  let maxTotalAttempts = 10
  let progressResetBytes: Int64 = 256 * 1024
  let retryAfterCapMs: Int64 = 30_000
  let jitterFraction = 0.25
  let delaysMs: [Int64]

  init(delaysMs: [Int64]) {
    self.delaysMs = delaysMs.isEmpty ? [1_500, 4_000, 10_000] : delaysMs.map { max(0, $0) }
  }

  func backoffMs(retryIndex: Int, random: Double) -> Int64 {
    let base = delaysMs[min(max(0, retryIndex), delaysMs.count - 1)]
    let r = random.isNaN ? 0.5 : min(1, max(0, random))
    let factor = 1 + jitterFraction * (2 * r - 1)
    return max(0, Int64((Double(base) * factor).rounded()))
  }
}

private final class RetryTracker {
  struct Decision {
    let retry: Bool
    let delayMs: Int64
    /// 1-based number of the next attempt when `retry`.
    let nextAttempt: Int
  }

  private let policy: RetryPolicy
  private var consecutiveFailures = 0
  private var totalAttempts = 0

  init(policy: RetryPolicy) { self.policy = policy }

  func beginAttempt() { totalAttempts += 1 }

  func onFailure(
    _ error: Error, bytesWrittenThisAttempt: Int64, random: Double, nowWallMs: Int64
  ) -> Decision {
    let e = error as? DownloadError ?? .network(error.localizedDescription)
    guard e.isTransient else {
      return Decision(retry: false, delayMs: 0, nextAttempt: totalAttempts)
    }
    if policy.progressResetBytes > 0 && bytesWrittenThisAttempt >= policy.progressResetBytes {
      // Substantial forward progress: this is a fresh stall point.
      consecutiveFailures = 0
    }
    consecutiveFailures += 1
    if consecutiveFailures > policy.maxRetries || totalAttempts >= policy.maxTotalAttempts {
      return Decision(retry: false, delayMs: 0, nextAttempt: totalAttempts)
    }
    var delay = policy.backoffMs(retryIndex: consecutiveFailures - 1, random: random)
    if case .http(let code, let retryAfter) = e, code == 429 || code == 503 {
      let ra = MiniPodDownloadQueue.parseRetryAfterMs(retryAfter, nowWallMs: nowWallMs)
      if ra >= 0 { delay = min(policy.retryAfterCapMs, max(delay, ra)) }
    }
    return Decision(retry: true, delayMs: delay, nextAttempt: totalAttempts + 1)
  }
}

/// Mirror of `DownloadCancelToken.java`: cancelling aborts the in-flight request and wakes the
/// retry backoff immediately.
private final class CancelToken: @unchecked Sendable {
  private let cond = NSCondition()
  private var cancelled = false
  private var activeAbort: (() -> Void)?

  var isCancelled: Bool {
    cond.lock()
    defer { cond.unlock() }
    return cancelled
  }

  @discardableResult
  func cancel() -> Bool {
    cond.lock()
    if cancelled {
      cond.unlock()
      return false
    }
    cancelled = true
    let abort = activeAbort
    activeAbort = nil
    cond.broadcast()
    cond.unlock()
    abort?()
    return true
  }

  func setActiveAbort(_ abort: @escaping () -> Void) {
    cond.lock()
    let runNow = cancelled
    activeAbort = runNow ? nil : abort
    cond.unlock()
    if runNow { abort() }
  }

  func clearActiveAbort() {
    cond.lock()
    activeAbort = nil
    cond.unlock()
  }

  /// Blocks up to `ms` or until cancelled; returns true when cancelled.
  func awaitCancelled(ms: Int64) -> Bool {
    let deadline = Date(timeIntervalSinceNow: Double(max(0, ms)) / 1000)
    cond.lock()
    defer { cond.unlock() }
    while !cancelled {
      if !cond.wait(until: deadline) { break }
    }
    return cancelled
  }
}

/// One HTTP request whose response headers can be inspected before deciding to consume the body
/// (streamed chunk by chunk to a sink) or cancel it. Blocking waits are used only on the
/// per-download worker thread; URLSession delegate callbacks never block.
private final class StreamTask: @unchecked Sendable {
  private let cond = NSCondition()
  private let task: URLSessionDataTask
  private weak var registry: SessionDelegate?
  private var response: HTTPURLResponse?
  private var responseHandler: (@Sendable (URLSession.ResponseDisposition) -> Void)?
  private var sink: ((Data) -> Bool)?
  private var finished = false
  private var error: Error?

  init(session: URLSession, request: URLRequest, registry: SessionDelegate) {
    task = session.dataTask(with: request)
    self.registry = registry
    registry.register(self, for: task)
  }

  func resume() { task.resume() }

  var status: Int {
    cond.lock()
    defer { cond.unlock() }
    return response?.statusCode ?? 0
  }

  func header(_ name: String) -> String? {
    cond.lock()
    defer { cond.unlock() }
    return response?.value(forHTTPHeaderField: name)
  }

  /// `Content-Length` (`-1` when unknown).
  var contentLength: Int64 {
    if let v = header("Content-Length"), let n = Int64(v.trimmingCharacters(in: .whitespaces)) {
      return n
    }
    cond.lock()
    defer { cond.unlock() }
    return response?.expectedContentLength ?? -1
  }

  func waitForResponse() throws {
    cond.lock()
    defer { cond.unlock() }
    while response == nil && !finished { cond.wait() }
    if response == nil {
      throw error ?? DownloadError.network("Download failed with no response")
    }
  }

  /// Streams the body into `sink` (return false to stop) and blocks until the request ends.
  /// Returns the transport error, if any.
  func stream(_ sink: @escaping (Data) -> Bool) -> Error? {
    cond.lock()
    self.sink = sink
    let handler = responseHandler
    responseHandler = nil
    cond.unlock()
    handler?(.allow)
    cond.lock()
    defer { cond.unlock() }
    while !finished { cond.wait() }
    self.sink = nil
    return error
  }

  func cancel() {
    cond.lock()
    let handler = responseHandler
    responseHandler = nil
    let done = finished
    cond.unlock()
    if let handler {
      handler(.cancel)
    }
    if !done { task.cancel() }
  }

  // Delegate side (serial delegate queue).

  func didReceive(
    response: URLResponse, handler: @escaping @Sendable (URLSession.ResponseDisposition) -> Void
  ) {
    cond.lock()
    if let http = response as? HTTPURLResponse {
      self.response = http
      responseHandler = handler
      cond.broadcast()
      cond.unlock()
    } else {
      error = DownloadError.network("Download response is not HTTP")
      cond.unlock()
      handler(.cancel)
    }
  }

  func didReceive(data: Data) {
    cond.lock()
    let s = sink
    cond.unlock()
    if let s, !s(data) { task.cancel() }
  }

  func didComplete(error: Error?) {
    cond.lock()
    if self.error == nil { self.error = error }
    finished = true
    cond.broadcast()
    cond.unlock()
    registry?.unregister(task)
  }
}

private final class SessionDelegate: NSObject, URLSessionDataDelegate, @unchecked Sendable {
  private let lock = NSLock()
  private var tasks: [Int: StreamTask] = [:]

  func register(_ stream: StreamTask, for task: URLSessionTask) {
    lock.lock()
    tasks[task.taskIdentifier] = stream
    lock.unlock()
  }

  func unregister(_ task: URLSessionTask) {
    lock.lock()
    tasks[task.taskIdentifier] = nil
    lock.unlock()
  }

  private func stream(for task: URLSessionTask) -> StreamTask? {
    lock.lock()
    defer { lock.unlock() }
    return tasks[task.taskIdentifier]
  }

  func urlSession(
    _ session: URLSession, dataTask: URLSessionDataTask, didReceive response: URLResponse,
    completionHandler: @escaping @Sendable (URLSession.ResponseDisposition) -> Void
  ) {
    guard let s = stream(for: dataTask) else {
      completionHandler(.cancel)
      return
    }
    s.didReceive(response: response, handler: completionHandler)
  }

  func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
    stream(for: dataTask)?.didReceive(data: data)
  }

  func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
    stream(for: task)?.didComplete(error: error)
  }

  /// Redirects are followed manually (Basic Auth is re-applied / stripped per hop).
  func urlSession(
    _ session: URLSession, task: URLSessionTask,
    willPerformHTTPRedirection response: HTTPURLResponse,
    newRequest request: URLRequest, completionHandler: @escaping @Sendable (URLRequest?) -> Void
  ) {
    completionHandler(nil)
  }
}

// MARK: - Result journal (mirror `DownloadResultStore.java`)

private struct ResultEntry {
  let episodeKey: String
  /// "DONE" or "FAILED".
  let state: String
  let path: String?
  let size: Int64
  let mime: String?
  let errorCode: String?
  let errorMessage: String?
  let updatedWallMs: Int64

  func json() -> [String: Any] {
    var o: [String: Any] = ["episodeKey": episodeKey, "state": state]
    if let path { o["path"] = path }
    if size >= 0 { o["size"] = size }
    if let mime { o["mime"] = mime }
    if errorCode != nil || errorMessage != nil {
      o["error"] = [
        "code": errorCode ?? "network", "message": errorMessage ?? "Episode download failed",
      ]
    }
    o["updatedWallMs"] = updatedWallMs
    return o
  }

  static func from(_ o: [String: Any]) -> ResultEntry? {
    guard let key = o["episodeKey"] as? String, !key.isEmpty,
      let state = o["state"] as? String, state == "DONE" || state == "FAILED"
    else { return nil }
    let err = o["error"] as? [String: Any]
    return ResultEntry(
      episodeKey: key, state: state, path: o["path"] as? String,
      size: (o["size"] as? NSNumber)?.int64Value ?? -1, mime: o["mime"] as? String,
      errorCode: err.map { $0["code"] as? String ?? "network" },
      errorMessage: err.map { $0["message"] as? String ?? "" },
      updatedWallMs: (o["updatedWallMs"] as? NSNumber)?.int64Value ?? 0)
  }
}

/// Persisted journal of terminal results the WebView has not acknowledged yet: a JSON object
/// keyed by `episodeKey`, bounded to ``maxEntries`` (oldest dropped).
private final class ResultStore: @unchecked Sendable {
  static let maxEntries = 200
  private let url: URL
  private let lock = NSLock()

  init(url: URL) { self.url = url }

  func put(_ entry: ResultEntry) {
    lock.lock()
    defer { lock.unlock() }
    var all = readLocked()
    all[entry.episodeKey] = entry.json()
    while all.count > Self.maxEntries {
      let oldest = all.min {
        (($0.value["updatedWallMs"] as? NSNumber)?.int64Value ?? 0)
          < (($1.value["updatedWallMs"] as? NSNumber)?.int64Value ?? 0)
      }
      guard let key = oldest?.key else { break }
      all[key] = nil
    }
    writeLocked(all)
  }

  func remove(_ key: String) {
    lock.lock()
    defer { lock.unlock() }
    var all = readLocked()
    if all.removeValue(forKey: key) != nil { writeLocked(all) }
  }

  func ack(_ keys: [String]) {
    if keys.isEmpty { return }
    lock.lock()
    defer { lock.unlock() }
    var all = readLocked()
    var changed = false
    for k in keys where all.removeValue(forKey: k) != nil { changed = true }
    if changed { writeLocked(all) }
  }

  func list() -> [ResultEntry] {
    lock.lock()
    defer { lock.unlock() }
    return readLocked().values.compactMap(ResultEntry.from).sorted {
      $0.updatedWallMs < $1.updatedWallMs
    }
  }

  private func readLocked() -> [String: [String: Any]] {
    guard let data = try? Data(contentsOf: url), !data.isEmpty,
      let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any]
    else { return [:] }
    var out: [String: [String: Any]] = [:]
    for (k, v) in obj {
      if let o = v as? [String: Any] { out[k] = o }
    }
    return out
  }

  private func writeLocked(_ all: [String: [String: Any]]) {
    guard let data = try? JSONSerialization.data(withJSONObject: all, options: [.sortedKeys])
    else { return }
    try? FileManager.default.createDirectory(
      at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
    try? data.write(to: url, options: .atomic)
  }
}
