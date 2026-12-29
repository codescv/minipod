import Foundation

#if canImport(Darwin)
  import Darwin
#elseif canImport(Glibc)
  import Glibc
#endif

/// A plugin call failure surfaced to JS as `CapacitorException { message, code }`.
public struct CapacitorPluginError: Error, Equatable, Sendable, CustomStringConvertible {
  public let message: String
  public let code: String?

  public init(_ message: String, code: String? = nil) {
    self.message = message
    self.code = code
  }

  public static func unimplemented(_ what: String) -> CapacitorPluginError {
    CapacitorPluginError("\(what) is not implemented on ios", code: "UNIMPLEMENTED")
  }

  public var description: String { code.map { "\(message) (\($0))" } ?? message }
}

/// Native implementation of `@capacitor/filesystem` 8 (`Filesystem` plugin) for the iOS host.
///
/// `Directory.Data` / `Documents` / `LibraryNoCloud` / `Library` / `External*` all map to the
/// MiniPod data root (`<ApplicationSupport>/MiniPodData`) so `Filesystem.getUri({ directory: DATA })`
/// matches the Android host's single app-data tree (`filesDir`: `downloads/`, `imports/`). Paths are relative when `directory` is given, otherwise absolute (`/…` or
/// `file://…`, which is how `createCapacitorFs()` calls every method).
public final class CapacitorFilesystem: @unchecked Sendable {
  public let dataRoot: URL
  private let fm = FileManager.default

  /// `<ApplicationSupport>/MiniPodData`.
  public static func defaultDataRoot() throws -> URL {
    let support = try FileManager.default.url(
      for: .applicationSupportDirectory, in: .userDomainMask, appropriateFor: nil, create: true)
    return support.appendingPathComponent("MiniPodData", isDirectory: true)
  }

  /// Creates (if needed) the data root; it stays included in iCloud/iTunes backups.
  public init(dataRoot: URL? = nil) throws {
    let root = try dataRoot ?? CapacitorFilesystem.defaultDataRoot()
    try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
    var mutable = root
    var values = URLResourceValues()
    values.isExcludedFromBackup = false
    try? mutable.setResourceValues(values)
    self.dataRoot = root.standardizedFileURL
    CapacitorPath.registerDataRoot(self.dataRoot)
  }

  // MARK: - Path resolution

  public func directoryURL(_ directory: String) throws -> URL {
    switch directory.uppercased() {
    case "DATA", "DOCUMENTS", "LIBRARY_NO_CLOUD", "LIBRARY", "EXTERNAL", "EXTERNAL_STORAGE",
      "EXTERNAL_CACHE":
      return dataRoot
    case "CACHE":
      return try fm.url(
        for: .cachesDirectory, in: .userDomainMask, appropriateFor: nil, create: true)
    case "TEMPORARY":
      return fm.temporaryDirectory
    default:
      throw CapacitorPluginError("Invalid directory: \(directory)", code: "OS-PLUG-FILE-0010")
    }
  }

  /// Resolves `path` (+ optional `directory`) to a local file URL confined to allowed sandbox
  /// directories (`dataRoot`, Caches, temporary directory) while unconditionally blocking path
  /// traversal (`..`, `\`, NUL) and any access to `VibeOTA` directories.
  public func resolve(path: String?, directory: String?) throws -> URL {
    let path = path ?? ""
    try CapacitorFilesystem.validatePathSyntax(path, original: path)
    if let directory, !directory.isEmpty {
      let base = try directoryURL(directory)
      let absolute =
        path.hasPrefix("/")
        && (path.hasPrefix(base.path) || CapacitorFilesystem.isSandboxPath(path))
      if path.lowercased().hasPrefix("file:") || absolute {
        return try resolve(path: path, directory: nil)
      }
      var relative = path
      while relative.hasPrefix("/") { relative.removeFirst() }
      let candidate = (relative.isEmpty ? base : base.appendingPathComponent(relative))
        .standardizedFileURL
      try validateContainment(candidate, allowedRoots: [base], original: path)
      return candidate
    }
    // Absolute paths persisted under an earlier app container (its UUID changes on every app
    // update) are rebased onto the current `dataRoot` / container.
    guard let local = CapacitorPath.localPath(path, dataRoot: dataRoot) else {
      throw CapacitorPluginError("Invalid path: \(path)", code: "OS-PLUG-FILE-0005")
    }
    try CapacitorFilesystem.validatePathSyntax(local, original: path)
    let candidate = URL(fileURLWithPath: local).standardizedFileURL
    try validateContainment(
      candidate, allowedRoots: CapacitorFilesystem.allowedSandboxRoots(dataRoot: dataRoot),
      original: path)
    return candidate
  }

  /// Returns `true` if `raw` (or its percent-decoded / lenient-percent-decoded forms) contains NUL
  /// bytes, backslash separators, or `..` path segments.
  public static func hasUnsafePathSyntax(_ raw: String) -> Bool {
    if containsUnsafeSyntax(raw) { return true }
    if raw.contains("%") {
      if let decoded = raw.removingPercentEncoding, decoded != raw, containsUnsafeSyntax(decoded) {
        return true
      }
      let lenient = CapacitorPath.lenientPercentDecode(raw)
      if lenient != raw, containsUnsafeSyntax(lenient) {
        return true
      }
    }
    return false
  }

  /// Unconditionally rejects NUL bytes, backslashes, and `..` segments in raw and decoded forms.
  public static func validatePathSyntax(_ raw: String, original: String) throws {
    if hasUnsafePathSyntax(raw) {
      throw CapacitorPluginError(
        "Path traversal is not allowed: \(original)", code: "OS-PLUG-FILE-0005")
    }
  }

  private static func containsUnsafeSyntax(_ value: String) -> Bool {
    if value.contains("\0") || value.contains("\\") {
      return true
    }
    var inspect = value
    let lower = inspect.lowercased()
    if lower.hasPrefix("file://") {
      inspect = String(inspect.dropFirst("file://".count))
    } else if lower.hasPrefix("file:") {
      inspect = String(inspect.dropFirst("file:".count))
    }
    return inspect.split(separator: "/").contains("..")
  }

  /// Sandbox roots permitted for general `Filesystem` and `/_capacitor_file_` access.
  public static func allowedSandboxRoots(dataRoot: URL?) -> [URL] {
    let fm = FileManager.default
    var roots: [URL] = []
    if let dataRoot {
      roots.append(dataRoot.standardizedFileURL)
    } else if let defRoot = try? defaultDataRoot() {
      roots.append(defRoot.standardizedFileURL)
    }
    if let caches = try? fm.url(
      for: .cachesDirectory, in: .userDomainMask, appropriateFor: nil, create: false)
    {
      roots.append(caches)
    }
    roots.append(fm.temporaryDirectory)
    return roots
  }

  /// Protected `VibeOTA` roots (`<dataRoot.parent>/VibeOTA` and `<Application Support>/VibeOTA`).
  public static func deniedOtaRoots(dataRoot: URL?) -> [URL] {
    let fm = FileManager.default
    var denied: [URL] = []
    if let dataRoot {
      denied.append(
        dataRoot.standardizedFileURL
          .deletingLastPathComponent()
          .appendingPathComponent("VibeOTA", isDirectory: true)
      )
    }
    if let defRoot = try? defaultDataRoot() {
      let sibling = defRoot.standardizedFileURL
        .deletingLastPathComponent()
        .appendingPathComponent("VibeOTA", isDirectory: true)
      if !denied.contains(sibling) { denied.append(sibling) }
    }
    if let appSupport = try? fm.url(
      for: .applicationSupportDirectory, in: .userDomainMask, appropriateFor: nil, create: false)
    {
      let appSupportOta = appSupport.appendingPathComponent("VibeOTA", isDirectory: true)
      if !denied.contains(appSupportOta) { denied.append(appSupportOta) }
    }
    return denied
  }

  /// Returns `true` when `canonicalTarget` equals or descends from any denied `VibeOTA` root
  /// (case-insensitive).
  public static func isDeniedOtaPath(_ canonicalTarget: String, deniedRoots: [URL]) -> Bool {
    for deniedRoot in deniedRoots {
      guard let canonicalDenied = canonicalPath(of: deniedRoot) else { continue }
      if isEqualOrDescendant(canonicalTarget, of: canonicalDenied, caseInsensitive: true) {
        return true
      }
    }
    return false
  }

  /// Convenience overload computing denied `VibeOTA` roots from `dataRoot`.
  public static func isDeniedOtaPath(_ canonicalTarget: String, dataRoot: URL?) -> Bool {
    isDeniedOtaPath(canonicalTarget, deniedRoots: deniedOtaRoots(dataRoot: dataRoot))
  }

  private func validateContainment(_ candidate: URL, allowedRoots: [URL], original: String) throws {
    guard let canonicalTarget = CapacitorFilesystem.canonicalPath(of: candidate) else {
      throw CapacitorPluginError(
        "Path traversal is not allowed: \(original)", code: "OS-PLUG-FILE-0005")
    }
    if CapacitorFilesystem.isDeniedOtaPath(canonicalTarget, dataRoot: dataRoot) {
      throw CapacitorPluginError(
        "Access to protected directory is not allowed: \(original)", code: "OS-PLUG-FILE-0005")
    }
    let permitted = allowedRoots.contains { root in
      guard let canonicalRoot = CapacitorFilesystem.canonicalPath(of: root) else { return false }
      return CapacitorFilesystem.isEqualOrDescendant(
        canonicalTarget, of: canonicalRoot, caseInsensitive: false)
    }
    guard permitted else {
      throw CapacitorPluginError(
        "Path is outside allowed directories: \(original)", code: "OS-PLUG-FILE-0005")
    }
  }

  public static func isEqualOrDescendant(
    _ path: String, of root: String, caseInsensitive: Bool
  ) -> Bool {
    var p = caseInsensitive ? path.lowercased() : path
    var r = caseInsensitive ? root.lowercased() : root
    while p.count > 1, p.hasSuffix("/") { p.removeLast() }
    while r.count > 1, r.hasSuffix("/") { r.removeLast() }
    if p == r { return true }
    if r == "/" { return p.hasPrefix("/") }
    return p.hasPrefix(r + "/")
  }

  /// Returns `true` if `candidate` (or any existing component strictly beneath `root`) is a
  /// symbolic link, or if walking up from `candidate` does not reach `root`.
  public static func containsSymlinkBeneath(_ candidate: URL, root: URL) -> Bool {
    guard let canonicalRoot = canonicalPath(of: root) else { return true }
    let rootStdPath = root.standardizedFileURL.path
    let fm = FileManager.default
    var current = candidate.standardizedFileURL
    while true {
      let curPath = current.path
      if curPath == rootStdPath || curPath == canonicalRoot {
        return false
      }
      if (try? fm.destinationOfSymbolicLink(atPath: curPath)) != nil {
        return true
      }
      if let resolvedCur = realPathString(curPath), resolvedCur == canonicalRoot {
        return false
      }
      let parent = current.deletingLastPathComponent()
      if parent.path == curPath {
        return true
      }
      current = parent
    }
  }

  /// Resolves symlinks via POSIX `realpath` on the nearest existing ancestor (also following
  /// dangling symlinks up to 40 hops) and re-appends non-existent trailing path components.
  public static func canonicalPath(of url: URL) -> String? {
    let fm = FileManager.default
    let maxSymlinkHops = 40
    var current = url.standardizedFileURL
    var trailing: [String] = []
    var hops = 0

    while true {
      if let resolved = realPathString(current.path) {
        var result = URL(fileURLWithPath: resolved)
        for component in trailing.reversed() {
          result.appendPathComponent(component)
        }
        return result.standardizedFileURL.path
      }
      if let linkDest = try? fm.destinationOfSymbolicLink(atPath: current.path) {
        hops += 1
        if hops > maxSymlinkHops { return nil }
        let parentPath =
          realPathString(current.deletingLastPathComponent().path)
          ?? current.deletingLastPathComponent().path
        let parentDir = URL(fileURLWithPath: parentPath, isDirectory: true)
        var target =
          linkDest.hasPrefix("/")
          ? URL(fileURLWithPath: linkDest)
          : URL(fileURLWithPath: linkDest, relativeTo: parentDir)
        for component in trailing.reversed() {
          target.appendPathComponent(component)
        }
        current = target.standardizedFileURL
        trailing.removeAll()
        continue
      }
      let parent = current.deletingLastPathComponent()
      if parent.path == current.path {
        var result = current
        for component in trailing.reversed() {
          result.appendPathComponent(component)
        }
        return result.standardizedFileURL.path
      }
      trailing.append(current.lastPathComponent)
      current = parent
    }
  }

  private static func realPathString(_ path: String) -> String? {
    guard let resolved = path.withCString({ realpath($0, nil) }) else {
      return nil
    }
    defer { free(resolved) }
    return String(cString: resolved)
  }

  /// An absolute path inside an iOS app data container or a MiniPod data root (possibly stale).
  static func isSandboxPath(_ path: String) -> Bool {
    let name = CapacitorPath.dataRootName
    return path.contains(CapacitorPath.containerMarker) || path.contains("/\(name)/")
      || path.hasSuffix("/\(name)")
  }

  private func url(
    _ options: [String: Any], pathKey: String = "path", directoryKey: String = "directory"
  ) throws -> URL {
    try resolve(path: options[pathKey] as? String, directory: options[directoryKey] as? String)
  }

  // MARK: - Plugin methods (options/results mirror @capacitor/filesystem definitions)

  public func getUri(_ options: [String: Any]) throws -> [String: Any] {
    ["uri": CapacitorPath.fileURI(try url(options))]
  }

  public func stat(_ options: [String: Any]) throws -> [String: Any] {
    let target = try url(options)
    guard fm.fileExists(atPath: target.path) else {
      throw CapacitorPluginError("File does not exist", code: "OS-PLUG-FILE-0008")
    }
    return try fileInfo(target)
  }

  public func readFile(_ options: [String: Any]) throws -> [String: Any] {
    let target = try url(options)
    var isDir: ObjCBool = false
    guard fm.fileExists(atPath: target.path, isDirectory: &isDir), !isDir.boolValue else {
      throw CapacitorPluginError("File does not exist", code: "OS-PLUG-FILE-0008")
    }
    let data = try Data(contentsOf: target, options: .mappedIfSafe)
    if let encoding = options["encoding"] as? String,
      let enc = CapacitorFilesystem.stringEncoding(encoding)
    {
      guard let text = String(data: data, encoding: enc) ?? String(data: data, encoding: .isoLatin1)
      else {
        throw CapacitorPluginError("Unable to decode file with encoding \(encoding)")
      }
      return ["data": text]
    }
    return ["data": data.base64EncodedString()]
  }

  public func writeFile(_ options: [String: Any]) throws -> [String: Any] {
    let target = try url(options)
    let data = try payload(options)
    try ensureParent(of: target, recursive: (options["recursive"] as? Bool) ?? false)
    try data.write(to: target, options: .atomic)
    return ["uri": CapacitorPath.fileURI(target)]
  }

  public func appendFile(_ options: [String: Any]) throws {
    let target = try url(options)
    let data = try payload(options)
    if !fm.fileExists(atPath: target.path) {
      try ensureParent(of: target, recursive: true)
      try data.write(to: target)
      return
    }
    let handle = try FileHandle(forWritingTo: target)
    defer { try? handle.close() }
    try handle.seekToEnd()
    try handle.write(contentsOf: data)
  }

  public func deleteFile(_ options: [String: Any]) throws {
    let target = try url(options)
    guard fm.fileExists(atPath: target.path) else {
      throw CapacitorPluginError("File does not exist", code: "OS-PLUG-FILE-0008")
    }
    try fm.removeItem(at: target)
  }

  public func mkdir(_ options: [String: Any]) throws {
    let target = try url(options)
    var isDir: ObjCBool = false
    if fm.fileExists(atPath: target.path, isDirectory: &isDir) {
      if isDir.boolValue { return }
      throw CapacitorPluginError("A file already exists at this path", code: "OS-PLUG-FILE-0010")
    }
    try fm.createDirectory(
      at: target, withIntermediateDirectories: (options["recursive"] as? Bool) ?? false)
  }

  public func rmdir(_ options: [String: Any]) throws {
    let target = try url(options)
    var isDir: ObjCBool = false
    guard fm.fileExists(atPath: target.path, isDirectory: &isDir) else {
      throw CapacitorPluginError("Folder does not exist", code: "OS-PLUG-FILE-0008")
    }
    let recursive = (options["recursive"] as? Bool) ?? false
    if isDir.boolValue, !recursive, !(try fm.contentsOfDirectory(atPath: target.path)).isEmpty {
      throw CapacitorPluginError("Folder is not empty", code: "OS-PLUG-FILE-0011")
    }
    try fm.removeItem(at: target)
  }

  public func readdir(_ options: [String: Any]) throws -> [String: Any] {
    let target = try url(options)
    var isDir: ObjCBool = false
    guard fm.fileExists(atPath: target.path, isDirectory: &isDir), isDir.boolValue else {
      throw CapacitorPluginError("Folder does not exist", code: "OS-PLUG-FILE-0008")
    }
    let names = try fm.contentsOfDirectory(atPath: target.path).sorted()
    let files: [[String: Any]] = names.compactMap { name in
      try? fileInfo(target.appendingPathComponent(name))
    }
    return ["files": files]
  }

  public func rename(_ options: [String: Any]) throws {
    let (from, to) = try fromTo(options)
    if from == to { return }
    if fm.fileExists(atPath: to.path) { try fm.removeItem(at: to) }
    try ensureParent(of: to, recursive: true)
    try fm.moveItem(at: from, to: to)
  }

  public func copy(_ options: [String: Any]) throws -> [String: Any] {
    let (from, to) = try fromTo(options)
    if from != to {
      if fm.fileExists(atPath: to.path) { try fm.removeItem(at: to) }
      try ensureParent(of: to, recursive: true)
      try fm.copyItem(at: from, to: to)
    }
    return ["uri": CapacitorPath.fileURI(to)]
  }

  /// `checkPermissions` / `requestPermissions`: the app sandbox needs no runtime permission.
  public func permissions() -> [String: Any] { ["publicStorage": "granted"] }

  // MARK: - Helpers

  public static func stringEncoding(_ name: String) -> String.Encoding? {
    switch name.lowercased() {
    case "utf8", "utf-8": return .utf8
    case "utf16", "utf-16": return .utf16
    case "ascii": return .ascii
    default: return nil
    }
  }

  /// `{ type, size, ctime, mtime, uri, name }` for a file or directory.
  public func fileInfo(_ target: URL) throws -> [String: Any] {
    let attrs = try fm.attributesOfItem(atPath: target.path)
    let isDir = (attrs[.type] as? FileAttributeType) == .typeDirectory
    let mtime = (attrs[.modificationDate] as? Date) ?? Date(timeIntervalSince1970: 0)
    let ctime = (attrs[.creationDate] as? Date) ?? mtime
    let size = (attrs[.size] as? NSNumber)?.int64Value ?? 0
    return [
      "name": target.lastPathComponent,
      "type": isDir ? "directory" : "file",
      "size": isDir ? 0 : size,
      "ctime": Int64(ctime.timeIntervalSince1970 * 1000),
      "mtime": Int64(mtime.timeIntervalSince1970 * 1000),
      "uri": CapacitorPath.fileURI(target),
    ]
  }

  private func payload(_ options: [String: Any]) throws -> Data {
    guard let raw = options["data"] as? String else {
      throw CapacitorPluginError("Must provide data to write", code: "OS-PLUG-FILE-0012")
    }
    if let encoding = options["encoding"] as? String,
      let enc = CapacitorFilesystem.stringEncoding(encoding)
    {
      guard let data = raw.data(using: enc) else {
        throw CapacitorPluginError("Unable to encode data")
      }
      return data
    }
    return try CapacitorFilesystem.decodeBase64(raw)
  }

  /// Base64 (optionally a `data:…;base64,` URL) → bytes.
  public static func decodeBase64(_ raw: String) throws -> Data {
    var body = raw
    if body.hasPrefix("data:"), let comma = body.firstIndex(of: ",") {
      body = String(body[body.index(after: comma)...])
    }
    body = body.replacingOccurrences(of: "\n", with: "").replacingOccurrences(of: "\r", with: "")
    let padded =
      body.count % 4 == 0 ? body : body + String(repeating: "=", count: 4 - body.count % 4)
    guard let data = Data(base64Encoded: padded) else {
      throw CapacitorPluginError(
        "The supplied data is not valid base64 content", code: "OS-PLUG-FILE-0013")
    }
    return data
  }

  private func ensureParent(of target: URL, recursive: Bool) throws {
    let parent = target.deletingLastPathComponent()
    if fm.fileExists(atPath: parent.path) { return }
    guard recursive else {
      throw CapacitorPluginError("Parent folder doesn't exist", code: "OS-PLUG-FILE-0008")
    }
    try fm.createDirectory(at: parent, withIntermediateDirectories: true)
  }

  private func fromTo(_ options: [String: Any]) throws -> (URL, URL) {
    let from = try url(options, pathKey: "from", directoryKey: "directory")
    let toDirectory = (options["toDirectory"] as? String) ?? (options["directory"] as? String)
    let to = try resolve(path: options["to"] as? String, directory: toDirectory)
    guard fm.fileExists(atPath: from.path) else {
      throw CapacitorPluginError("File does not exist", code: "OS-PLUG-FILE-0008")
    }
    return (from, to)
  }
}
