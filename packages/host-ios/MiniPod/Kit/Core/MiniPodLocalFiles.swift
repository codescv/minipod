import Foundation

/// `minipod-saf://<rootId>/<percent-encoded relative path>`: the iOS stand-in for Android SAF
/// `content://` document / tree URIs. `rootId` names a persisted (security-scoped) bookmark of a
/// file or folder the user picked in the Files app (`UIDocumentPickerViewController`).
public enum MiniPodDocumentURI {
  public static let scheme = "minipod-saf"
  public static let prefix = "minipod-saf://"

  public static func isDocumentURI(_ uri: String) -> Bool {
    uri.lowercased().hasPrefix(prefix)
  }

  public static func make(rootId: String, relativePath: String = "") -> String {
    let parts = relativePath.split(separator: "/").filter { !$0.isEmpty && $0 != "." }
    let encoded = parts.map {
      String($0).addingPercentEncoding(withAllowedCharacters: segmentAllowed) ?? String($0)
    }
    return prefix + rootId + (encoded.isEmpty ? "" : "/" + encoded.joined(separator: "/"))
  }

  /// `(rootId, relativePath)`; `nil` for non-document URIs or traversal / unsafe syntax.
  public static func parse(_ uri: String) -> (rootId: String, relativePath: String)? {
    guard isDocumentURI(uri) else { return nil }
    guard !uri.contains("\0"), !uri.contains("\\") else { return nil }
    var rest = String(uri.dropFirst(prefix.count))
    if let q = rest.firstIndex(where: { $0 == "?" || $0 == "#" }) { rest = String(rest[..<q]) }
    let parts = rest.split(separator: "/", omittingEmptySubsequences: true).map(String.init)
    guard let root = parts.first, !root.isEmpty, root != ".", root != ".." else { return nil }
    let decodedRoot = CapacitorPath.lenientPercentDecode(root)
    guard decodedRoot == root, !root.contains("\\"), !root.contains("\0") else { return nil }
    let segments = parts.dropFirst().map { CapacitorPath.lenientPercentDecode($0) }
    if segments.contains(where: {
      $0 == ".." || $0.contains("/") || $0.contains("\\") || $0.contains("\0")
    }) {
      return nil
    }
    return (root, segments.joined(separator: "/"))
  }

  static let segmentAllowed: CharacterSet = {
    var set = CharacterSet.urlPathAllowed
    set.remove(charactersIn: "/?#%")
    return set
  }()
}

/// Persisted security-scoped bookmarks for user-picked Files-app documents and folders.
public final class MiniPodDocumentStore: @unchecked Sendable {
  public static let shared = MiniPodDocumentStore()

  private let defaults: UserDefaults
  private let key: String
  private let lock = NSLock()
  /// rootId → resolved URL whose security scope is held for the process lifetime.
  private var resolved: [String: URL] = [:]

  public init(defaults: UserDefaults = .standard, key: String = "MiniPod.documentBookmarks") {
    self.defaults = defaults
    self.key = key
  }

  private var entries: [String: [String: Any]] {
    get { (defaults.dictionary(forKey: key) as? [String: [String: Any]]) ?? [:] }
    set { defaults.set(newValue, forKey: key) }
  }

  /// Persists a bookmark for a freshly picked `url` (its security scope must still be held) and
  /// returns the root document URI. Re-picking the same item reuses its id.
  public func register(_ url: URL, isDirectory: Bool) -> String {
    let standardized = url.standardizedFileURL
    let started = standardized.startAccessingSecurityScopedResource()
    let bookmark = try? standardized.bookmarkData(
      options: .minimalBookmark, includingResourceValuesForKeys: nil, relativeTo: nil)
    lock.lock()
    defer { lock.unlock() }
    var all = entries
    let existing = all.first { ($0.value["path"] as? String) == standardized.path }?.key
    let id = existing ?? MiniPodDocumentStore.newId()
    var entry: [String: Any] = [
      "path": standardized.path,
      "dir": isDirectory,
      "name": standardized.lastPathComponent,
    ]
    if let bookmark { entry["bookmark"] = bookmark }
    all[id] = entry
    entries = all
    if started || resolved[id] == nil { resolved[id] = standardized }
    return MiniPodDocumentURI.make(rootId: id)
  }

  /// Display name recorded when the root was picked.
  public func displayName(rootId: String) -> String? {
    lock.lock()
    defer { lock.unlock() }
    return entries[rootId]?["name"] as? String
  }

  public func isDirectoryRoot(_ rootId: String) -> Bool {
    lock.lock()
    defer { lock.unlock() }
    return (entries[rootId]?["dir"] as? Bool) ?? false
  }

  /// Local URL for a `minipod-saf://` URI (security scope started once per root per process).
  /// Rejects traversal / `\` / NUL syntax, canonicalizes via `realpath` to enforce containment
  /// inside the bookmarked root, and explicitly blocks `VibeOTA`.
  public func resolve(
    _ uri: String,
    deniedOtaRoots: [URL] = CapacitorFilesystem.deniedOtaRoots(dataRoot: nil)
  ) throws -> URL {
    guard !CapacitorFilesystem.hasUnsafePathSyntax(uri),
      let (rootId, relative) = MiniPodDocumentURI.parse(uri)
    else {
      throw CapacitorPluginError("Invalid document URI: \(uri)", code: "invalid-argument")
    }
    let root = try resolveRoot(rootId).standardizedFileURL
    let candidate = (relative.isEmpty ? root : root.appendingPathComponent(relative))
      .standardizedFileURL
    guard let canonicalRoot = CapacitorFilesystem.canonicalPath(of: root),
      let canonicalTarget = CapacitorFilesystem.canonicalPath(of: candidate),
      CapacitorFilesystem.isEqualOrDescendant(
        canonicalTarget, of: canonicalRoot, caseInsensitive: false)
    else {
      throw CapacitorPluginError(
        "Document path escapes bookmarked root: \(uri)", code: "invalid-argument")
    }
    if CapacitorFilesystem.isDeniedOtaPath(canonicalTarget, deniedRoots: deniedOtaRoots) {
      throw CapacitorPluginError(
        "Access to protected directory is not allowed: \(uri)", code: "invalid-argument")
    }
    return candidate
  }

  /// Child document URI for `name` inside a document folder URI.
  public func childURI(of uri: String, name: String) -> String {
    guard let (rootId, relative) = MiniPodDocumentURI.parse(uri) else { return uri }
    return MiniPodDocumentURI.make(
      rootId: rootId, relativePath: relative.isEmpty ? name : relative + "/" + name)
  }

  private func resolveRoot(_ rootId: String) throws -> URL {
    lock.lock()
    if let url = resolved[rootId] {
      lock.unlock()
      return url
    }
    let entry = entries[rootId]
    lock.unlock()
    guard let entry else {
      throw CapacitorPluginError(
        "SecurityException: no persisted permission for \(rootId)", code: "sync-auth")
    }
    var url: URL?
    if let bookmark = entry["bookmark"] as? Data {
      var stale = false
      if let u = try? URL(
        resolvingBookmarkData: bookmark, options: [], relativeTo: nil, bookmarkDataIsStale: &stale)
      {
        url = u
        _ = u.startAccessingSecurityScopedResource()
        if stale,
          let fresh = try? u.bookmarkData(
            options: .minimalBookmark, includingResourceValuesForKeys: nil, relativeTo: nil)
        {
          lock.lock()
          var all = entries
          all[rootId]?["bookmark"] = fresh
          all[rootId]?["path"] = u.path
          entries = all
          lock.unlock()
        }
      }
    }
    if url == nil, let path = entry["path"] as? String {
      // App-sandbox items (or bookmark-less fallbacks) survive container moves via rebasing.
      url = URL(fileURLWithPath: CapacitorPath.rebaseSandboxPath(path))
    }
    guard let url else {
      throw CapacitorPluginError(
        "SecurityException: permission for \(rootId) was revoked", code: "sync-auth")
    }
    lock.lock()
    resolved[rootId] = url
    lock.unlock()
    return url
  }

  static func newId() -> String {
    String(UUID().uuidString.replacingOccurrences(of: "-", with: "").lowercased().prefix(16))
  }
}

/// Local file + document access behind `MiniPod.deleteLocalFile` / `readLocalFileRange` /
/// `saf*` and the media engine's `file` sources. Paths may be relative to the data root
/// (`downloads/<key>.mp3`, like Android `filesDir`), absolute (`/…`, rebased when they were
/// recorded under an earlier app container UUID), `file://…`, or `minipod-saf://…`.
public struct MiniPodLocalFiles: Sendable {
  public let dataRoot: URL
  public let documents: MiniPodDocumentStore

  public init(dataRoot: URL, documents: MiniPodDocumentStore = .shared) {
    self.dataRoot = dataRoot.standardizedFileURL
    self.documents = documents
  }

  /// Resolves a path strictly inside canonical `dataRoot` (rejecting `minipod-saf://`, non-`file:`
  /// schemes, traversal/`\`/NUL syntax, symlinks beneath `dataRoot`, paths outside `dataRoot`,
  /// `dataRoot` itself, and `VibeOTA`).
  public func resolveDataRootFile(_ path: String) -> URL? {
    let raw = path.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !raw.isEmpty else { return nil }
    guard !MiniPodDocumentURI.isDocumentURI(raw) else { return nil }
    guard !CapacitorFilesystem.hasUnsafePathSyntax(raw) else { return nil }

    let candidate: URL
    if raw.lowercased().hasPrefix("file:") || raw.hasPrefix("/") {
      guard let local = CapacitorPath.localPath(raw, dataRoot: dataRoot),
        !CapacitorFilesystem.hasUnsafePathSyntax(local)
      else {
        return nil
      }
      candidate = URL(fileURLWithPath: local).standardizedFileURL
    } else {
      if raw.contains("://") { return nil }
      var relative = raw
      while relative.hasPrefix("./") { relative.removeFirst(2) }
      guard !relative.isEmpty, relative != "." else { return nil }
      candidate = dataRoot.appendingPathComponent(relative).standardizedFileURL
    }

    guard let canonicalRoot = CapacitorFilesystem.canonicalPath(of: dataRoot),
      let canonicalTarget = CapacitorFilesystem.canonicalPath(of: candidate),
      canonicalTarget != canonicalRoot,
      CapacitorFilesystem.isEqualOrDescendant(
        canonicalTarget, of: canonicalRoot, caseInsensitive: false),
      !CapacitorFilesystem.isDeniedOtaPath(canonicalTarget, dataRoot: dataRoot),
      !CapacitorFilesystem.containsSymlinkBeneath(candidate, root: dataRoot)
    else {
      return nil
    }
    return candidate
  }

  /// Resolves a `minipod-saf://` document URI strictly within its bookmarked root, rejecting
  /// non-`minipod-saf://` paths, traversal / `\` / NUL syntax, symlink escapes, and `VibeOTA`.
  public func resolveDocument(_ uri: String) throws -> URL {
    let raw = uri.trimmingCharacters(in: .whitespacesAndNewlines)
    guard MiniPodDocumentURI.isDocumentURI(raw) else {
      throw CapacitorPluginError("Invalid document URI: \(uri)", code: "invalid-argument")
    }
    return try documents.resolve(
      raw, deniedOtaRoots: CapacitorFilesystem.deniedOtaRoots(dataRoot: dataRoot))
  }

  /// Resolves a path / URI for read-only media & range access: allows canonical `dataRoot` files OR
  /// validated `minipod-saf://` bookmarks while blocking traversal, symlink escapes, and `VibeOTA`.
  public func resolve(_ pathOrUri: String) -> URL? {
    let raw = pathOrUri.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !raw.isEmpty else { return nil }
    if MiniPodDocumentURI.isDocumentURI(raw) {
      return try? resolveDocument(raw)
    }
    return resolveDataRootFile(raw)
  }

  /// Destination for a download path strictly inside canonical `dataRoot`; parents created.
  public func downloadDestination(_ destPath: String) throws -> URL {
    guard let url = resolveDataRootFile(destPath), url.isFileURL else {
      throw CapacitorPluginError("Invalid destPath outside filesDir", code: "invalid-argument")
    }
    try FileManager.default.createDirectory(
      at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
    return url
  }

  /// Deletes a local file (and its `.part` sibling) strictly inside canonical `dataRoot`. Missing
  /// files are not an error; symlinks, directories, `minipod-saf://` URIs, and paths outside
  /// `dataRoot` are ignored.
  public func deleteLocalFile(_ path: String) {
    guard !path.isEmpty, let url = resolveDataRootFile(path) else {
      return
    }
    removeRegularFileIfPresent(url)
    if !url.path.hasSuffix(".part"), let partURL = resolveDataRootFile(url.path + ".part") {
      removeRegularFileIfPresent(partURL)
    }
  }

  private func removeRegularFileIfPresent(_ url: URL) {
    let fm = FileManager.default
    guard let attrs = try? fm.attributesOfItem(atPath: url.path),
      (attrs[.type] as? FileAttributeType) == .typeRegular
    else {
      return
    }
    try? fm.removeItem(at: url)
  }

  /// `readLocalFileRange`: up to `length` bytes from `start` (empty past EOF). Allows canonical
  /// `dataRoot` files and validated `minipod-saf://` bookmarks.
  public func readRange(_ pathOrUri: String, start: Int64, length: Int) throws -> Data {
    guard length >= 0 else {
      throw CapacitorPluginError("Invalid path or length", code: "invalid-argument")
    }
    guard let url = resolve(pathOrUri), FileManager.default.fileExists(atPath: url.path) else {
      throw CapacitorPluginError("Local file not found: \(pathOrUri)", code: "not-found")
    }
    return try readRangeFromURL(url, start: start, length: length)
  }

  /// `safReadRange`: up to `length` bytes from `start` strictly on a `minipod-saf://` document URI.
  public func safReadRange(_ uri: String, start: Int64, length: Int) throws -> Data {
    guard length >= 0 else {
      throw CapacitorPluginError("Invalid SAF readRange arguments", code: "invalid-argument")
    }
    let url = try resolveDocument(uri)
    guard FileManager.default.fileExists(atPath: url.path) else {
      throw CapacitorPluginError("FileNotFoundException: \(uri)", code: "not-found")
    }
    return try readRangeFromURL(url, start: start, length: length)
  }

  private func readRangeFromURL(_ url: URL, start: Int64, length: Int) throws -> Data {
    if length == 0 { return Data() }
    return try coordinated(url, write: false) { target in
      let handle = try FileHandle(forReadingFrom: target)
      defer { try? handle.close() }
      let size = try handle.seekToEnd()
      let begin = UInt64(max(0, start))
      if begin >= size { return Data() }
      try handle.seek(toOffset: begin)
      return try handle.read(upToCount: Int(min(UInt64(length), size - begin))) ?? Data()
    }
  }

  // MARK: - SAF surface (strictly `minipod-saf://`)

  /// `{ exists, size, mtimeMs, displayName }` (a freshly created 0-byte document exists).
  public func stat(_ uri: String) throws -> [String: Any] {
    let url = try resolveDocument(uri)
    let attrs: [FileAttributeKey: Any]? = try? coordinated(url, write: false) { target in
      try FileManager.default.attributesOfItem(atPath: target.path)
    }
    guard let attrs else { return ["exists": false] }
    let size = (attrs[.size] as? NSNumber)?.int64Value ?? 0
    let mtime = (attrs[.modificationDate] as? Date) ?? Date(timeIntervalSince1970: 0)
    return [
      "exists": true,
      "size": (attrs[.type] as? FileAttributeType) == .typeDirectory ? 0 : size,
      "mtimeMs": Int64(mtime.timeIntervalSince1970 * 1000),
      "displayName": displayName(uri, url: url),
    ]
  }

  public func read(_ uri: String) throws -> Data {
    let url: URL
    do {
      url = try resolveDocument(uri)
    } catch let err as CapacitorPluginError where err.code == "sync-auth" {
      throw CapacitorPluginError("FileNotFoundException: \(uri)", code: "not-found")
    }
    guard FileManager.default.fileExists(atPath: url.path) else {
      throw CapacitorPluginError("FileNotFoundException: \(uri)", code: "not-found")
    }
    return try coordinated(url, write: false) { try Data(contentsOf: $0) }
  }

  /// Truncating full-file write (creates the file when missing).
  public func write(_ uri: String, data: Data) throws {
    let url = try resolveDocument(uri)
    try coordinated(url, write: true) { target in
      try FileManager.default.createDirectory(
        at: target.deletingLastPathComponent(), withIntermediateDirectories: true)
      try data.write(to: target, options: .atomic)
    }
  }

  /// Direct children of a bookmarked document folder (`minipod-saf://`).
  public func listTree(_ treeUri: String) throws -> [[String: Any]] {
    let url = try resolveDocument(treeUri)
    var isDir: ObjCBool = false
    guard FileManager.default.fileExists(atPath: url.path, isDirectory: &isDir), isDir.boolValue
    else {
      throw CapacitorPluginError(
        "SAF folder does not exist or permission was revoked", code: "not-found")
    }
    let keys: [URLResourceKey] = [
      .isDirectoryKey, .fileSizeKey, .contentModificationDateKey, .nameKey,
    ]
    let children: [URL] = try coordinated(url, write: false) { target in
      try FileManager.default.contentsOfDirectory(
        at: target, includingPropertiesForKeys: keys, options: [.skipsHiddenFiles])
    }
    let canonicalRoot = CapacitorFilesystem.canonicalPath(of: url)
    let deniedOta = CapacitorFilesystem.deniedOtaRoots(dataRoot: dataRoot)
    return children.sorted { $0.lastPathComponent < $1.lastPathComponent }.compactMap { child in
      guard let canonicalRoot,
        let childCanonical = CapacitorFilesystem.canonicalPath(of: child),
        CapacitorFilesystem.isEqualOrDescendant(
          childCanonical, of: canonicalRoot, caseInsensitive: false),
        !CapacitorFilesystem.isDeniedOtaPath(childCanonical, deniedRoots: deniedOta)
      else {
        return nil
      }
      let values = try? child.resourceValues(forKeys: Set(keys))
      let directory = values?.isDirectory ?? false
      let name = values?.name ?? child.lastPathComponent
      let mtime = values?.contentModificationDate ?? Date(timeIntervalSince1970: 0)
      return [
        "uri": documents.childURI(of: treeUri, name: name),
        "name": name,
        "mime": directory ? "vnd.android.document/directory" : CapacitorMIME.type(forPath: name),
        "size": directory ? 0 : Int64(values?.fileSize ?? 0),
        "mtimeMs": Int64(mtime.timeIntervalSince1970 * 1000),
        "isDirectory": directory,
      ]
    }
  }

  func displayName(_ uri: String, url: URL) -> String {
    if let (rootId, relative) = MiniPodDocumentURI.parse(uri), relative.isEmpty,
      let name = documents.displayName(rootId: rootId)
    {
      return name
    }
    return url.lastPathComponent
  }

  /// Runs `body` under `NSFileCoordinator` (Files-app providers such as iCloud Drive / Google
  /// Drive materialize or commit documents through coordination).
  func coordinated<T>(_ url: URL, write: Bool, _ body: (URL) throws -> T) throws -> T {
    var coordinationError: NSError?
    var result: Result<T, Error>?
    let coordinator = NSFileCoordinator(filePresenter: nil)
    if write {
      coordinator.coordinate(writingItemAt: url, options: .forReplacing, error: &coordinationError)
      {
        target in result = Result { try body(target) }
      }
    } else {
      coordinator.coordinate(readingItemAt: url, options: [], error: &coordinationError) {
        target in result = Result { try body(target) }
      }
    }
    if let result { return try result.get() }
    throw coordinationError
      ?? CapacitorPluginError("File coordination failed for \(url.path)", code: "network")
  }
}
