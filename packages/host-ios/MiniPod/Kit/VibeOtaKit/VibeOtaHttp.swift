import Foundation

/// Minimal HTTPS-first HTTP client protocol for OTA manifest & bundle downloads.
public protocol VibeOtaHttpClient: Sendable {
  func fetchData(url: URL, config: VibeOtaConfig, maxBytes: Int64) async throws -> Data
  func downloadFile(url: URL, to destination: URL, config: VibeOtaConfig, maxBytes: Int64)
    async throws -> Int64
  func downloadFile(
    url: URL,
    to destination: URL,
    config: VibeOtaConfig,
    maxBytes: Int64,
    onProgress: (@Sendable (Int64, Int64?) -> Void)?
  ) async throws -> Int64
}

extension VibeOtaHttpClient {
  public func downloadFile(
    url: URL,
    to destination: URL,
    config: VibeOtaConfig,
    maxBytes: Int64,
    onProgress: (@Sendable (Int64, Int64?) -> Void)?
  ) async throws -> Int64 {
    try await downloadFile(url: url, to: destination, config: config, maxBytes: maxBytes)
  }
}

/// Default `URLSession`-backed OTA HTTP client enforcing:
/// - Initial + per-redirect URL allowlist validation (`VibeOtaManifest.validateUrl`)
/// - Max 5 redirects, zero HTTPS -> HTTP downgrade, strict HTTP `200` status
/// - Cache bypass (`reloadIgnoringLocalCacheData` + `Cache-Control: no-cache`)
/// - Streaming `maxBytes` cap enforced incrementally before buffering oversized payloads
public final class URLSessionVibeOtaHttpClient: VibeOtaHttpClient, @unchecked Sendable {
  public static let maxManifestBytes: Int64 = 256 * 1024
  public static let maxRedirects = 5

  public init() {}

  public func fetchData(url: URL, config: VibeOtaConfig, maxBytes: Int64) async throws -> Data {
    try VibeOtaManifest.validateUrl(url.absoluteString, config: config)
    var req = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 30)
    req.setValue("VibeOTA/1.0", forHTTPHeaderField: "User-Agent")
    req.setValue("no-cache", forHTTPHeaderField: "Cache-Control")
    req.setValue("application/json, */*", forHTTPHeaderField: "Accept")
    req.setValue("identity", forHTTPHeaderField: "Accept-Encoding")
    return try await streamRequest(
      req, config: config, maxBytes: maxBytes, fileDestination: nil, onProgress: nil
    ).0
  }

  public func downloadFile(
    url: URL, to destination: URL, config: VibeOtaConfig, maxBytes: Int64
  ) async throws -> Int64 {
    try await downloadFile(
      url: url, to: destination, config: config, maxBytes: maxBytes, onProgress: nil)
  }

  public func downloadFile(
    url: URL,
    to destination: URL,
    config: VibeOtaConfig,
    maxBytes: Int64,
    onProgress: (@Sendable (Int64, Int64?) -> Void)?
  ) async throws -> Int64 {
    try VibeOtaManifest.validateUrl(url.absoluteString, config: config)
    var req = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 60)
    req.setValue("VibeOTA/1.0", forHTTPHeaderField: "User-Agent")
    req.setValue("no-cache", forHTTPHeaderField: "Cache-Control")
    req.setValue("application/zip, application/octet-stream, */*", forHTTPHeaderField: "Accept")
    req.setValue("identity", forHTTPHeaderField: "Accept-Encoding")
    return try await streamRequest(
      req, config: config, maxBytes: maxBytes, fileDestination: destination, onProgress: onProgress
    ).1
  }

  private func streamRequest(
    _ request: URLRequest,
    config: VibeOtaConfig,
    maxBytes: Int64,
    fileDestination: URL?,
    onProgress: (@Sendable (Int64, Int64?) -> Void)?
  ) async throws -> (Data, Int64) {
    try await withCheckedThrowingContinuation { continuation in
      let delegate = StreamingGuardDelegate(
        config: config,
        maxBytes: maxBytes,
        fileDestination: fileDestination,
        onProgress: onProgress,
        completion: { result in continuation.resume(with: result) }
      )
      let cfg = URLSessionConfiguration.ephemeral
      cfg.requestCachePolicy = .reloadIgnoringLocalCacheData
      cfg.urlCache = nil
      cfg.timeoutIntervalForRequest = 30
      cfg.timeoutIntervalForResource = 90
      let session = URLSession(configuration: cfg, delegate: delegate, delegateQueue: nil)
      delegate.session = session
      let task = session.dataTask(with: request)
      task.resume()
    }
  }

  private final class StreamingGuardDelegate: NSObject, URLSessionDataDelegate,
    @unchecked Sendable
  {
    private let config: VibeOtaConfig
    private let maxBytes: Int64
    private let fileDestination: URL?
    private let onProgress: (@Sendable (Int64, Int64?) -> Void)?
    private let lock = NSLock()
    private var completion: ((Result<(Data, Int64), Error>) -> Void)?
    private var redirectCount = 0
    private var receivedBytes: Int64 = 0
    private var expectedContentLength: Int64?
    private var buffer = Data()
    private var fileHandle: FileHandle?
    private var failureError: Error?
    weak var session: URLSession?

    init(
      config: VibeOtaConfig,
      maxBytes: Int64,
      fileDestination: URL?,
      onProgress: (@Sendable (Int64, Int64?) -> Void)?,
      completion: @escaping (Result<(Data, Int64), Error>) -> Void
    ) {
      self.config = config
      self.maxBytes = maxBytes
      self.fileDestination = fileDestination
      self.onProgress = onProgress
      self.completion = completion
    }

    func urlSession(
      _ session: URLSession,
      task: URLSessionTask,
      willPerformHTTPRedirection response: HTTPURLResponse,
      newRequest request: URLRequest,
      completionHandler: @escaping @Sendable (URLRequest?) -> Void
    ) {
      let count = lock.withLock { () -> Int in
        redirectCount += 1
        return redirectCount
      }
      if count > URLSessionVibeOtaHttpClient.maxRedirects {
        fail(VibeOtaError.networkError("Too many OTA redirects"), cancel: task)
        completionHandler(nil)
        return
      }
      guard let nextURL = request.url else {
        fail(VibeOtaError.disallowedUrl("missing redirect target"), cancel: task)
        completionHandler(nil)
        return
      }
      if response.url?.scheme?.lowercased() == "https" && nextURL.scheme?.lowercased() != "https" {
        fail(VibeOtaError.disallowedUrl("refusing HTTPS -> HTTP downgrade redirect"), cancel: task)
        completionHandler(nil)
        return
      }
      do {
        try VibeOtaManifest.validateUrl(nextURL.absoluteString, config: config)
        var nextReq = request
        nextReq.cachePolicy = .reloadIgnoringLocalCacheData
        nextReq.setValue("no-cache", forHTTPHeaderField: "Cache-Control")
        nextReq.setValue("identity", forHTTPHeaderField: "Accept-Encoding")
        completionHandler(nextReq)
      } catch {
        fail(error, cancel: task)
        completionHandler(nil)
      }
    }

    func urlSession(
      _ session: URLSession,
      dataTask: URLSessionDataTask,
      didReceive response: URLResponse,
      completionHandler: @escaping @Sendable (URLSession.ResponseDisposition) -> Void
    ) {
      guard let http = response as? HTTPURLResponse else {
        fail(VibeOtaError.networkError("Non-HTTP OTA response"), cancel: dataTask)
        completionHandler(.cancel)
        return
      }
      guard http.statusCode == 200 else {
        fail(
          VibeOtaError.networkError("HTTP \(http.statusCode) fetching OTA resource"),
          cancel: dataTask)
        completionHandler(.cancel)
        return
      }
      if http.expectedContentLength > maxBytes {
        fail(
          VibeOtaError.networkError(
            "OTA Content-Length \(http.expectedContentLength) exceeds \(maxBytes)"),
          cancel: dataTask)
        completionHandler(.cancel)
        return
      }
      if let dest = fileDestination {
        do {
          let fm = FileManager.default
          try fm.createDirectory(
            at: dest.deletingLastPathComponent(), withIntermediateDirectories: true)
          if fm.fileExists(atPath: dest.path) { try fm.removeItem(at: dest) }
          guard fm.createFile(atPath: dest.path, contents: nil) else {
            throw VibeOtaError.ioError("Failed to create OTA staging file")
          }
          let handle = try FileHandle(forWritingTo: dest)
          lock.withLock {
            fileHandle = handle
            expectedContentLength =
              http.expectedContentLength > 0 ? http.expectedContentLength : nil
          }
        } catch {
          fail(error, cancel: dataTask)
          completionHandler(.cancel)
          return
        }
      }
      completionHandler(.allow)
    }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
      let outcome: (Error?, (Int64, Int64?)?) = lock.withLock {
        if let existing = failureError { return (existing, nil) }
        let next = receivedBytes + Int64(data.count)
        if next > maxBytes {
          return (VibeOtaError.networkError("OTA response exceeded \(maxBytes) bytes"), nil)
        }
        receivedBytes = next
        if let handle = fileHandle {
          do {
            try handle.write(contentsOf: data)
            return (nil, (next, expectedContentLength))
          } catch {
            return (VibeOtaError.ioError("Failed writing OTA download chunk"), nil)
          }
        } else {
          buffer.append(data)
          return (nil, nil)
        }
      }
      if let err = outcome.0 {
        fail(err, cancel: dataTask)
      } else if let progress = outcome.1 {
        onProgress?(progress.0, progress.1)
      }
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?)
    {
      let outcome: (Result<(Data, Int64), Error>, ((Result<(Data, Int64), Error>) -> Void)?) =
        lock.withLock {
          if let handle = fileHandle {
            try? handle.synchronize()
            try? handle.close()
            fileHandle = nil
          }
          let cb = completion
          completion = nil
          if let recorded = failureError {
            cleanupFile()
            return (.failure(recorded), cb)
          }
          if let error {
            cleanupFile()
            return (.failure(VibeOtaError.networkError(error.localizedDescription)), cb)
          }
          if fileDestination != nil && receivedBytes <= 0 {
            cleanupFile()
            return (.failure(VibeOtaError.networkError("Empty OTA download")), cb)
          }
          return (.success((buffer, receivedBytes)), cb)
        }
      session.finishTasksAndInvalidate()
      outcome.1?(outcome.0)
    }

    private func fail(_ error: Error, cancel task: URLSessionTask) {
      lock.withLock {
        if failureError == nil { failureError = error }
      }
      task.cancel()
    }

    private func cleanupFile() {
      if let dest = fileDestination {
        try? FileManager.default.removeItem(at: dest)
      }
    }
  }
}
