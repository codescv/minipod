import Foundation
import WebKit
/// `capacitor://localhost` handler: bundled `www` assets, sandbox-confined local files with HTTP
/// Range support (`/_capacitor_file_…`), and the disk-cached `<ArtworkImage>` fallback
/// (`/api/image-proxy?url=…`, same as Android `MainActivity`). `/_capacitor_http_interceptor_` is
/// intentionally disabled (HTTP 403) because all app HTTP traffic routes through `MiniPod.http`.
@MainActor
public final class CapacitorSchemeHandler: NSObject, WKURLSchemeHandler {
  public var assets: CapacitorWebAssetResolver
  public let artworkCache: MiniPodArtworkCache
  public let dataRoot: URL?
  private var active: Set<ObjectIdentifier> = []
  private let ioQueue = DispatchQueue(
    label: "minipod.capacitor.scheme.io", qos: .userInitiated, attributes: .concurrent)
  /// Bytes per `didReceive` chunk when streaming local files.
  nonisolated static let chunkSize = 512 * 1024

  public init(
    assets: CapacitorWebAssetResolver,
    artworkCache: MiniPodArtworkCache = .shared,
    dataRoot: URL? = nil
  ) {
    self.assets = assets
    self.artworkCache = artworkCache
    self.dataRoot = dataRoot?.standardizedFileURL
    super.init()
  }

  public func webView(_ webView: WKWebView, start urlSchemeTask: any WKURLSchemeTask) {
    let id = ObjectIdentifier(urlSchemeTask)
    active.insert(id)
    guard let url = urlSchemeTask.request.url else {
      respondError(urlSchemeTask, status: 400, message: "Bad Request")
      return
    }
    switch CapacitorRoute.resolve(url) {
    case .asset(let path):
      serveAsset(urlSchemeTask, url: url, path: path)
    case .file(let path):
      serveFile(urlSchemeTask, url: url, path: path)
    case .disabledHttpProxy:
      respondError(
        urlSchemeTask, status: 403, message: "Forbidden: CapacitorHttp proxy is disabled")
    case .imageProxy(let target):
      serveArtwork(urlSchemeTask, url: url, target: target)
    case .invalid(let reason):
      respondError(urlSchemeTask, status: 400, message: reason)
    }
  }

  public func webView(_ webView: WKWebView, stop urlSchemeTask: any WKURLSchemeTask) {
    let id = ObjectIdentifier(urlSchemeTask)
    active.remove(id)
  }

  // MARK: - Common response helpers (main actor; no-ops once WebKit stopped the task)

  private func isActive(_ task: any WKURLSchemeTask) -> Bool {
    active.contains(ObjectIdentifier(task))
  }

  private func finish(_ task: any WKURLSchemeTask) {
    guard isActive(task) else { return }
    active.remove(ObjectIdentifier(task))
    task.didFinish()
  }

  private func send(
    _ task: any WKURLSchemeTask, url: URL, status: Int, headers: [String: String], body: Data?
  ) {
    guard isActive(task) else { return }
    var fields = headers
    fields["Access-Control-Allow-Origin"] = "*"
    if let body, fields["Content-Length"] == nil { fields["Content-Length"] = String(body.count) }
    let response = HTTPURLResponse(
      url: url, statusCode: status, httpVersion: "HTTP/1.1", headerFields: fields)!
    task.didReceive(response)
    if let body, !body.isEmpty { task.didReceive(body) }
    finish(task)
  }

  private func respondError(_ task: any WKURLSchemeTask, status: Int, message: String) {
    let url = task.request.url ?? URL(string: CapacitorServer.serverURL)!
    send(
      task, url: url, status: status, headers: ["Content-Type": "text/plain; charset=utf-8"],
      body: Data(message.utf8))
  }

  // MARK: - Bundled assets

  private func serveAsset(_ task: any WKURLSchemeTask, url: URL, path: String) {
    // `native-bridge.js` and sensitive app-bundle metadata (`*.plist`, `PkgInfo`, `_CodeSignature`,
    // `embedded.mobileprovision`) must never be served as web assets.
    if (path as NSString).lastPathComponent.lowercased() == "native-bridge.js"
      || CapacitorWebAssetResolver.isDeniedAssetPath(path)
    {
      respondError(task, status: 404, message: "Not Found: \(path)")
      return
    }
    guard let fileURL = assets.resolve(path),
      !CapacitorWebAssetResolver.isDeniedAssetPath(fileURL.lastPathComponent)
    else {
      respondError(task, status: 404, message: "Not Found: \(path)")
      return
    }
    let box = UncheckedBox(task)
    ioQueue.async { [weak self] in
      let data = try? Data(contentsOf: fileURL, options: .mappedIfSafe)
      DispatchQueue.main.async {
        guard let self else { return }
        guard let data else {
          self.respondError(box.value, status: 500, message: "Unreadable asset: \(path)")
          return
        }
        self.send(
          box.value, url: url, status: 200,
          headers: [
            "Content-Type": CapacitorMIME.type(forPath: fileURL.path),
            "Cache-Control": "no-cache",
          ], body: data)
      }
    }
  }

  // MARK: - Local files with Range support

  /// Validates and canonicalizes a `/_capacitor_file_` path against allowed roots (`dataRoot`,
  /// Caches, temporary directory), unconditionally rejecting traversal syntax and `VibeOTA`.
  public func resolveAllowedServedFilePath(_ path: String) -> String? {
    guard !path.isEmpty, path.hasPrefix("/"),
      !CapacitorFilesystem.hasUnsafePathSyntax(path)
    else {
      return nil
    }
    let rebased = CapacitorPath.resolveServedFilePath(path, dataRoot: dataRoot)
    guard !CapacitorFilesystem.hasUnsafePathSyntax(rebased) else {
      return nil
    }
    guard let canonicalTarget = CapacitorFilesystem.canonicalPath(of: URL(fileURLWithPath: rebased))
    else {
      return nil
    }
    if CapacitorFilesystem.isDeniedOtaPath(canonicalTarget, dataRoot: dataRoot) {
      return nil
    }
    let allowedRoots = CapacitorFilesystem.allowedSandboxRoots(dataRoot: dataRoot)
    let permitted = allowedRoots.contains { root in
      guard let canonicalRoot = CapacitorFilesystem.canonicalPath(of: root) else { return false }
      return CapacitorFilesystem.isEqualOrDescendant(
        canonicalTarget, of: canonicalRoot, caseInsensitive: false)
    }
    return permitted ? canonicalTarget : nil
  }

  private func serveFile(_ task: any WKURLSchemeTask, url: URL, path: String) {
    guard let canonicalPath = resolveAllowedServedFilePath(path) else {
      respondError(task, status: 403, message: "Forbidden")
      return
    }
    let fm = FileManager.default
    var isDir: ObjCBool = false
    guard fm.fileExists(atPath: canonicalPath, isDirectory: &isDir), !isDir.boolValue else {
      respondError(task, status: 404, message: "Not Found")
      return
    }
    streamFile(
      task, url: url, path: canonicalPath, mimeType: CapacitorMIME.type(forPath: canonicalPath))
  }

  /// Streams a local file with HTTP Range support.
  private func streamFile(_ task: any WKURLSchemeTask, url: URL, path: String, mimeType: String) {
    let fm = FileManager.default
    guard isActive(task) else { return }
    let size = ((try? fm.attributesOfItem(atPath: path))?[.size] as? NSNumber)?.int64Value ?? 0
    let method = (task.request.httpMethod ?? "GET").uppercased()
    let rangeHeader = task.request.value(forHTTPHeaderField: "Range")
    var headers: [String: String] = [
      "Content-Type": mimeType,
      "Accept-Ranges": "bytes",
      "Cache-Control": "no-cache",
    ]
    let start: Int64
    let length: Int64
    let status: Int
    switch CapacitorRangeRequest.parse(rangeHeader, fileSize: size) {
    case .full:
      start = 0
      length = size
      status = 200
    case .partial(let range):
      start = range.start
      length = range.length
      status = 206
      headers["Content-Range"] = "bytes \(range.start)-\(range.end)/\(size)"
    case .unsatisfiable:
      send(
        task, url: url, status: 416,
        headers: ["Content-Range": "bytes */\(size)", "Content-Length": "0"], body: nil)
      return
    }
    headers["Content-Length"] = String(length)
    guard let handle = FileHandle(forReadingAtPath: path) else {
      respondError(task, status: 403, message: "Forbidden")
      return
    }
    guard isActive(task) else {
      try? handle.close()
      return
    }
    headers["Access-Control-Allow-Origin"] = "*"
    task.didReceive(
      HTTPURLResponse(url: url, statusCode: status, httpVersion: "HTTP/1.1", headerFields: headers)!
    )
    if method == "HEAD" || length == 0 {
      try? handle.close()
      finish(task)
      return
    }
    let box = UncheckedBox(task)
    let handleBox = UncheckedBox(handle)
    ioQueue.async { [weak self] in
      let handle = handleBox.value
      defer { try? handle.close() }
      do {
        try handle.seek(toOffset: UInt64(start))
      } catch {
        DispatchQueue.main.async { self?.finish(box.value) }
        return
      }
      var remaining = length
      while remaining > 0 {
        let count = Int(min(Int64(CapacitorSchemeHandler.chunkSize), remaining))
        let chunk = (try? handle.read(upToCount: count)) ?? nil
        guard let chunk, !chunk.isEmpty else { break }
        remaining -= Int64(chunk.count)
        var keepGoing = true
        DispatchQueue.main.sync {
          MainActor.assumeIsolated {
            guard let self, self.isActive(box.value) else {
              keepGoing = false
              return
            }
            box.value.didReceive(chunk)
          }
        }
        if !keepGoing { return }
      }
      DispatchQueue.main.async { self?.finish(box.value) }
    }
  }

  // MARK: - Artwork image proxy

  private func serveArtwork(_ task: any WKURLSchemeTask, url: URL, target: URL) {
    let box = UncheckedBox(task)
    artworkCache.load(target) { result in
      let payload = UncheckedBox(result)
      DispatchQueue.main.async { [weak self] in
        guard let self else { return }
        switch payload.value {
        case .success(let (data, mime)):
          self.send(
            box.value, url: url, status: 200,
            headers: [
              "Content-Type": mime,
              "Cache-Control": "public, max-age=31536000, immutable",
              "ETag": "\"\(MiniPodArtworkCache.sha256Hex(target.absoluteString))\"",
            ], body: data)
        case .failure:
          self.send(
            box.value, url: url, status: 502,
            headers: ["Content-Type": "text/plain", "Cache-Control": "no-store"], body: Data())
        }
      }
    }
  }
}
