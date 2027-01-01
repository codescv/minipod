import Foundation
import Security
import UIKit
/// `@capacitor/filesystem` 8 on iOS, backed by `CapacitorFilesystem` (`<ApplicationSupport>/MiniPodData`).
@MainActor
public final class FilesystemPlugin: CapacitorPlugin {
  public let filesystem: CapacitorFilesystem
  private let downloader = CapacitorDownloader()
  private let queue = DispatchQueue(label: "minipod.capacitor.filesystem", qos: .userInitiated)

  public init(filesystem: CapacitorFilesystem) {
    self.filesystem = filesystem
    super.init(pluginId: "Filesystem")
  }

  public override var promiseMethods: [String] {
    [
      "readFile", "readFileInChunks", "writeFile", "appendFile", "deleteFile", "mkdir", "rmdir",
      "readdir",
      "getUri", "stat", "rename", "copy", "downloadFile",
    ]
  }

  public override func permissions() -> [String: Any] { filesystem.permissions() }

  public override func handle(_ call: CapacitorPluginCall) {
    let fs = filesystem
    let options = UncheckedBox(call.options)
    switch call.methodName {
    case "readFile": call.runAsync(on: queue) { try fs.readFile(options.value) }
    case "writeFile": call.runAsync(on: queue) { try fs.writeFile(options.value) }
    case "appendFile":
      call.runAsync(on: queue) {
        try fs.appendFile(options.value); return [:]
      }
    case "deleteFile":
      call.runAsync(on: queue) {
        try fs.deleteFile(options.value); return [:]
      }
    case "mkdir":
      call.runAsync(on: queue) {
        try fs.mkdir(options.value); return [:]
      }
    case "rmdir":
      call.runAsync(on: queue) {
        try fs.rmdir(options.value); return [:]
      }
    case "readdir": call.runAsync(on: queue) { try fs.readdir(options.value) }
    case "getUri": call.runAsync(on: queue) { try fs.getUri(options.value) }
    case "stat": call.runAsync(on: queue) { try fs.stat(options.value) }
    case "rename":
      call.runAsync(on: queue) {
        try fs.rename(options.value); return [:]
      }
    case "copy": call.runAsync(on: queue) { try fs.copy(options.value) }
    case "downloadFile": downloadFile(call)
    default: call.unimplemented()
    }
  }

  private func downloadFile(_ call: CapacitorPluginCall) {
    let destination: URL
    do {
      destination = try filesystem.resolve(
        path: call.string("path"), directory: call.string("directory"))
    } catch {
      call.reject(error)
      return
    }
    guard let url = call.string("url") else {
      call.reject("url is required", code: "INVALID_URL")
      return
    }
    var progress: CapacitorDownloader.Progress?
    if call.bool("progress") ?? false {
      progress = { [weak self] bytes, total in
        self?.notifyListeners(
          "progress", data: ["url": url, "bytes": bytes, "contentLength": total])
      }
    }
    downloader.download(
      call.options, to: destination, progress: progress,
      completion: { result in
        switch result {
        case .success(let file):
          call.resolve(["path": file.path, "uri": CapacitorPath.fileURI(file)])
        case .failure(let error): call.reject(error)
        }
      })
  }
}

/// Capacitor's built-in `CapacitorHttp` plugin (CORS-free native HTTP for patched fetch/XHR).
@MainActor
public final class CapacitorHttpPlugin: CapacitorPlugin {
  private let session: URLSession

  public init(session: URLSession = .shared) {
    self.session = session
    super.init(pluginId: "CapacitorHttp")
  }

  public override var promiseMethods: [String] {
    ["request", "get", "post", "put", "patch", "delete"]
  }

  public override func handle(_ call: CapacitorPluginCall) {
    let method: String
    switch call.methodName {
    case "request": method = (call.string("method") ?? "GET").uppercased()
    case "get", "post", "put", "patch", "delete": method = call.methodName.uppercased()
    default:
      call.unimplemented()
      return
    }
    var options = call.options
    options["method"] = method
    CapacitorHttpClient.perform(options, defaultMethod: method, session: session) { result in
      switch result {
      case .success(let response): call.resolve(response)
      case .failure(let error): call.reject(error)
      }
    }
  }
}

/// `CapacitorCookies` (disabled on iOS: `native-bridge.js` keeps the WebView's own cookie jar).
@MainActor
final class CapacitorCookiesPlugin: CapacitorPlugin {
  init() { super.init(pluginId: "CapacitorCookies") }
  override var promiseMethods: [String] {
    ["getCookies", "setCookie", "deleteCookie", "clearCookies", "clearAllCookies"]
  }
  override func handle(_ call: CapacitorPluginCall) {
    call.resolve()
  }
}

/// `@capacitor/app`: info, lifecycle events (`appStateChange`, `pause`, `resume`).
@MainActor
public final class AppPlugin: CapacitorPlugin {
  public static let appName = "Podcasts"
  public static let defaultBundleId = "dev.minipod.app"
  public static let bundleId = defaultBundleId
  public static let fallbackVersion = "0.1.69"
  public static let fallbackBuild = "70"
  /// URL the app was cold-launched with (`getLaunchUrl`).
  public var launchURL: URL?
  private var observers: [NSObjectProtocol] = []

  public init() { super.init(pluginId: "App") }

  public override var promiseMethods: [String] {
    ["exitApp", "getInfo", "getLaunchUrl", "getState", "minimizeApp", "toggleBackButtonHandler"]
  }

  /// `{ name, id, build, version }`: Info.plist values of the MiniPod app bundle, or the fallback
  /// constants when running outside it (unit tests).
  public static func info(bundle: Bundle = .main) -> [String: Any] {
    let urlTypes = bundle.infoDictionary?["CFBundleURLTypes"] as? [[String: Any]] ?? []
    let isApp = urlTypes.contains {
      ($0["CFBundleURLSchemes"] as? [String])?.contains("minipod") == true
    }
    let dict = isApp ? (bundle.infoDictionary ?? [:]) : [:]
    func value(_ key: String, _ fallback: String) -> String {
      guard let v = dict[key] as? String, !v.isEmpty, !v.hasPrefix("$(") else { return fallback }
      return v
    }
    return [
      "name": value("CFBundleDisplayName", appName),
      "id": (isApp ? bundle.bundleIdentifier : nil) ?? defaultBundleId,
      "build": value("CFBundleVersion", fallbackBuild),
      "version": value("CFBundleShortVersionString", fallbackVersion),
    ]
  }

  public override func load() {
    let center = NotificationCenter.default
    observers.append(
      center.addObserver(
        forName: UIApplication.didBecomeActiveNotification, object: nil, queue: .main
      ) { [weak self] _ in
        self?.notifyListeners("appStateChange", data: ["isActive": true])
        self?.notifyListeners("resume", data: [:])
      })
    observers.append(
      center.addObserver(
        forName: UIApplication.willResignActiveNotification, object: nil, queue: .main
      ) { [weak self] _ in
        self?.notifyListeners("appStateChange", data: ["isActive": false])
        self?.notifyListeners("pause", data: [:])
      })
  }

  public override func handle(_ call: CapacitorPluginCall) {
    switch call.methodName {
    case "getInfo":
      call.resolve(AppPlugin.info())
    case "getState":
      call.resolve(["isActive": UIApplication.shared.applicationState == .active])
    case "getLaunchUrl":
      call.resolve(launchURL.map { ["url": $0.absoluteString] } ?? [:])
    case "minimizeApp", "exitApp", "toggleBackButtonHandler":
      // iOS apps cannot minimise/exit themselves programmatically; resolve as a no-op.
      call.resolve()
    default:
      call.unimplemented()
    }
  }
}

/// Error returned by Keychain-backed secret storage (never silently falls back to `UserDefaults`).
public struct MiniPodSecretStoreError: Error, Equatable, Sendable, CustomStringConvertible {
  public let status: OSStatus
  public let message: String

  public init(status: OSStatus, message: String) {
    self.status = status
    self.message = message
  }

  public var isMissingEntitlement: Bool { status == errSecMissingEntitlement }
  public var description: String { "\(message) (OSStatus \(status))" }
}

/// Fail-closed secret persistence seam for `minipod.secret.*` credentials (Keychain in production,
/// in-memory or failing doubles in unit tests).
public protocol MiniPodSecretStore: Sendable {
  func get(_ key: String) throws -> String?
  func set(_ value: String, for key: String) throws
  func remove(_ key: String) throws
  func listKeys() throws -> [String]
}

/// `ThisDeviceOnly` iOS Keychain store for `minipod.secret.*` credentials
/// (`kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly`, zero iCloud sync, zero `UserDefaults`
/// fallback on Keychain error).
public struct KeychainMiniPodSecretStore: MiniPodSecretStore {
  public static let defaultService =
    "\(Bundle.main.bundleIdentifier ?? "dev.minipod.app").secrets"
  public static var accessibleAttribute: CFString {
    kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
  }
  public static var usesThisDeviceOnlyAccessibility: Bool {
    accessibleAttribute == kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
  }
  public let service: String

  public init(service: String = KeychainMiniPodSecretStore.defaultService) {
    self.service = service
  }

  private func baseQuery(_ key: String) -> [String: Any] {
    [
      kSecClass as String: kSecClassGenericPassword,
      kSecAttrService as String: service,
      kSecAttrAccount as String: key,
    ]
  }

  /// Probes whether Keychain access is permitted in the current process (`-34018` in hostless
  /// simulator xctest). Returns `nil` when entitled, or a `MiniPodSecretStoreError` otherwise.
  public func probeEntitlementError() -> MiniPodSecretStoreError? {
    var query = baseQuery("__minipod_entitlement_probe__")
    query[kSecReturnAttributes as String] = true
    query[kSecMatchLimit as String] = kSecMatchLimitOne
    var out: CFTypeRef?
    let status = SecItemCopyMatching(query as CFDictionary, &out)
    if status == errSecSuccess || status == errSecItemNotFound {
      return nil
    }
    return MiniPodSecretStoreError(status: status, message: "Keychain entitlement unavailable")
  }

  public func get(_ key: String) throws -> String? {
    var query = baseQuery(key)
    query[kSecReturnData as String] = true
    query[kSecMatchLimit as String] = kSecMatchLimitOne
    var out: CFTypeRef?
    let status = SecItemCopyMatching(query as CFDictionary, &out)
    if status == errSecItemNotFound {
      return nil
    }
    guard status == errSecSuccess else {
      throw MiniPodSecretStoreError(status: status, message: "Keychain read failed")
    }
    guard let data = out as? Data, let value = String(data: data, encoding: .utf8) else {
      return nil
    }
    return value
  }

  public func set(_ value: String, for key: String) throws {
    if value.isEmpty {
      try remove(key)
      return
    }
    let query = baseQuery(key)
    let deleteStatus = SecItemDelete(query as CFDictionary)
    guard deleteStatus == errSecSuccess || deleteStatus == errSecItemNotFound else {
      throw MiniPodSecretStoreError(status: deleteStatus, message: "Keychain replace failed")
    }
    var item = query
    item[kSecValueData as String] = Data(value.utf8)
    item[kSecAttrAccessible as String] = Self.accessibleAttribute
    let addStatus = SecItemAdd(item as CFDictionary, nil)
    guard addStatus == errSecSuccess else {
      throw MiniPodSecretStoreError(status: addStatus, message: "Keychain write failed")
    }
  }

  public func remove(_ key: String) throws {
    let status = SecItemDelete(baseQuery(key) as CFDictionary)
    guard status == errSecSuccess || status == errSecItemNotFound else {
      throw MiniPodSecretStoreError(status: status, message: "Keychain delete failed")
    }
  }

  public func listKeys() throws -> [String] {
    let query: [String: Any] = [
      kSecClass as String: kSecClassGenericPassword,
      kSecAttrService as String: service,
      kSecReturnAttributes as String: true,
      kSecMatchLimit as String: kSecMatchLimitAll,
    ]
    var out: CFTypeRef?
    let status = SecItemCopyMatching(query as CFDictionary, &out)
    if status == errSecItemNotFound {
      return []
    }
    guard status == errSecSuccess else {
      throw MiniPodSecretStoreError(status: status, message: "Keychain list failed")
    }
    let items = (out as? [[String: Any]]) ?? []
    return items.compactMap { $0[kSecAttrAccount as String] as? String }.sorted()
  }
}

/// Thread-safe in-memory `MiniPodSecretStore` double for hostless simulator unit tests.
public final class InMemoryMiniPodSecretStore: MiniPodSecretStore, @unchecked Sendable {
  private let lock = NSLock()
  private var values: [String: String] = [:]

  public init(initial: [String: String] = [:]) {
    self.values = initial.filter { !$0.value.isEmpty }
  }

  public func get(_ key: String) throws -> String? {
    lock.lock()
    defer { lock.unlock() }
    return values[key]
  }

  public func set(_ value: String, for key: String) throws {
    lock.lock()
    defer { lock.unlock() }
    values[key] = value.isEmpty ? nil : value
  }

  public func remove(_ key: String) throws {
    lock.lock()
    defer { lock.unlock() }
    values.removeValue(forKey: key)
  }

  public func listKeys() throws -> [String] {
    lock.lock()
    defer { lock.unlock() }
    return values.keys.sorted()
  }
}

/// `@capacitor/preferences` over `UserDefaults` (`CapacitorStorage.` key prefix like upstream),
/// routing `minipod.secret.*` keys strictly to `ThisDeviceOnly` Keychain with lazy migration from
/// legacy `UserDefaults` + immediate deletion of migrated plaintext keys and zero plaintext
/// fallback on Keychain failure.
@MainActor
public final class PreferencesPlugin: CapacitorPlugin {
  public static let secretKeyPrefix = "minipod.secret."
  private var group = "CapacitorStorage"
  private let defaults: UserDefaults
  public let secretStore: MiniPodSecretStore

  public init(
    defaults: UserDefaults = .standard,
    secretStore: MiniPodSecretStore = KeychainMiniPodSecretStore()
  ) {
    self.defaults = defaults
    self.secretStore = secretStore
    super.init(pluginId: "Preferences")
  }

  public static func isSecretKey(_ key: String) -> Bool {
    guard key.hasPrefix(secretKeyPrefix) else { return false }
    return !key.dropFirst(secretKeyPrefix.count).trimmingCharacters(in: .whitespacesAndNewlines)
      .isEmpty
  }

  public override var promiseMethods: [String] {
    ["configure", "get", "set", "remove", "keys", "clear", "migrate", "removeOld"]
  }

  private var prefix: String { group == "NativeStorage" ? "" : group + "." }

  /// Shared helper used by both `PreferencesPlugin` and
  /// `MiniPodPlugin.secretGet/secretSet/secretRemove`.
  public static func readSecret(
    key: String, defaults: UserDefaults, legacyPrefix: String, secretStore: MiniPodSecretStore
  ) throws -> String? {
    let legacyKey = legacyPrefix + key
    if let stored = try secretStore.get(key) {
      defaults.removeObject(forKey: legacyKey)
      return stored
    }
    if let legacy = defaults.string(forKey: legacyKey), !legacy.isEmpty {
      try secretStore.set(legacy, for: key)
      defaults.removeObject(forKey: legacyKey)
      return legacy
    }
    return nil
  }

  public static func writeSecret(
    key: String, value: String, defaults: UserDefaults, legacyPrefix: String,
    secretStore: MiniPodSecretStore
  ) throws {
    let legacyKey = legacyPrefix + key
    if value.isEmpty {
      try secretStore.remove(key)
      defaults.removeObject(forKey: legacyKey)
      return
    }
    try secretStore.set(value, for: key)
    defaults.removeObject(forKey: legacyKey)
  }

  public static func removeSecret(
    key: String, defaults: UserDefaults, legacyPrefix: String, secretStore: MiniPodSecretStore
  ) throws {
    let legacyKey = legacyPrefix + key
    defaults.removeObject(forKey: legacyKey)
    try secretStore.remove(key)
  }

  public override func handle(_ call: CapacitorPluginCall) {
    switch call.methodName {
    case "configure":
      if let g = call.string("group") { group = g }
      call.resolve()
    case "get":
      guard let key = call.string("key") else { return call.reject("Must provide a key") }
      if Self.isSecretKey(key) {
        do {
          let value = try Self.readSecret(
            key: key, defaults: defaults, legacyPrefix: prefix, secretStore: secretStore)
          call.resolve(["value": value ?? NSNull()])
        } catch {
          call.reject("Keychain secret read failed: \(error)", code: "secret-store")
        }
        return
      }
      call.resolve(["value": defaults.string(forKey: prefix + key) ?? NSNull()])
    case "set":
      guard let key = call.string("key") else { return call.reject("Must provide a key") }
      let value = call.string("value") ?? ""
      if Self.isSecretKey(key) {
        do {
          try Self.writeSecret(
            key: key, value: value, defaults: defaults, legacyPrefix: prefix,
            secretStore: secretStore)
          call.resolve()
        } catch {
          call.reject("Keychain secret write failed: \(error)", code: "secret-store")
        }
        return
      }
      defaults.set(value, forKey: prefix + key)
      call.resolve()
    case "remove":
      guard let key = call.string("key") else { return call.reject("Must provide a key") }
      if Self.isSecretKey(key) {
        do {
          try Self.removeSecret(
            key: key, defaults: defaults, legacyPrefix: prefix, secretStore: secretStore)
          call.resolve()
        } catch {
          call.reject("Keychain secret delete failed: \(error)", code: "secret-store")
        }
        return
      }
      defaults.removeObject(forKey: prefix + key)
      call.resolve()
    case "keys":
      var result = Set(ownKeys().map { String($0.dropFirst(prefix.count)) })
      if let secretKeys = try? secretStore.listKeys() {
        for key in secretKeys where Self.isSecretKey(key) {
          result.insert(key)
        }
      }
      call.resolve(["keys": result.sorted()])
    case "clear":
      ownKeys().forEach { defaults.removeObject(forKey: $0) }
      if let secretKeys = try? secretStore.listKeys() {
        for key in secretKeys where Self.isSecretKey(key) {
          try? secretStore.remove(key)
        }
      }
      call.resolve()
    case "migrate":
      call.resolve(["migrated": [String](), "existing": [String]()])
    case "removeOld":
      call.resolve()
    default:
      call.unimplemented()
    }
  }

  private func ownKeys() -> [String] {
    defaults.dictionaryRepresentation().keys.filter { prefix.isEmpty || $0.hasPrefix(prefix) }
      .sorted()
  }
}
