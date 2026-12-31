import CryptoKit
import Foundation

/// Disk + in-memory (`NSCache`) cross-origin artwork cache for
/// `capacitor://localhost/api/image-proxy?url=…` (port of Android
/// `MainActivity.interceptArtworkRequest`): fetched without `Referer`/cookies under a
/// `Podcasts/<version>` user agent, sniffed for its real image MIME type, cached in bounded RAM
/// (`NSCache`) and stored as `<Caches>/artwork-cache/<sha256(url)>.bin` + `.mime`.
/// `load(_:completion:)` reads disk entries on `diskQueue` so `CapacitorSchemeHandler.serveArtwork`
/// never blocks `@MainActor` on `.bin`/`.mime` I/O during `WKWebView` scrolling.
public final class MiniPodArtworkCache: @unchecked Sendable {
  public static let shared = MiniPodArtworkCache()

  private final class CachedArtworkEntry: NSObject {
    let data: Data
    let mime: String

    init(data: Data, mime: String) {
      self.data = data
      self.mime = mime
    }
  }

  public let directory: URL
  public let userAgent: String
  private let session: URLSession
  private let memoryCache: NSCache<NSString, CachedArtworkEntry>
  private let diskQueue = DispatchQueue(
    label: "minipod.artwork.disk", qos: .userInitiated, attributes: .concurrent)
  private let lock = NSLock()
  private var inFlight: [String: [@Sendable (Result<(Data, String), Error>) -> Void]] = [:]

  public init(
    directory: URL? = nil,
    userAgent: String? = nil,
    session: URLSession? = nil,
    memoryCountLimit: Int = 160,
    memoryTotalCostLimit: Int = 32 * 1024 * 1024
  ) {
    let caches =
      (try? FileManager.default.url(
        for: .cachesDirectory, in: .userDomainMask, appropriateFor: nil, create: true))
      ?? FileManager.default.temporaryDirectory
    self.directory = directory ?? caches.appendingPathComponent("artwork-cache", isDirectory: true)
    let urlTypes = Bundle.main.infoDictionary?["CFBundleURLTypes"] as? [[String: Any]] ?? []
    let isApp = urlTypes.contains {
      ($0["CFBundleURLSchemes"] as? [String])?.contains("minipod") == true
    }
    let version =
      isApp
      ? ((Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String).flatMap {
        !$0.isEmpty && !$0.hasPrefix("$(") ? $0 : nil
      } ?? "0.1.68")
      : "0.1.68"
    self.userAgent = userAgent ?? "Podcasts/\(version)"
    let mem = NSCache<NSString, CachedArtworkEntry>()
    mem.countLimit = memoryCountLimit
    mem.totalCostLimit = memoryTotalCostLimit
    self.memoryCache = mem
    if let session {
      self.session = session
    } else {
      let config = URLSessionConfiguration.ephemeral
      config.httpCookieStorage = nil
      config.httpShouldSetCookies = false
      config.urlCache = nil
      config.timeoutIntervalForRequest = 20
      config.timeoutIntervalForResource = 60
      self.session = URLSession(configuration: config)
    }
  }

  public static func sha256Hex(_ s: String) -> String {
    SHA256.hash(data: Data(s.utf8)).map { String(format: "%02x", $0) }.joined()
  }

  /// Fast O(1) in-memory cache lookup (safe and lock-free on `@MainActor`).
  public func memoryCached(_ url: URL) -> (Data, String)? {
    guard let entry = memoryCache.object(forKey: url.absoluteString as NSString) else { return nil }
    return (entry.data, entry.mime)
  }

  /// Cached `(bytes, mime)` for `url` (checks in-memory `NSCache` first, then disk).
  public func cached(_ url: URL) -> (Data, String)? {
    let key = url.absoluteString
    if let entry = memoryCache.object(forKey: key as NSString) {
      return (entry.data, entry.mime)
    }
    return readFromDiskAndPopulateMemory(key: key)
  }

  private func readFromDiskAndPopulateMemory(key: String) -> (Data, String)? {
    let hash = MiniPodArtworkCache.sha256Hex(key)
    let bin = directory.appendingPathComponent(hash + ".bin")
    guard let data = try? Data(contentsOf: bin), !data.isEmpty else { return nil }
    var mime =
      (try? String(contentsOf: directory.appendingPathComponent(hash + ".mime"), encoding: .utf8))?
      .trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    if !mime.hasPrefix("image/") { mime = MiniPodArtworkCache.inferMime(key) }
    memoryCache.setObject(
      CachedArtworkEntry(data: data, mime: mime), forKey: key as NSString, cost: data.count)
    return (data, mime)
  }

  /// Returns cached artwork or fetches + caches it (concurrent requests for one URL coalesce).
  /// Memory hits resolve immediately; disk reads and network fetches run off `@MainActor`.
  public func load(
    _ url: URL, completion: @escaping @Sendable (Result<(Data, String), Error>) -> Void
  ) {
    let key = url.absoluteString
    if let entry = memoryCache.object(forKey: key as NSString) {
      completion(.success((entry.data, entry.mime)))
      return
    }
    lock.lock()
    if inFlight[key] != nil {
      inFlight[key]?.append(completion)
      lock.unlock()
      return
    }
    inFlight[key] = [completion]
    lock.unlock()

    diskQueue.async { [weak self] in
      guard let self else { return }
      if let hit = self.readFromDiskAndPopulateMemory(key: key) {
        self.finishInFlight(for: key, result: .success(hit))
        return
      }
      self.fetchRemote(url: url, key: key)
    }
  }

  private func finishInFlight(for key: String, result: Result<(Data, String), Error>) {
    lock.lock()
    let waiters = inFlight.removeValue(forKey: key) ?? []
    lock.unlock()
    for waiter in waiters { waiter(result) }
  }

  private func fetchRemote(url: URL, key: String) {
    var request = URLRequest(url: url)
    request.httpMethod = "GET"
    request.httpShouldHandleCookies = false
    request.setValue(userAgent, forHTTPHeaderField: "User-Agent")
    request.setValue(
      "image/avif,image/webp,image/apng,image/svg+xml,image/*,*/*;q=0.8",
      forHTTPHeaderField: "Accept")
    session.dataTask(with: request) { [weak self] data, response, error in
      guard let self else { return }
      let result: Result<(Data, String), Error>
      if let error {
        result = .failure(error)
      } else if let http = response as? HTTPURLResponse, (200..<300).contains(http.statusCode),
        let data, !data.isEmpty,
        let mime = MiniPodArtworkCache.resolveMime(
          declared: http.value(forHTTPHeaderField: "Content-Type"), url: key, bytes: data)
      {
        self.store(data, mime: mime, for: key)
        result = .success((data, mime))
      } else {
        result = .failure(CapacitorPluginError("Bad Gateway", code: "network"))
      }
      self.finishInFlight(for: key, result: result)
    }.resume()
  }

  private func store(_ data: Data, mime: String, for key: String) {
    memoryCache.setObject(
      CachedArtworkEntry(data: data, mime: mime), forKey: key as NSString, cost: data.count)
    let hash = MiniPodArtworkCache.sha256Hex(key)
    try? FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    try? data.write(to: directory.appendingPathComponent(hash + ".bin"), options: .atomic)
    try? Data(mime.utf8).write(
      to: directory.appendingPathComponent(hash + ".mime"), options: .atomic)
  }

  public static func inferMime(_ url: String) -> String {
    var lower = url.lowercased()
    if let q = lower.firstIndex(of: "?") { lower = String(lower[..<q]) }
    if lower.hasSuffix(".png") { return "image/png" }
    if lower.hasSuffix(".webp") { return "image/webp" }
    if lower.hasSuffix(".gif") { return "image/gif" }
    if lower.hasSuffix(".avif") { return "image/avif" }
    if lower.hasSuffix(".svg") { return "image/svg+xml" }
    return "image/jpeg"
  }

  /// Magic-byte sniffing first, then the declared `Content-Type`; `nil` for HTML error pages.
  public static func resolveMime(declared: String?, url: String, bytes: Data) -> String? {
    let b = [UInt8](bytes.prefix(12))
    if b.count >= 8, b[0] == 0x89, b[1] == 0x50, b[2] == 0x4E, b[3] == 0x47 { return "image/png" }
    if b.count >= 3, b[0] == 0xFF, b[1] == 0xD8, b[2] == 0xFF { return "image/jpeg" }
    if b.count >= 6, b[0] == 0x47, b[1] == 0x49, b[2] == 0x46 { return "image/gif" }
    if b.count >= 12, b[0] == 0x52, b[1] == 0x49, b[2] == 0x46, b[3] == 0x46, b[8] == 0x57,
      b[9] == 0x45, b[10] == 0x42, b[11] == 0x50
    {
      return "image/webp"
    }
    if let declared {
      let base =
        declared.split(separator: ";").first.map {
          $0.trimmingCharacters(in: .whitespaces).lowercased()
        } ?? ""
      if base == "image/jpg" { return "image/jpeg" }
      if base.hasPrefix("image/"), base != "image/*" { return base }
      if base == "text/html" || base == "application/xhtml+xml" { return nil }
    }
    return inferMime(url)
  }
}
