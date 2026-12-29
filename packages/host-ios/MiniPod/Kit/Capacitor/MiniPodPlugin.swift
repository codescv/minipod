import AuthenticationServices
import Foundation
import Network
import Security
import UIKit
/// `@CapacitorPlugin(name = "MiniPod")` on iOS: every `MiniPodNativeBridge` method of
/// `packages/host-android/src/plugin-types.ts`, mirroring Android's `MiniPodPlugin.java`
/// (native HTTP with manual redirects, 3-slot download queue, local/document file access,
/// `AVPlayer` media engine, Drive sign-in / Files-app fallback, feedback email, deep links).
@MainActor
public final class MiniPodPlugin: CapacitorPlugin {
  public let files: MiniPodLocalFiles
  public let downloads: MiniPodDownloadQueue
  public private(set) var media: MiniPodMediaEngine!
  public let http: MiniPodNativeHttp
  private let defaults: UserDefaults
  public let secretStore: MiniPodSecretStore
  private let picker: MiniPodDocumentPicker
  private let io = DispatchQueue(
    label: "minipod.plugin.io", qos: .userInitiated, attributes: .concurrent)
  private var pendingLaunch: [String: Any]?
  private let pathMonitor = NWPathMonitor()
  private let online = OnlineFlag()
  private var downloadBackgroundTask: UIBackgroundTaskIdentifier = .invalid
  private var activeDownloadKeys: Set<String> = []
  private var isSendingFeedback = false
  private var authSession: ActiveInteractiveAuth?
  private var inFlightRefreshes: [RefreshKey: InFlightRefresh] = [:]
  private var nextRefreshTaskId: UInt64 = 0
  private var lifecycleGeneration: UInt64 = 0
  private var invalidated = false
  /// HTTP transport for Google OAuth token refresh and authorization-code exchange.
  public var oauthTransport: HTTPTransport
  /// Refresh-token persistence store (Keychain in production, overridable in unit tests).
  public var refreshTokenStore: RefreshTokenStore
  /// Resolves the iOS OAuth client ID (overridable in unit tests).
  public var googleClientIdProvider: @MainActor () -> String = { MiniPodPlugin.googleClientId() }
  /// Reports whether the app is currently foreground `.active` (overridable in unit tests).
  public var isApplicationActive: @MainActor () -> Bool = {
    UIApplication.shared.applicationState == .active
  }
  /// Interactive web-auth session factory (`ASWebAuthenticationSession` in production; overridable
  /// in unit tests to drive callbacks, cancellations, and concurrency without UI).
  public var interactiveAuthSessionFactory: InteractiveAuthSessionFactory
  /// Tests replace this to observe `openExternal` calls.
  public var openURL: (URL) -> Void = { UIApplication.shared.open($0) }
  /// Feedback presenter (tests inject an isolated instance with mock hooks).
  public var feedbackPresenter: VibeFeedbackPresenter = .shared
  /// Diagnostic log ring buffer (tests inject an isolated instance).
  public var diagnosticLog: VibeDiagnosticLog = .shared
  /// Whether `sendFeedbackEmail` collects process `OSLogStore` lines (tests may toggle off).
  public var includeSystemOSLog: Bool = true

  /// Info.plist key holding an iOS OAuth client id for Drive (`*.apps.googleusercontent.com`).
  /// Without it `authGoogleSignIn` falls back to the Files-app picker (like Android's SAF fallback).
  nonisolated public static let googleClientIdInfoKey = "MiniPodGoogleClientID"

  /// The default iOS OAuth 2.0 client id shipped in `Info.plist` as `MiniPodGoogleClientID`; used
  /// when a bundle (e.g. the XCTest runner) has no such key. Installed-app client ids are public
  /// identifiers, not secrets.
  nonisolated public static let defaultGoogleClientId =
    "304560912778-47sbjuva2j3neh5lajk21h55og9256ih.apps.googleusercontent.com"

  /// Resolves the Drive OAuth client id from an Info.plist dictionary: missing key → the shipped
  /// `defaultGoogleClientId`; blank or unexpanded `$(…)` build variable → `""` (unconfigured, so
  /// sign-in falls back to the Files-app picker).
  nonisolated public static func googleClientId(
    infoDictionary: [String: Any]? = Bundle.main.infoDictionary
  ) -> String {
    guard let raw = infoDictionary?[googleClientIdInfoKey] as? String else {
      return defaultGoogleClientId
    }
    let clientId = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    return clientId.isEmpty || clientId.hasPrefix("$(") ? "" : clientId
  }

  /// The OAuth scope string for the Drive scopes JS requested (`drive.appdata` for the
  /// `drive-appdata` provider, `drive.file` for `drive-file`, both space-separated if both were
  /// asked for). Empty `scopes` means `drive.appdata`; any non-Drive scope yields `nil`.
  nonisolated public static func requestedDriveScope(_ scopes: [String]) -> String? {
    if scopes.isEmpty { return GoogleOAuth.scope }
    var requested: Set<String> = []
    for raw in scopes {
      guard let scope = GoogleOAuth.normalizedScope(raw) else { return nil }
      requested.insert(scope)
    }
    return GoogleOAuth.supportedScopes.filter(requested.contains).joined(separator: " ")
  }

  /// Legacy (≤ v0.1.32) Keychain account of the `drive.appdata` refresh token.
  nonisolated public static let legacyRefreshTokenAccount = "google-drive-refresh-token"

  /// Per-scope Keychain account for a Drive refresh token, e.g.
  /// `google-drive-refresh-token.drive.appdata` / `google-drive-refresh-token.drive.file`.
  nonisolated public static func refreshTokenAccount(forScope scope: String) -> String {
    let names = scope.split(separator: " ").map {
      $0.split(separator: "/").last.map(String.init) ?? String($0)
    }
    return "\(legacyRefreshTokenAccount).\(names.joined(separator: "+"))"
  }

  /// Accounts to try (newest first) for `scope`'s refresh token: the per-scope account, plus the
  /// legacy shared account for `drive.appdata` tokens stored by earlier builds.
  nonisolated public static func refreshTokenAccounts(forScope scope: String) -> [String] {
    var accounts = [refreshTokenAccount(forScope: scope)]
    if scope == GoogleOAuth.scope { accounts.append(legacyRefreshTokenAccount) }
    return accounts
  }

  public init(
    dataRoot: URL, documents: MiniPodDocumentStore = .shared,
    downloads: MiniPodDownloadQueue? = nil, defaults: UserDefaults = .standard,
    http: MiniPodNativeHttp = .shared, integratesWithSystem: Bool = true,
    oauthTransport: HTTPTransport = URLSessionTransport(),
    refreshTokenStore: RefreshTokenStore = KeychainRefreshTokenStore(),
    secretStore: MiniPodSecretStore = KeychainMiniPodSecretStore(),
    interactiveAuthSessionFactory: InteractiveAuthSessionFactory? = nil
  ) {
    let files = MiniPodLocalFiles(dataRoot: dataRoot, documents: documents)
    self.files = files
    self.http = http
    self.defaults = defaults
    self.secretStore = secretStore
    self.oauthTransport = oauthTransport
    self.refreshTokenStore = refreshTokenStore
    self.interactiveAuthSessionFactory =
      interactiveAuthSessionFactory ?? Self.makeSystemInteractiveAuthHandle
    self.picker = MiniPodDocumentPicker(documents: documents)
    let relay = EventRelay()
    self.downloads =
      downloads
      ?? MiniPodDownloadQueue(
        resultStoreURL: dataRoot.appendingPathComponent("download-results.json"),
        emit: { event, payload in relay.forward(event, payload) })
    super.init(pluginId: "MiniPod")
    relay.target = self
    let online = self.online
    self.media = MiniPodMediaEngine(
      defaults: defaults,
      emit: { [weak self] event, payload in self?.notifyListeners(event, data: payload) },
      resolveLocalURL: { files.resolve($0) },
      isOnline: { online.value }, integratesWithSystem: integratesWithSystem)
    pathMonitor.pathUpdateHandler = { path in online.value = path.status == .satisfied }
    pathMonitor.start(queue: DispatchQueue(label: "minipod.plugin.network"))
  }

  deinit {
    pathMonitor.cancel()
  }

  /// Tears down the media engine, network monitor, active downloads, and in-flight OAuth work.
  public func invalidate() {
    invalidated = true
    lifecycleGeneration &+= 1
    let refreshes = Array(inFlightRefreshes.values)
    inFlightRefreshes.removeAll()
    for refresh in refreshes {
      refresh.task.cancel()
    }
    if let activeAuth = authSession {
      authSession = nil
      activeAuth.exchangeTask?.cancel()
      let handle = activeAuth.handle
      activeAuth.handle = nil
      handle?.cancel()
      rejectInteractiveAuth(activeAuth, message: "Google Sign-In cancelled", code: "cancelled")
    }
    media.invalidate()
    pathMonitor.cancel()
    downloads.cancelAll()
    endDownloadBackgroundTask()
  }

  public override func load() {
    bridge?.uiLanguage = CapacitorBridge.normalizedUiLanguage(
      defaults.string(forKey: CapacitorBridge.uiLanguageDefaultsKey))
  }

  public override var promiseMethods: [String] {
    [
      "http", "httpToFile", "cancelDownload", "cancelAllDownloads", "getDownloadSnapshot",
      "ackDownloadResults", "deleteLocalFile", "readLocalFileRange",
      "safPick", "safStat", "safRead", "safReadRange", "safWrite", "safListTree",
      "mediaLoad", "mediaSetQueue", "mediaPlay", "mediaPause", "mediaSeekTo", "mediaSetSpeed",
      "mediaSetSleepTimer", "mediaStop", "mediaGetState", "mediaReadJournal", "mediaClearJournal",
      "mediaAckFlush",
      "authStatus", "authGoogleSignIn",
      "secretGet", "secretSet", "secretRemove",
      "openExternal", "sendFeedbackEmail", "setUiLanguage", "getLaunchIntent",
      "downloadAndInstallApk", "installApkFile",
    ]
  }

  public override func handle(_ call: CapacitorPluginCall) {
    let method = call.methodName
    if MiniPodMediaEngine.methods.contains(method) {
      let log = diagnosticLog
      if method == "mediaLoad" {
        let key = call.string("episodeKey") ?? ""
        log.log("PLAYBACK", "mediaLoad key=\(key)")
      }
      media.handle(method: method, options: call.options) { result in
        switch result {
        case .success(let payload): call.resolve(payload)
        case .failure(let error):
          log.log("PLAYBACK", "\(method) failed: \(error.code) \(error.message)")
          call.reject(error.message, code: error.code)
        }
      }
      return
    }
    switch method {
    case "http": performHttp(call)
    case "httpToFile": httpToFile(call)
    case "cancelDownload":
      if let key = call.string("episodeKey") { downloads.cancel(episodeKey: key) }
      call.resolve()
    case "cancelAllDownloads":
      downloads.cancelAll()
      call.resolve()
    case "getDownloadSnapshot":
      let queue = downloads
      call.runAsync(on: io) { queue.snapshot() }
    case "ackDownloadResults":
      let keys = (call.options["episodeKeys"] as? [Any])?.compactMap { $0 as? String } ?? []
      downloads.ack(episodeKeys: keys)
      call.resolve()
    case "deleteLocalFile":
      let files = self.files
      let path = call.string("path") ?? ""
      call.runAsync(on: io) {
        files.deleteLocalFile(path)
        return [:]
      }
    case "readLocalFileRange":
      readLocalRange(call)
    case "safPick": safPick(call)
    case "safStat":
      guard let uri = nonEmpty(call, "uri") else { return }
      let files = self.files
      call.runAsync(on: io) { try files.stat(uri) }
    case "safRead":
      guard let uri = nonEmpty(call, "uri") else { return }
      let files = self.files
      call.runAsync(on: io) { ["base64": try files.read(uri).base64EncodedString()] }
    case "safReadRange":
      safReadRange(call)
    case "safWrite":
      guard let uri = nonEmpty(call, "uri") else { return }
      let files = self.files
      let base64 = call.string("base64") ?? ""
      call.runAsync(on: io) {
        try files.write(uri, data: try CapacitorFilesystem.decodeBase64(base64))
        return [:]
      }
    case "safListTree":
      guard let uri = nonEmpty(call, "treeUri") else { return }
      let files = self.files
      call.runAsync(on: io) { ["entries": try files.listTree(uri)] }
    case "authStatus":
      call.resolve(["available": true])
    case "authGoogleSignIn": authGoogleSignIn(call)
    case "secretGet": secretGet(call)
    case "secretSet": secretSet(call)
    case "secretRemove": secretRemove(call)
    case "openExternal": openExternal(call)
    case "sendFeedbackEmail": sendFeedbackEmail(call)
    case "setUiLanguage":
      let normalized = CapacitorBridge.normalizedUiLanguage(call.string("language"))
      defaults.set(normalized, forKey: CapacitorBridge.uiLanguageDefaultsKey)
      bridge?.uiLanguage = normalized
      call.resolve()
    case "getLaunchIntent":
      var res: [String: Any] = ["hasIntent": pendingLaunch != nil]
      if let pending = pendingLaunch { res.merge(pending) { $1 } }
      pendingLaunch = nil
      call.resolve(res)
    case "downloadAndInstallApk", "installApkFile":
      call.reject(
        "APK installation is Android-only; iOS builds update through the iOS release channel",
        code: "unsupported")
    default:
      call.unimplemented()
    }
  }

  private func nonEmpty(_ call: CapacitorPluginCall, _ key: String) -> String? {
    guard let value = call.string(key), !value.isEmpty else {
      call.reject("\(key) is required", code: "invalid-argument")
      return nil
    }
    return value
  }

  // MARK: - Keychain secrets (`minipod.secret.*`)

  private func secretGet(_ call: CapacitorPluginCall) {
    guard let key = call.string("key"), PreferencesPlugin.isSecretKey(key) else {
      call.reject(
        "Secret key must start with \(PreferencesPlugin.secretKeyPrefix)", code: "invalid-argument")
      return
    }
    do {
      let value = try PreferencesPlugin.readSecret(
        key: key, defaults: defaults, legacyPrefix: "CapacitorStorage.", secretStore: secretStore)
      call.resolve(["value": value ?? NSNull()])
    } catch {
      call.reject("Keychain secret read failed: \(error)", code: "secret-store")
    }
  }

  private func secretSet(_ call: CapacitorPluginCall) {
    guard let key = call.string("key"), PreferencesPlugin.isSecretKey(key) else {
      call.reject(
        "Secret key must start with \(PreferencesPlugin.secretKeyPrefix)", code: "invalid-argument")
      return
    }
    let value = call.string("value") ?? ""
    do {
      try PreferencesPlugin.writeSecret(
        key: key, value: value, defaults: defaults, legacyPrefix: "CapacitorStorage.",
        secretStore: secretStore)
      call.resolve()
    } catch {
      call.reject("Keychain secret write failed: \(error)", code: "secret-store")
    }
  }

  private func secretRemove(_ call: CapacitorPluginCall) {
    guard let key = call.string("key"), PreferencesPlugin.isSecretKey(key) else {
      call.reject(
        "Secret key must start with \(PreferencesPlugin.secretKeyPrefix)", code: "invalid-argument")
      return
    }
    do {
      try PreferencesPlugin.removeSecret(
        key: key, defaults: defaults, legacyPrefix: "CapacitorStorage.", secretStore: secretStore)
      call.resolve()
    } catch {
      call.reject("Keychain secret delete failed: \(error)", code: "secret-store")
    }
  }

  // MARK: - HTTP

  private func performHttp(_ call: CapacitorPluginCall) {
    let options = UncheckedBox(call.options)
    let http = self.http
    let log = self.diagnosticLog
    Task.detached {
      do {
        call.resolve(try await http.perform(options.value))
      } catch {
        log.log("HTTP", "request failed: \(error.localizedDescription)")
        call.reject(error)
      }
    }
  }

  // MARK: - Downloads

  private func httpToFile(_ call: CapacitorPluginCall) {
    guard let key = call.string("episodeKey"), let rawURL = call.string("url"),
      let destPath = call.string("destPath")
    else {
      call.reject("episodeKey, url, and destPath are required", code: "invalid-argument")
      return
    }
    let log = diagnosticLog
    let completion: MiniPodDownloadQueue.Completion = { result in
      switch result {
      case .success(let payload): call.resolve(payload)
      case .failure(let error):
        log.log("DOWNLOAD", "failed key=\(key): \(error.code) \(error.message)")
        call.reject(error.message, code: error.code)
      }
    }
    if call.bool("attachOnly") ?? false {
      downloads.attach(episodeKey: key, completion: completion)
      return
    }
    let destination: URL
    do {
      destination = try files.downloadDestination(destPath)
    } catch {
      call.reject(error)
      return
    }
    guard var components = URLComponents(string: rawURL.trimmingCharacters(in: .whitespaces)),
      let scheme = components.scheme?.lowercased(), scheme == "http" || scheme == "https"
    else {
      call.reject("Invalid HTTP URL: \(rawURL)", code: "invalid-url")
      return
    }
    var authUser: String?
    var authPass = ""
    if let user = components.user, !user.isEmpty {
      authUser = user.removingPercentEncoding ?? user
      authPass = (components.password ?? "").removingPercentEncoding ?? ""
      components.user = nil
      components.password = nil
    }
    if let auth = call.options["auth"] as? [String: Any], let user = auth["username"] as? String {
      authUser = user
      authPass = (auth["password"] as? String) ?? ""
    }
    guard let url = components.url else {
      call.reject("Invalid HTTP URL: \(rawURL)", code: "invalid-url")
      return
    }
    var headers: [String: String] = [:]
    for (k, v) in (call.options["headers"] as? [String: Any]) ?? [:] {
      if let s = v as? String { headers[k] = s }
    }
    let spec = MiniPodDownloadQueue.Spec(
      episodeKey: key, url: url, destination: destination, headers: headers, authUser: authUser,
      authPassword: authPass, title: call.string("title"),
      enclosureSize: (call.options["enclosureSize"] as? NSNumber)?.int64Value ?? -1,
      resumeFrom: (call.options["resumeFrom"] as? NSNumber)?.int64Value)
    log.log("DOWNLOAD", "enqueue key=\(key)")
    downloads.enqueue(spec, completion: completion)
  }

  /// Relays queue events to JS and keeps a background-task assertion while downloads run (the
  /// iOS counterpart of Android's `dataSync` foreground service).
  fileprivate func downloadEvent(_ event: String, _ payload: [String: Any]) {
    notifyListeners(event, data: payload)
    guard event == "download-state", let key = payload["episodeKey"] as? String else { return }
    let state = (payload["state"] as? String) ?? ""
    if state == "QUEUED" || state == "RUNNING" {
      activeDownloadKeys.insert(key)
    } else {
      activeDownloadKeys.remove(key)
    }
    updateDownloadBackgroundTask()
  }

  private func updateDownloadBackgroundTask() {
    if !activeDownloadKeys.isEmpty, downloadBackgroundTask == .invalid {
      downloadBackgroundTask = UIApplication.shared.beginBackgroundTask(
        withName: "MiniPod downloads"
      ) { [weak self] in
        MainActor.assumeIsolated { self?.endDownloadBackgroundTask() }
      }
    } else if activeDownloadKeys.isEmpty {
      endDownloadBackgroundTask()
    }
  }

  private func endDownloadBackgroundTask() {
    guard downloadBackgroundTask != .invalid else { return }
    UIApplication.shared.endBackgroundTask(downloadBackgroundTask)
    downloadBackgroundTask = .invalid
  }

  // MARK: - Local files / SAF

  private func readLocalRange(_ call: CapacitorPluginCall) {
    guard let path = call.string("path"), !path.isEmpty else {
      call.reject("Invalid path or length", code: "invalid-argument")
      return
    }
    let start = (call.options["start"] as? NSNumber)?.int64Value ?? 0
    let length = (call.options["length"] as? NSNumber)?.intValue ?? 262_144
    let files = self.files
    call.runAsync(on: io) {
      ["base64": try files.readRange(path, start: start, length: length).base64EncodedString()]
    }
  }

  private func safReadRange(_ call: CapacitorPluginCall) {
    guard let uri = call.string("uri"), !uri.isEmpty else {
      call.reject("Invalid SAF readRange arguments", code: "invalid-argument")
      return
    }
    let start = (call.options["start"] as? NSNumber)?.int64Value ?? 0
    let length = (call.options["length"] as? NSNumber)?.intValue ?? 262_144
    let files = self.files
    call.runAsync(on: io) {
      ["base64": try files.safReadRange(uri, start: start, length: length).base64EncodedString()]
    }
  }

  private func safPick(_ call: CapacitorPluginCall) {
    let mode = MiniPodDocumentPicker.Mode(rawValue: call.string("mode") ?? "open") ?? .open
    picker.present(
      mode: mode, mime: call.string("mime"),
      suggestedName: call.string("suggestedName") ?? "minipod-sync-v1.json",
      from: bridge?.presentingViewController()
    ) { picked in
      guard let picked else {
        call.resolve(["cancelled": true])
        return
      }
      call.resolve(["cancelled": false, "uri": picked.uri, "displayName": picked.displayName])
    }
  }

  // MARK: - Google Drive sign-in

  private struct RefreshKey: Hashable {
    let clientId: String
    let scope: String
  }

  private struct InFlightRefresh {
    let id: UInt64
    let lifecycleGeneration: UInt64
    let task: Task<GoogleOAuth.Tokens, Error>
  }

  @MainActor
  private final class ActiveInteractiveAuth {
    let key: RefreshKey
    let generation: UInt64
    var handle: InteractiveAuthHandle?
    var exchangeTask: Task<Void, Never>?
    var waiters: [CapacitorPluginCall]
    var finished = false

    init(key: RefreshKey, generation: UInt64, initialCall: CapacitorPluginCall) {
      self.key = key
      self.generation = generation
      self.waiters = [initialCall]
    }
  }

  private func isGenerationActive(_ generation: UInt64) -> Bool {
    !invalidated && lifecycleGeneration == generation
  }

  private func authGoogleSignIn(_ call: CapacitorPluginCall) {
    guard !invalidated else {
      call.reject("Google Sign-In cancelled", code: "cancelled")
      return
    }
    let clientId = googleClientIdProvider()
    guard !clientId.isEmpty, !clientId.hasPrefix("$(") else {
      // No iOS OAuth client configured: Android-style Files-app (SAF) fallback.
      driveFilePickerFallback(call)
      return
    }
    let scopes = (call.options["scopes"] as? [Any])?.compactMap { $0 as? String } ?? []
    guard let requestedScope = Self.requestedDriveScope(scopes) else {
      call.reject(
        "Unsupported Google scopes: \(scopes.joined(separator: " ")) (expected drive.appdata or "
          + "drive.file)", code: "unsupported")
      return
    }
    let interactive = call.bool("interactive")
    let accounts = Self.refreshTokenAccounts(forScope: requestedScope)
    guard let (account, refresh) = storedRefreshToken(accounts) else {
      if interactive == false {
        call.reject("Google Drive authorization required", code: "sync-auth")
        return
      }
      interactiveOAuth(call, clientId: clientId, scope: requestedScope)
      return
    }
    let (gen, refreshTask) = coalescedRefresh(
      clientId: clientId, scope: requestedScope, accounts: accounts,
      sourceAccount: account, refreshToken: refresh)
    Task { @MainActor [weak self] in
      do {
        let tokens = try await refreshTask.value
        guard let self, self.isGenerationActive(gen) else {
          call.reject("Google Sign-In cancelled", code: "cancelled")
          return
        }
        call.resolve(Self.tokenPayload(tokens))
      } catch {
        guard let self, self.isGenerationActive(gen) else {
          call.reject("Google Sign-In cancelled", code: "cancelled")
          return
        }
        if error is CancellationError {
          call.reject("Google Sign-In cancelled", code: "cancelled")
          return
        }
        if GoogleOAuth.isTransientNetworkError(error) {
          let classified = GoogleOAuth.classifyTransportError(error)
          let msg =
            (classified as? MiniPodError)?.message
            ?? "Google OAuth network error: \(error.localizedDescription)"
          self.diagnosticLog.log("SYNC", "OAuth refresh transient failure: \(msg)")
          call.reject(msg, code: "network")
          return
        }
        if GoogleOAuth.isRevocationError(error) {
          let msg = (error as? MiniPodError)?.message ?? error.localizedDescription
          self.diagnosticLog.log("SYNC", "OAuth refresh revoked: \(msg)")
          if interactive == true && self.isApplicationActive() {
            self.interactiveOAuth(call, clientId: clientId, scope: requestedScope)
          } else {
            call.reject(msg, code: "sync-auth")
          }
          return
        }
        let msg =
          (error as? MiniPodError)?.message
          ?? "Google OAuth refresh failed: \(error.localizedDescription)"
        self.diagnosticLog.log("SYNC", "OAuth refresh failed: \(msg)")
        call.reject(msg, code: "sync-auth")
      }
    }
  }

  /// Coalesces concurrent refreshes for the same `(clientId, scope)` into one in-flight Task,
  /// persisting rotated tokens or deleting permanently revoked accounts once while fenced by
  /// `lifecycleGeneration`.
  private func coalescedRefresh(
    clientId: String,
    scope: String,
    accounts: [String],
    sourceAccount: String,
    refreshToken: String
  ) -> (generation: UInt64, task: Task<GoogleOAuth.Tokens, Error>) {
    let key = RefreshKey(clientId: clientId, scope: scope)
    if let existing = inFlightRefreshes[key], existing.lifecycleGeneration == lifecycleGeneration {
      return (existing.lifecycleGeneration, existing.task)
    }
    let gen = lifecycleGeneration
    nextRefreshTaskId &+= 1
    let taskId = nextRefreshTaskId
    let transport = oauthTransport
    let task = Task<GoogleOAuth.Tokens, Error> { @MainActor [weak self] in
      defer {
        if let self, self.inFlightRefreshes[key]?.id == taskId {
          self.inFlightRefreshes.removeValue(forKey: key)
        }
      }
      guard self?.isGenerationActive(gen) == true else {
        throw CancellationError()
      }
      do {
        let tokens = try await GoogleOAuth.refresh(
          refreshToken: refreshToken, clientId: clientId, transport: transport)
        guard let self, self.isGenerationActive(gen) else {
          throw CancellationError()
        }
        self.persistRefreshedToken(
          tokens: tokens, originalRefreshToken: refreshToken, sourceAccount: sourceAccount,
          accounts: accounts)
        return tokens
      } catch {
        guard let self, self.isGenerationActive(gen) else {
          throw CancellationError()
        }
        if GoogleOAuth.isRevocationError(error) {
          accounts.forEach { self.refreshTokenStore.delete($0) }
        }
        throw error
      }
    }
    inFlightRefreshes[key] = InFlightRefresh(id: taskId, lifecycleGeneration: gen, task: task)
    return (gen, task)
  }

  private func persistRefreshedToken(
    tokens: GoogleOAuth.Tokens,
    originalRefreshToken: String,
    sourceAccount: String,
    accounts: [String]
  ) {
    guard let primaryAccount = accounts.first else { return }
    let rotated = tokens.refreshToken?.trimmingCharacters(in: .whitespacesAndNewlines)
    if let rotated, !rotated.isEmpty {
      refreshTokenStore.write(rotated, account: primaryAccount)
      if sourceAccount != primaryAccount {
        refreshTokenStore.delete(sourceAccount)
      }
    } else if sourceAccount != primaryAccount {
      // Migrate the legacy shared `drive.appdata` token to its per-scope account and prune legacy.
      refreshTokenStore.write(originalRefreshToken, account: primaryAccount)
      refreshTokenStore.delete(sourceAccount)
    }
  }

  /// First stored refresh token among `accounts`, with the account it was found under.
  private func storedRefreshToken(_ accounts: [String]) -> (String, String)? {
    for account in accounts {
      if let token = refreshTokenStore.read(account) { return (account, token) }
    }
    return nil
  }

  static func tokenPayload(_ tokens: GoogleOAuth.Tokens) -> [String: Any] {
    [
      "supported": true,
      "accessToken": tokens.accessToken,
      "expiresAt": Int64(tokens.expiresAt.timeIntervalSince1970 * 1000),
    ]
  }

  private func interactiveOAuth(_ call: CapacitorPluginCall, clientId: String, scope: String) {
    guard !invalidated else {
      call.reject("Google Sign-In cancelled", code: "cancelled")
      return
    }
    let key = RefreshKey(clientId: clientId, scope: scope)
    if let existing = authSession {
      if existing.key == key {
        existing.waiters.append(call)
      } else {
        call.reject("Google Sign-In is already in progress", code: "busy")
      }
      return
    }
    let verifier = GoogleOAuth.makeCodeVerifier()
    let state = UUID().uuidString
    let url: URL
    do {
      url = try GoogleOAuth.authorizationURL(
        clientId: clientId, verifier: verifier, state: state, scope: scope)
    } catch {
      call.reject("Google Sign-In failed: \(error.localizedDescription)", code: "sync-auth")
      return
    }
    let active = ActiveInteractiveAuth(
      key: key, generation: lifecycleGeneration, initialCall: call)
    authSession = active
    let handle = interactiveAuthSessionFactory(
      url, GoogleOAuth.redirectScheme(clientId: clientId), bridge?.webView?.window
    ) { [weak self] callback, error in
      Task { @MainActor in
        self?.finishInteractiveAuth(
          active, callback: callback, error: error, verifier: verifier, state: state,
          clientId: clientId, scope: scope)
      }
    }
    active.handle = handle
    if !handle.start() {
      if authSession === active { authSession = nil }
      active.handle = nil
      rejectInteractiveAuth(
        active,
        message: "Google Sign-In failed: could not start the authentication session",
        code: "sync-auth")
    }
  }

  private func finishInteractiveAuth(
    _ active: ActiveInteractiveAuth,
    callback: URL?,
    error: Error?,
    verifier: String,
    state: String,
    clientId: String,
    scope: String
  ) {
    guard !active.finished else { return }
    active.handle = nil
    guard isGenerationActive(active.generation) else {
      if authSession === active { authSession = nil }
      rejectInteractiveAuth(active, message: "Google Sign-In cancelled", code: "cancelled")
      return
    }
    if let error {
      if authSession === active { authSession = nil }
      if (error as NSError).code == ASWebAuthenticationSessionError.canceledLogin.rawValue {
        rejectInteractiveAuth(active, message: "Google Sign-In cancelled", code: "cancelled")
      } else {
        // A configured client id means real OAuth: surface the failure instead of silently
        // switching the user to the Files-app picker.
        rejectInteractiveAuth(
          active, message: "Google Sign-In failed: \(error.localizedDescription)", code: "sync-auth"
        )
      }
      return
    }
    let items =
      callback.flatMap {
        URLComponents(url: $0, resolvingAgainstBaseURL: false)?.queryItems
      } ?? []
    guard items.first(where: { $0.name == "state" })?.value == state,
      let code = items.first(where: { $0.name == "code" })?.value
    else {
      if authSession === active { authSession = nil }
      rejectInteractiveAuth(active, message: "Google Sign-In failed", code: "sync-auth")
      return
    }
    let transport = oauthTransport
    active.exchangeTask = Task { @MainActor [weak self] in
      do {
        let tokens = try await GoogleOAuth.exchange(
          code: code, verifier: verifier, clientId: clientId, transport: transport)
        guard let self, self.isGenerationActive(active.generation), !active.finished else {
          return
        }
        if let refresh = tokens.refreshToken?.trimmingCharacters(in: .whitespacesAndNewlines),
          !refresh.isEmpty
        {
          let accounts = Self.refreshTokenAccounts(forScope: scope)
          if let primary = accounts.first {
            self.refreshTokenStore.write(refresh, account: primary)
            for legacy in accounts.dropFirst() {
              self.refreshTokenStore.delete(legacy)
            }
          }
        }
        if self.authSession === active { self.authSession = nil }
        self.resolveInteractiveAuth(active, payload: Self.tokenPayload(tokens))
      } catch {
        guard let self, self.isGenerationActive(active.generation), !active.finished else {
          return
        }
        if self.authSession === active { self.authSession = nil }
        if error is CancellationError {
          self.rejectInteractiveAuth(
            active, message: "Google Sign-In cancelled", code: "cancelled")
        } else if GoogleOAuth.isTransientNetworkError(error) {
          let classified = GoogleOAuth.classifyTransportError(error)
          let msg =
            (classified as? MiniPodError)?.message
            ?? "Google OAuth network error: \(error.localizedDescription)"
          self.diagnosticLog.log("SYNC", "OAuth token exchange transient failure: \(msg)")
          self.rejectInteractiveAuth(active, message: msg, code: "network")
        } else {
          let msg =
            (error as? MiniPodError)?.message ?? "Failed to obtain Google OAuth token: \(error)"
          self.diagnosticLog.log("SYNC", "OAuth token exchange failed: \(msg)")
          self.rejectInteractiveAuth(active, message: msg, code: "sync-auth")
        }
      }
    }
  }

  private func resolveInteractiveAuth(_ active: ActiveInteractiveAuth, payload: [String: Any]) {
    guard !active.finished else { return }
    active.finished = true
    let waiters = active.waiters
    active.waiters.removeAll()
    for waiter in waiters { waiter.resolve(payload) }
  }

  private func rejectInteractiveAuth(
    _ active: ActiveInteractiveAuth, message: String, code: String
  ) {
    guard !active.finished else { return }
    active.finished = true
    let waiters = active.waiters
    active.waiters.removeAll()
    for waiter in waiters { waiter.reject(message, code: code) }
  }

  private static func makeSystemInteractiveAuthHandle(
    url: URL,
    callbackURLScheme: String,
    anchor: UIWindow?,
    completion: @escaping @Sendable (URL?, Error?) -> Void
  ) -> InteractiveAuthHandle {
    let session = makeASWebAuthenticationSession(
      url: url, callbackURLScheme: callbackURLScheme, completion: completion)
    let presenter = AuthPresentationProvider(anchor: anchor)
    session.presentationContextProvider = presenter
    return InteractiveAuthHandle(
      start: {
        _ = presenter
        return session.start()
      },
      cancel: {
        session.cancel()
      })
  }

  /// Constructed outside `@MainActor` isolation so Swift concurrency never infers a main-actor
  /// completion handler for an `ASWebAuthenticationSession` callback that may fire off-main.
  nonisolated private static func makeASWebAuthenticationSession(
    url: URL,
    callbackURLScheme: String,
    completion: @escaping @Sendable (URL?, Error?) -> Void
  ) -> ASWebAuthenticationSession {
    ASWebAuthenticationSession(
      url: url, callbackURLScheme: callbackURLScheme, completionHandler: completion)
  }

  /// Android `launchGoogleDriveSafFallback`: pick / create `minipod-sync-v1.json` in the Files app
  /// (Google Drive, iCloud Drive, …) and sync through it as a document.
  private func driveFilePickerFallback(_ call: CapacitorPluginCall) {
    let isOpen = (call.string("safMode") ?? "create").lowercased() == "open"
    picker.present(
      mode: isOpen ? .open : .create, mime: "application/json",
      suggestedName: "minipod-sync-v1.json", from: bridge?.presentingViewController()
    ) { picked in
      guard let picked else {
        call.reject("Google Drive file selection cancelled", code: "cancelled")
        return
      }
      call.resolve(["supported": true, "safUri": picked.uri, "displayName": picked.displayName])
    }
  }

  // MARK: - External apps

  private func openExternal(_ call: CapacitorPluginCall) {
    guard let raw = call.string("url")?.trimmingCharacters(in: .whitespacesAndNewlines),
      !raw.isEmpty
    else {
      call.reject("Missing URL", code: "invalid-url")
      return
    }
    guard
      let url = URL(string: raw)
        ?? raw.addingPercentEncoding(withAllowedCharacters: .urlFragmentAllowed).flatMap(
          URL.init(string:)),
      url.scheme != nil
    else {
      call.reject("Failed to open external URL: \(raw)", code: "invalid-url")
      return
    }
    openURL(url)
    call.resolve()
  }

  /// `mailto:` URL used when Mail is not configured (attachments cannot ride along).
  nonisolated public static func mailtoURL(to: String, subject: String, body: String) -> URL? {
    var allowed = CharacterSet.urlQueryAllowed
    allowed.remove(charactersIn: "&=+?#")
    let s = subject.addingPercentEncoding(withAllowedCharacters: allowed) ?? ""
    let b = body.addingPercentEncoding(withAllowedCharacters: allowed) ?? ""
    let recipient = to.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? to
    return URL(string: "mailto:\(recipient)?subject=\(s)&body=\(b)")
  }

  /// Attachment file name with an extension matching its MIME type (`FeedbackAttachmentNames`).
  nonisolated public static func attachmentName(_ name: String?, mime: String?) -> String {
    let m = (mime ?? "image/png").lowercased()
    let ext: String
    switch m {
    case "image/jpeg", "image/jpg": ext = "jpg"
    case "image/webp": ext = "webp"
    case "image/gif": ext = "gif"
    case "image/heic": ext = "heic"
    case "text/plain": ext = "txt"
    default: ext = m.hasPrefix("image/") ? String(m.dropFirst(6)) : "png"
    }
    var base = (name ?? "").components(separatedBy: CharacterSet(charactersIn: "/\\:")).last ?? ""
    base = base.trimmingCharacters(in: .whitespacesAndNewlines)
    if base.isEmpty { base = "feedback-screenshot" }
    let lower = base.lowercased()
    if lower.hasSuffix("." + ext) || (ext == "jpg" && lower.hasSuffix(".jpeg")) { return base }
    if let dot = base.lastIndex(of: "."), dot != base.startIndex { base = String(base[..<dot]) }
    return base + "." + ext
  }

  private func sendFeedbackEmail(_ call: CapacitorPluginCall) {
    let to = VibeFeedbackPresenter.normalizeEmail(call.string("to") ?? "")
    let subject = call.string("subject") ?? ""
    let body = call.string("body") ?? ""
    let includeLogs = call.bool("includeLogs") ?? false
    let webLogText = call.string("webLogText")
    let attachmentB64 = call.string("attachmentBase64")?.trimmingCharacters(
      in: .whitespacesAndNewlines)
    let attachmentNameArg = call.string("attachmentName")
    let attachmentMimeArg = call.string("attachmentMimeType") ?? "image/png"
    var imageAttachment: VibeFeedbackAttachment?
    if let attachmentB64, !attachmentB64.isEmpty {
      do {
        let data = try CapacitorFilesystem.decodeBase64(attachmentB64)
        imageAttachment = VibeFeedbackAttachment(
          data: data,
          mimeType: attachmentMimeArg,
          fileName: MiniPodPlugin.attachmentName(attachmentNameArg, mime: attachmentMimeArg)
        )
      } catch {
        call.reject("Invalid feedback attachment: \(error)", code: "invalid-attachment")
        return
      }
    }

    guard !isSendingFeedback else {
      call.reject("Feedback composer is already open", code: "busy")
      return
    }
    isSendingFeedback = true

    let presenter = feedbackPresenter
    let log = diagnosticLog
    let includeOSLog = includeSystemOSLog
    let info = AppPlugin.info()
    let appVersion = (info["version"] as? String) ?? AppPlugin.fallbackVersion
    let appBuild = (info["build"] as? String) ?? AppPlugin.fallbackBuild
    let isOnline = online.value
    let downloadCount = activeDownloadKeys.count

    Task { @MainActor [weak self] in
      defer { self?.isSendingFeedback = false }
      var attachments: [VibeFeedbackAttachment] = []
      if let imageAttachment {
        attachments.append(imageAttachment)
      }
      if includeLogs {
        var extraSections: [VibeDiagnosticExtraSection] = []
        if let webLogText, !webLogText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
          let cappedWebLog = VibeDiagnosticLog.truncateNewestPreserving(
            webLogText, maxBytes: 64 * 1024)
          extraSections.append(
            VibeDiagnosticExtraSection(
              title: "WEB / JS RING BUFFER — last 10m",
              content: cappedWebLog
            ))
        }
        let context = VibeDiagnosticExportContext(
          appName: "MiniPod",
          appSlug: "minipod",
          projectAlias: "minipod",
          appVersion: appVersion,
          appBuild: appBuild,
          subject: subject,
          userDescription: body,
          stateLines: [
            "online=\(isOnline)",
            "activeDownloads=\(downloadCount)",
          ],
          extraSections: extraSections
        )
        let logText = await log.exportRecentLogAsync(
          context: context,
          includeOSLog: includeOSLog
        )
        let logFileName = VibeDiagnosticLog.makeLogFileName(appSlug: "minipod")
        attachments.append(
          VibeFeedbackAttachment(
            data: Data(logText.utf8),
            mimeType: "text/plain",
            fileName: logFileName
          ))
      }

      let payload = VibeFeedbackPayload(
        recipient: to,
        projectAlias: "minipod",
        subject: subject,
        body: body,
        attachments: attachments
      )
      let rootVC = self?.bridge?.presentingViewController()
      let result = await presenter.present(payload, from: rootVC)
      log.log("FEEDBACK", "dispatch result=\(result) attachments=\(attachments.count)")

      switch result {
      case .mailSent, .mailSavedDraft:
        call.resolve(["ok": true, "mode": "email"])
      case .mailCancelled:
        call.resolve(["ok": false, "mode": "cancelled"])
      case .mailFailed(let msg):
        call.reject(msg ?? "Failed to send feedback email", code: "mail-failed")
      case .sharedViaActivitySheet(let copiedRecipient):
        call.resolve(["ok": true, "mode": "share", "copiedRecipient": copiedRecipient])
      case .openedGmailCompose, .openedMailto:
        call.resolve(["ok": true, "mode": "mailto"])
      case .noEmailAppAvailable:
        call.reject("No email application available", code: "unsupported")
      case .invalidRecipient:
        call.reject("Invalid feedback recipient email", code: "invalid-argument")
      }
    }
  }

  // MARK: - Deep links

  /// `application(_:open:)` / cold-launch URL → `deep-link` (or `getLaunchIntent` when the web
  /// layer has not subscribed yet). Files (OPML) are bookmarked and passed as `minipod-saf://`.
  public func handleOpenURL(_ url: URL) {
    // `ASWebAuthenticationSession` owns the OAuth redirect; never route it as a podcast link.
    if url.scheme?.lowercased().hasPrefix("com.googleusercontent.apps.") == true { return }
    diagnosticLog.log("SYNC", "openURL scheme=\(url.scheme ?? "file") isFile=\(url.isFileURL)")
    var payload: [String: Any] = ["action": "view"]
    if url.isFileURL {
      payload["uri"] = files.documents.register(url, isDirectory: false)
      let ext = url.pathExtension.lowercased()
      payload["mimeType"] = ext == "opml" ? "text/x-opml" : CapacitorMIME.type(forPath: url.path)
    } else {
      payload["uri"] = url.absoluteString
    }
    if hasListeners("deep-link") {
      notifyListeners("deep-link", data: payload)
    } else {
      pendingLaunch = payload
    }
  }

  /// Shared text (`action: 'send'`), e.g. from a share sheet / pasteboard handoff.
  public func handleSharedText(_ text: String) {
    let payload: [String: Any] = ["action": "send", "text": text, "mimeType": "text/plain"]
    if hasListeners("deep-link") {
      notifyListeners("deep-link", data: payload)
    } else {
      pendingLaunch = payload
    }
  }
}

// MARK: - Helpers

/// Forwards download-queue events (any thread) to the plugin on the main actor.
private final class EventRelay: @unchecked Sendable {
  weak var target: MiniPodPlugin?
  func forward(_ event: String, _ payload: [String: Any]) {
    let box = UncheckedBox(payload)
    DispatchQueue.main.async { [weak self] in
      MainActor.assumeIsolated { self?.target?.downloadEvent(event, box.value) }
    }
  }
}

private final class OnlineFlag: @unchecked Sendable {
  private let lock = NSLock()
  private var _value = true
  var value: Bool {
    get {
      lock.lock()
      defer { lock.unlock() }
      return _value
    }
    set {
      lock.lock()
      _value = newValue
      lock.unlock()
    }
  }
}

private final class AuthPresentationProvider: NSObject,
  ASWebAuthenticationPresentationContextProviding
{
  let anchor: UIWindow?
  init(anchor: UIWindow?) { self.anchor = anchor }
  func presentationAnchor(for session: ASWebAuthenticationSession) -> ASPresentationAnchor {
    if let anchor { return anchor }
    return MainActor.assumeIsolated {
      UIApplication.shared.connectedScenes.compactMap { ($0 as? UIWindowScene)?.keyWindow }.first
        ?? ASPresentationAnchor()
    }
  }
}

/// Handle for an active interactive OAuth flow (`ASWebAuthenticationSession` in production;
/// deterministic stub in tests).
@MainActor
public final class InteractiveAuthHandle {
  private let onStart: () -> Bool
  private let onCancel: () -> Void

  public init(start: @escaping () -> Bool, cancel: @escaping () -> Void) {
    self.onStart = start
    self.onCancel = cancel
  }

  @discardableResult
  public func start() -> Bool { onStart() }

  public func cancel() { onCancel() }
}

/// Factory creating an interactive OAuth web session (`ASWebAuthenticationSession` in production).
public typealias InteractiveAuthSessionFactory =
  @MainActor (
    _ url: URL,
    _ callbackURLScheme: String,
    _ anchor: UIWindow?,
    _ completion: @escaping @Sendable (URL?, Error?) -> Void
  ) -> InteractiveAuthHandle

/// Persistence seam for OAuth refresh tokens (`KeychainStore` in production, in-memory double in
/// unit tests).
public protocol RefreshTokenStore: Sendable {
  func read(_ account: String) -> String?
  func write(_ value: String, account: String)
  func delete(_ account: String)
}

public struct KeychainRefreshTokenStore: RefreshTokenStore {
  public init() {}

  public func read(_ account: String) -> String? {
    KeychainStore.read(account)
  }

  public func write(_ value: String, account: String) {
    KeychainStore.write(value, account: account)
  }

  public func delete(_ account: String) {
    KeychainStore.delete(account)
  }
}

/// Minimal generic-password Keychain wrapper for Drive refresh tokens. When Keychain access
/// fails (`SecItemAdd` / `SecItemCopyMatching` errors, e.g. missing entitlements on some
/// sideloaded or simulator builds) the token is kept in `UserDefaults` so sign-in survives
/// relaunches instead of prompting every sync.
public enum KeychainStore {
  public static let service =
    "\(Bundle.main.bundleIdentifier ?? "dev.minipod.app").auth"

  public static func fallbackKey(_ account: String) -> String {
    "\(service).\(account)"
  }

  public static func read(_ account: String, defaults: UserDefaults = .standard)
    -> String?
  {
    let query: [String: Any] = [
      kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: service,
      kSecAttrAccount as String: account, kSecReturnData as String: true,
      kSecMatchLimit as String: kSecMatchLimitOne,
    ]
    var out: CFTypeRef?
    if SecItemCopyMatching(query as CFDictionary, &out) == errSecSuccess, let data = out as? Data,
      let value = String(data: data, encoding: .utf8)
    {
      return value
    }
    return defaults.string(forKey: fallbackKey(account))
  }

  public static func write(
    _ value: String, account: String, defaults: UserDefaults = .standard
  ) {
    deleteKeychainItem(account)
    let item: [String: Any] = [
      kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: service,
      kSecAttrAccount as String: account, kSecValueData as String: Data(value.utf8),
      kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly,
    ]
    if SecItemAdd(item as CFDictionary, nil) == errSecSuccess {
      defaults.removeObject(forKey: fallbackKey(account))
    } else {
      defaults.set(value, forKey: fallbackKey(account))
    }
  }

  public static func delete(_ account: String) {
    delete(account, defaults: .standard)
  }

  public static func delete(_ account: String, defaults: UserDefaults) {
    deleteKeychainItem(account)
    defaults.removeObject(forKey: fallbackKey(account))
  }

  private static func deleteKeychainItem(_ account: String) {
    let query: [String: Any] = [
      kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: service,
      kSecAttrAccount as String: account,
    ]
    SecItemDelete(query as CFDictionary)
  }
}
