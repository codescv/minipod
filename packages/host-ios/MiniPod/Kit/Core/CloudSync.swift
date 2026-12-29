import Foundation

/// Minimal HTTP transport abstraction (URLSession in production, mocks in tests).
public protocol HTTPTransport: Sendable {
  func send(_ request: URLRequest) async throws -> (Data, HTTPURLResponse)
}

public struct URLSessionTransport: HTTPTransport {
  public let session: URLSession

  public init(session: URLSession = .shared) {
    self.session = session
  }

  public func send(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
    let (data, response) = try await session.data(for: request)
    guard let http = response as? HTTPURLResponse else {
      throw MiniPodError(.network, "Non-HTTP response from \(request.url?.absoluteString ?? "?")")
    }
    return (data, http)
  }
}

public enum MiniPodHTTP {
  public static let userAgent = "MiniPod-iOS/1.0 (+https://github.com/codescv/minipod)"

  public static func request(_ url: URL, method: String = "GET", headers: [String: String] = [:])
    -> URLRequest
  {
    var r = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 30)
    r.httpMethod = method
    r.setValue(userAgent, forHTTPHeaderField: "User-Agent")
    for (k, v) in headers { r.setValue(v, forHTTPHeaderField: k) }
    return r
  }

  public static func basicAuth(user: String, password: String) -> String {
    "Basic " + Data("\(user):\(password)".utf8).base64EncodedString()
  }
}

// MARK: - Cloud file providers

public struct CloudFile: Sendable, Equatable {
  public var data: Data
  public var etag: String?

  public init(data: Data, etag: String?) {
    self.data = data
    self.etag = etag
  }
}

/// A single-file remote store for `minipod-sync-v1.json` (MiniPod `CloudFileProvider`, §8).
public protocol CloudFileProvider: Sendable {
  var displayName: String { get }
  /// Returns `nil` when the sync file does not exist yet.
  func download() async throws -> CloudFile?
  /// Writes the file. `ifMatch == nil` means "create only if absent". Throws
  /// `MiniPodError(.syncConflict)` when the remote changed since `ifMatch` was read.
  func upload(_ data: Data, ifMatch: String?) async throws -> String?
}

/// In-memory provider used by tests and by the demo / offline mode.
public actor InMemoryCloudProvider: CloudFileProvider {
  public nonisolated let displayName = "In-memory"
  private var file: CloudFile?
  private var counter = 0
  public private(set) var uploadCount = 0

  public init(initial: Data? = nil) {
    if let initial { file = CloudFile(data: initial, etag: "v0") }
  }

  public func download() async throws -> CloudFile? { file }

  public func upload(_ data: Data, ifMatch: String?) async throws -> String? {
    if file?.etag != ifMatch {
      throw MiniPodError(.syncConflict, "Remote sync file changed (etag mismatch)")
    }
    counter += 1
    uploadCount += 1
    let etag = "v\(counter)"
    file = CloudFile(data: data, etag: etag)
    return etag
  }

  /// Test hook: simulates another device writing concurrently.
  public func overwrite(_ data: Data) {
    counter += 1
    file = CloudFile(data: data, etag: "v\(counter)")
  }
}

/// iCloud Drive / Files-app folder (security-scoped bookmark) provider. Uses
/// `NSFileCoordinator` so iCloud Drive, Dropbox, Google Drive File Provider etc. sync the file.
public final class LocalFolderProvider: CloudFileProvider, @unchecked Sendable {
  public let folder: URL
  public let fileName: String
  public var displayName: String { "Folder: \(folder.lastPathComponent)" }

  public init(folder: URL, fileName: String = SyncSchema.fileName) {
    self.folder = folder
    self.fileName = fileName
  }

  /// Resolves a security-scoped bookmark created from a `fileImporter` folder pick.
  public static func resolve(bookmark: Data) throws -> URL {
    var stale = false
    #if os(macOS)
      let url = try URL(
        resolvingBookmarkData: bookmark, options: [.withSecurityScope], bookmarkDataIsStale: &stale)
    #else
      let url = try URL(resolvingBookmarkData: bookmark, options: [], bookmarkDataIsStale: &stale)
    #endif
    return url
  }

  private var fileURL: URL { folder.appendingPathComponent(fileName) }

  private func withAccess<T>(_ body: () throws -> T) rethrows -> T {
    let scoped = folder.startAccessingSecurityScopedResource()
    defer { if scoped { folder.stopAccessingSecurityScopedResource() } }
    return try body()
  }

  private func etag(of url: URL) -> String? {
    guard
      let values = try? url.resourceValues(forKeys: [.contentModificationDateKey, .fileSizeKey])
    else { return nil }
    let mod = values.contentModificationDate?.timeIntervalSince1970 ?? 0
    return "\(Int64(mod * 1000))-\(values.fileSize ?? 0)"
  }

  private func coordinatedRead() throws -> CloudFile? {
    try withAccess {
      let url = fileURL
      var coordError: NSError?
      var result: Result<CloudFile?, Error> = .success(nil)
      NSFileCoordinator().coordinate(readingItemAt: url, options: [], error: &coordError) {
        readURL in
        do {
          if !FileManager.default.fileExists(atPath: readURL.path) {
            result = .success(nil)
            return
          }
          let data = try Data(contentsOf: readURL)
          result = .success(CloudFile(data: data, etag: self.etag(of: readURL)))
        } catch {
          result = .failure(error)
        }
      }
      if let coordError { throw coordError }
      return try result.get()
    }
  }

  public func download() async throws -> CloudFile? {
    try coordinatedRead()
  }

  public func upload(_ data: Data, ifMatch: String?) async throws -> String? {
    let current = try coordinatedRead()
    if current?.etag != ifMatch {
      throw MiniPodError(.syncConflict, "Sync file in folder changed since last read")
    }
    return try withAccess {
      let url = fileURL
      var coordError: NSError?
      var writeError: Error?
      NSFileCoordinator().coordinate(writingItemAt: url, options: .forReplacing, error: &coordError)
      { writeURL in
        do {
          try data.write(to: writeURL, options: .atomic)
        } catch {
          writeError = error
        }
      }
      if let coordError { throw coordError }
      if let writeError { throw writeError }
      return etag(of: url)
    }
  }
}

/// WebDAV provider (Nextcloud / ownCloud / Synology / Jianguoyun / Koofr ...) with ETag
/// preconditions (`If-Match`, `If-None-Match: *`) and automatic `MKCOL` of the parent folder.
public struct WebDAVProvider: CloudFileProvider {
  public let folderURL: URL
  public let username: String
  public let password: String
  public let fileName: String
  public let transport: HTTPTransport
  public var displayName: String { "WebDAV: \(folderURL.host ?? folderURL.absoluteString)" }

  public init(
    folderURL: URL, username: String, password: String, fileName: String = SyncSchema.fileName,
    transport: HTTPTransport = URLSessionTransport()
  ) {
    self.folderURL = folderURL
    self.username = username
    self.password = password
    self.fileName = fileName
    self.transport = transport
  }

  public var fileURL: URL {
    var base = folderURL.absoluteString
    if !base.hasSuffix("/") { base += "/" }
    return URL(string: base + fileName) ?? folderURL.appendingPathComponent(fileName)
  }

  private func authed(_ url: URL, _ method: String, _ headers: [String: String] = [:]) -> URLRequest
  {
    var h = headers
    if !username.isEmpty || !password.isEmpty {
      h["Authorization"] = MiniPodHTTP.basicAuth(user: username, password: password)
    }
    return MiniPodHTTP.request(url, method: method, headers: h)
  }

  public func download() async throws -> CloudFile? {
    let (data, resp) = try await transport.send(authed(fileURL, "GET"))
    switch resp.statusCode {
    case 200..<300:
      return CloudFile(data: data, etag: resp.value(forHTTPHeaderField: "ETag"))
    case 404, 410: return nil
    case 401, 403:
      throw MiniPodError(.syncAuth, "WebDAV authentication failed (\(resp.statusCode))")
    default: throw MiniPodError(.network, "WebDAV GET failed with HTTP \(resp.statusCode)")
    }
  }

  public func upload(_ data: Data, ifMatch: String?) async throws -> String? {
    var headers = ["Content-Type": "application/json; charset=utf-8"]
    if let ifMatch { headers["If-Match"] = ifMatch } else { headers["If-None-Match"] = "*" }
    var req = authed(fileURL, "PUT", headers)
    req.httpBody = data
    var (_, resp) = try await transport.send(req)
    if resp.statusCode == 409 || resp.statusCode == 404 {
      // Parent collection missing: create it, then retry once.
      _ = try await transport.send(authed(folderURL, "MKCOL"))
      (_, resp) = try await transport.send(req)
    }
    switch resp.statusCode {
    case 200..<300:
      if let etag = resp.value(forHTTPHeaderField: "ETag") { return etag }
      // Some servers omit ETag on PUT; re-read it.
      return try await download()?.etag
    case 412: throw MiniPodError(.syncConflict, "WebDAV precondition failed (remote changed)")
    case 401, 403:
      throw MiniPodError(.syncAuth, "WebDAV authentication failed (\(resp.statusCode))")
    default: throw MiniPodError(.network, "WebDAV PUT failed with HTTP \(resp.statusCode)")
    }
  }
}

/// Google Drive REST v3 provider using the hidden `appDataFolder` (`drive.appdata` scope),
/// with `md5Checksum` as the content ETag (MiniPod `GoogleDriveProvider` parity).
public struct GoogleDriveProvider: CloudFileProvider {
  public let accessToken: @Sendable () async throws -> String
  public let fileName: String
  public let transport: HTTPTransport
  public let apiBase: String
  public let uploadBase: String
  public var displayName: String { "Google Drive (app data)" }

  public init(
    fileName: String = SyncSchema.fileName, transport: HTTPTransport = URLSessionTransport(),
    apiBase: String = "https://www.googleapis.com/drive/v3",
    uploadBase: String = "https://www.googleapis.com/upload/drive/v3",
    accessToken: @escaping @Sendable () async throws -> String
  ) {
    self.fileName = fileName
    self.transport = transport
    self.apiBase = apiBase
    self.uploadBase = uploadBase
    self.accessToken = accessToken
  }

  struct FileMeta: Equatable {
    var id: String
    var md5: String?
  }

  private func send(_ url: URL, _ method: String, body: Data? = nil, contentType: String? = nil)
    async throws -> (Data, HTTPURLResponse)
  {
    let token = try await accessToken()
    var headers = ["Authorization": "Bearer \(token)"]
    if let contentType { headers["Content-Type"] = contentType }
    var req = MiniPodHTTP.request(url, method: method, headers: headers)
    req.httpBody = body
    let (data, resp) = try await transport.send(req)
    if resp.statusCode == 401 || resp.statusCode == 403 {
      throw MiniPodError(.syncAuth, "Google Drive rejected the access token (\(resp.statusCode))")
    }
    return (data, resp)
  }

  func findFile() async throws -> FileMeta? {
    let q = "name = '\(fileName)' and 'appDataFolder' in parents and trashed = false"
    let listURL = try SafeURL.make(
      "\(apiBase)/files",
      query: [
        ("spaces", "appDataFolder"), ("q", q),
        ("fields", "files(id,name,md5Checksum,modifiedTime)"), ("orderBy", "modifiedTime desc"),
      ])
    let (data, resp) = try await send(listURL, "GET")
    guard (200..<300).contains(resp.statusCode) else {
      throw MiniPodError(.network, "Drive list failed with HTTP \(resp.statusCode)")
    }
    let root = try JSONSerialization.jsonObject(with: data) as? [String: Any]
    let files = root?["files"] as? [[String: Any]] ?? []
    guard let first = files.first, let id = first["id"] as? String else { return nil }
    return FileMeta(id: id, md5: first["md5Checksum"] as? String)
  }

  public func download() async throws -> CloudFile? {
    guard let meta = try await findFile() else { return nil }
    let (data, resp) = try await send(
      SafeURL.make("\(apiBase)/files/\(SafeURL.segment(meta.id))", query: [("alt", "media")]), "GET"
    )
    if resp.statusCode == 404 { return nil }
    guard (200..<300).contains(resp.statusCode) else {
      throw MiniPodError(.network, "Drive download failed with HTTP \(resp.statusCode)")
    }
    return CloudFile(data: data, etag: meta.md5)
  }

  public func upload(_ data: Data, ifMatch: String?) async throws -> String? {
    let existing = try await findFile()
    if existing?.md5 != ifMatch {
      throw MiniPodError(.syncConflict, "Drive sync file changed since last read")
    }
    let resp: HTTPURLResponse
    let body: Data
    if let existing {
      (body, resp) = try await send(
        SafeURL.make(
          "\(uploadBase)/files/\(SafeURL.segment(existing.id))",
          query: [("uploadType", "media"), ("fields", "id,md5Checksum")]),
        "PATCH", body: data, contentType: "application/json")
    } else {
      let boundary = "minipod-\(UUID().uuidString)"
      let meta =
        "{\"name\":\"\(fileName)\",\"parents\":[\"appDataFolder\"],\"mimeType\":\"application/json\"}"
      var multipart = Data()
      multipart.append(
        Data(
          "--\(boundary)\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n\(meta)\r\n--\(boundary)\r\nContent-Type: application/json\r\n\r\n"
            .utf8))
      multipart.append(data)
      multipart.append(Data("\r\n--\(boundary)--\r\n".utf8))
      (body, resp) = try await send(
        SafeURL.make(
          "\(uploadBase)/files", query: [("uploadType", "multipart"), ("fields", "id,md5Checksum")]),
        "POST",
        body: multipart, contentType: "multipart/related; boundary=\(boundary)")
    }
    guard (200..<300).contains(resp.statusCode) else {
      throw MiniPodError(.network, "Drive upload failed with HTTP \(resp.statusCode)")
    }
    let root = try? JSONSerialization.jsonObject(with: body) as? [String: Any]
    return root?["md5Checksum"] as? String
  }
}

// MARK: - Sync engine

public struct SyncOutcome: Sendable, Equatable {
  public var merged: SyncDocument
  public var uploaded: Bool
  public var remoteExisted: Bool
  public var attempts: Int
}

/// Pull -> merge -> GC -> conditional push with optimistic-concurrency retries (§9).
public enum SyncEngine {
  public static func synchronize(
    local: SyncDocument, provider: CloudFileProvider, deviceId: DeviceId, deviceName: String,
    clock: HybridLogicalClock, nowMs: @Sendable () -> EpochMs = HybridLogicalClock.systemWallClock,
    maxAttempts: Int = 4
  ) async throws -> SyncOutcome {
    var attempt = 0
    var lastError: Error?
    while attempt < maxAttempts {
      attempt += 1
      let remoteFile = try await provider.download()
      var remote: SyncDocument?
      // A 0-byte / whitespace-only placeholder (pre-created by Files, SAF or the user) counts as
      // "not initialised yet"; its etag is still used for the conditional first upload.
      if let remoteFile, !SyncCodec.isBlank(remoteFile.data) {
        let decoded = try SyncCodec.decode(remoteFile.data)
        clock.observe(decoded.hlcMax)
        remote = decoded
      }
      var merged = remote.map { SyncMerge.merge(local, $0) } ?? local
      let now = nowMs()
      merged = SyncGC.collect(merged, options: SyncGC.Options(nowMs: now, writerDeviceId: deviceId))
      let needsUpload =
        remote == nil || !merged.entityMapsEqual(remote!)
        || remote!.devices[deviceId] == nil
      guard needsUpload else {
        return SyncOutcome(merged: merged, uploaded: false, remoteExisted: true, attempts: attempt)
      }
      var toWrite = merged
      toWrite.rev = (remote?.rev ?? 0) + 1
      toWrite.writtenAt = now
      toWrite.writtenBy = deviceId
      toWrite.devices[deviceId] = SyncDevice(name: deviceName, app: "minipod-ios", lastSeenAt: now)
      toWrite.hlcMax = max(toWrite.hlcMax, toWrite.entityHlcMax, clock.current)
      do {
        _ = try await provider.upload(SyncCodec.encode(toWrite), ifMatch: remoteFile?.etag)
        return SyncOutcome(
          merged: toWrite, uploaded: true, remoteExisted: remote != nil, attempts: attempt)
      } catch let e as MiniPodError where e.code == .syncConflict {
        lastError = e
        continue
      }
    }
    throw lastError ?? MiniPodError(.syncConflict, "Sync did not converge")
  }
}
