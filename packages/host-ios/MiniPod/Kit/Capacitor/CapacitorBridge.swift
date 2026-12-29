import Foundation
import UIKit
import WebKit
/// Wraps a non-`Sendable` reference for hopping between queues (main-thread use only).
final class UncheckedBox<T>: @unchecked Sendable {
  let value: T
  init(_ value: T) { self.value = value }
}

/// Runs `body` on the main actor (synchronously when already on the main thread).
func onMain(_ body: @escaping @MainActor () -> Void) {
  if Thread.isMainThread {
    MainActor.assumeIsolated(body)
  } else {
    DispatchQueue.main.async { body() }
  }
}

/// One JS → native plugin invocation. `resolve` / `reject` may be called from any thread.
public final class CapacitorPluginCall: @unchecked Sendable {
  public let callbackId: String
  public let pluginId: String
  public let methodName: String
  public let options: [String: Any]
  weak var bridge: CapacitorBridge?
  private let lock = NSLock()
  private var completed = false

  init(message: CapacitorCallMessage, bridge: CapacitorBridge?) {
    self.callbackId = message.callbackId
    self.pluginId = message.pluginId
    self.methodName = message.methodName
    self.options = message.options
    self.bridge = bridge
  }

  public func string(_ key: String) -> String? { options[key] as? String }
  public func bool(_ key: String) -> Bool? {
    (options[key] as? NSNumber)?.boolValue ?? (options[key] as? Bool)
  }
  public func double(_ key: String) -> Double? { (options[key] as? NSNumber)?.doubleValue }
  public func int(_ key: String) -> Int? { (options[key] as? NSNumber)?.intValue }

  private func markCompleted() -> Bool {
    lock.lock()
    defer { lock.unlock() }
    if completed { return false }
    completed = true
    return true
  }

  public func resolve(_ data: [String: Any] = [:]) {
    guard markCompleted() else { return }
    let box = UncheckedBox(data)
    onMain { [self] in
      bridge?.sendResult(
        callbackId: callbackId, pluginId: pluginId, methodName: methodName, success: true,
        payload: box.value, save: false)
    }
  }

  public func reject(_ message: String, code: String? = nil) {
    guard markCompleted() else { return }
    var error: [String: Any] = ["message": message]
    if let code { error["code"] = code }
    let box = UncheckedBox(error)
    onMain { [self] in
      bridge?.sendResult(
        callbackId: callbackId, pluginId: pluginId, methodName: methodName, success: false,
        payload: box.value, save: false)
    }
  }

  public func reject(_ error: Error) {
    if let pluginError = error as? CapacitorPluginError {
      reject(pluginError.message, code: pluginError.code)
    } else {
      reject(error.localizedDescription)
    }
  }

  public func unimplemented() {
    reject("\"\(pluginId).\(methodName)()\" is not implemented on ios", code: "UNIMPLEMENTED")
  }

  /// Runs `work` on a background queue and resolves/rejects with its result.
  public func runAsync(
    on queue: DispatchQueue = .global(qos: .userInitiated),
    _ work: @escaping @Sendable () throws -> [String: Any]
  ) {
    queue.async { [self] in
      do { resolve(try work()) } catch { reject(error) }
    }
  }
}

/// Base class for native plugins: listener bookkeeping + method dispatch.
@MainActor
open class CapacitorPlugin: NSObject {
  public let pluginId: String
  public weak var bridge: CapacitorBridge?
  /// eventName → registered `addListener` callback ids.
  public private(set) var listeners: [String: [String]] = [:]

  public init(pluginId: String) {
    self.pluginId = pluginId
    super.init()
  }

  /// Promise method names exposed in `PluginHeaders` (listener methods are added automatically).
  open var promiseMethods: [String] { [] }

  public var header: CapacitorPluginHeader {
    CapacitorPluginHeader(name: pluginId, promiseMethods: promiseMethods)
  }

  /// Called once the plugin is registered on a bridge.
  open func load() {}

  final func dispatch(_ call: CapacitorPluginCall) {
    switch call.methodName {
    case "addListener":
      guard let event = call.string("eventName"), call.callbackId != "-1" else { return }
      listeners[event, default: []].append(call.callbackId)
      listenerAdded(event)
    case "removeListener":
      let target = call.string("callbackId")
      if let event = call.string("eventName") {
        listeners[event]?.removeAll { $0 == target }
      } else {
        for key in listeners.keys { listeners[key]?.removeAll { $0 == target } }
      }
    case "removeAllListeners":
      listeners.removeAll()
      call.resolve()
    case "checkPermissions", "requestPermissions":
      call.resolve(permissions())
    default:
      handle(call)
    }
  }

  open func listenerAdded(_ eventName: String) {}

  /// Forgets every registered `addListener` callback id (e.g. the WebContent process died and the
  /// page reloads: its fresh JS callback ids restart from scratch and must never be confused with
  /// the dead page's ids).
  public func clearListeners() {
    listeners.removeAll()
  }

  open func permissions() -> [String: Any] { [:] }

  /// Plugin-specific methods. Default: UNIMPLEMENTED.
  open func handle(_ call: CapacitorPluginCall) {
    call.unimplemented()
  }

  public func hasListeners(_ eventName: String) -> Bool {
    !(listeners[eventName] ?? []).isEmpty
  }

  /// Emits `data` to every JS listener of `eventName` (callable from any thread).
  nonisolated public func notifyListeners(_ eventName: String, data: [String: Any]) {
    let box = UncheckedBox(data)
    onMain { [weak self] in
      guard let self, let bridge = self.bridge else { return }
      for callbackId in self.listeners[eventName] ?? [] {
        bridge.sendResult(
          callbackId: callbackId, pluginId: self.pluginId, methodName: "addListener", success: true,
          payload: box.value, save: true)
      }
    }
  }
}

/// Swallows `console.*` mirroring from `native-bridge.js` (prints in DEBUG builds).
@MainActor
final class ConsolePlugin: CapacitorPlugin {
  init() { super.init(pluginId: "Console") }
  override var promiseMethods: [String] { ["log"] }
  override func handle(_ call: CapacitorPluginCall) {
    #if DEBUG
      if call.methodName == "log" {
        print("[minipod:web:\(call.string("level") ?? "log")] \(call.string("message") ?? "")")
      }
    #endif
    if call.callbackId != "-1" { call.resolve() }
  }
}

/// The Capacitor 8 iOS bridge: hosts plugins, answers `native-bridge.js` messages and prompts,
/// and configures the `WKWebView` that runs the shared `@minipod/ui` bundle.
@MainActor
public final class CapacitorBridge: NSObject {
  public private(set) var plugins: [String: CapacitorPlugin] = [:]
  private var order: [String] = []
  public weak var webView: WKWebView?
  public weak var viewController: UIViewController?
  public let assets: CapacitorWebAssetResolver
  /// Active UI language synced from Web (`system` | `zh-CN` | `en` | `ja`).
  public var uiLanguage: String = "system"
  /// `UserDefaults` key persisting `uiLanguage` across launches.
  nonisolated public static let uiLanguageDefaultsKey = "minipod.uiLanguage"
  /// Evaluates JS in the page; tests replace it to capture `fromNative` traffic.
  public var evaluateJavaScript: ((String) -> Void)?
  /// Open URL externally (tests override).
  public var openExternalURL: (URL) -> Void = { url in UIApplication.shared.open(url) }

  public init(assets: CapacitorWebAssetResolver) {
    self.assets = assets
    super.init()
    register(ConsolePlugin())
  }

  public func register(_ plugin: CapacitorPlugin) {
    if plugins[plugin.pluginId] == nil { order.append(plugin.pluginId) }
    plugins[plugin.pluginId] = plugin
    plugin.bridge = self
    plugin.load()
  }

  public func plugin<T: CapacitorPlugin>(_ type: T.Type) -> T? {
    plugins.values.first { $0 is T } as? T
  }

  /// Headers for every registered plugin except the internal `Console` sink.
  public var pluginHeaders: [CapacitorPluginHeader] {
    order.filter { $0 != "Console" }.compactMap { plugins[$0]?.header }
  }

  public func nativeBridgeSource() -> String {
    guard let url = assets.nativeBridgeURL(), let js = try? String(contentsOf: url, encoding: .utf8)
    else {
      return "console.error('[minipod] native-bridge.js missing from the app bundle');"
    }
    return js
  }

  public func userScriptSource() -> String {
    CapacitorBridgeScript.userScript(nativeBridgeJS: nativeBridgeSource(), headers: pluginHeaders)
  }

  /// Fresh configuration with the `capacitor` scheme handler, `bridge` message handler and the
  /// document-start Capacitor runtime script.
  public func makeConfiguration(schemeHandler: CapacitorSchemeHandler) -> WKWebViewConfiguration {
    let config = WKWebViewConfiguration()
    config.allowsInlineMediaPlayback = true
    config.mediaTypesRequiringUserActionForPlayback = []
    config.allowsAirPlayForMediaPlayback = true
    config.allowsPictureInPictureMediaPlayback = true
    config.suppressesIncrementalRendering = false
    config.websiteDataStore = .default()
    config.preferences.javaScriptCanOpenWindowsAutomatically = true
    config.defaultWebpagePreferences.allowsContentJavaScript = true
    config.setURLSchemeHandler(schemeHandler, forURLScheme: CapacitorServer.scheme)
    let controller = WKUserContentController()
    controller.add(WeakScriptMessageHandler(self), name: "bridge")
    controller.addUserScript(
      WKUserScript(
        source: userScriptSource(), injectionTime: .atDocumentStart, forMainFrameOnly: true))
    config.userContentController = controller
    return config
  }

  // MARK: - Dispatch

  public func dispatch(_ message: CapacitorCallMessage) {
    let call = CapacitorPluginCall(message: message, bridge: self)
    guard let plugin = plugins[message.pluginId] else {
      if message.callbackId != "-1" {
        call.reject(
          "\"\(message.pluginId)\" plugin is not implemented on ios", code: "UNIMPLEMENTED")
      }
      return
    }
    plugin.dispatch(call)
  }

  func sendResult(
    callbackId: String, pluginId: String, methodName: String, success: Bool, payload: [String: Any],
    save: Bool
  ) {
    guard callbackId != "-1" else { return }
    var result: [String: Any] = [
      "callbackId": callbackId,
      "pluginId": pluginId,
      "methodName": methodName,
      "success": success,
      "save": save,
    ]
    result[success ? "data" : "error"] = payload
    evaluate(CapacitorBridgeScript.fromNativeJS(result))
  }

  public func evaluate(_ js: String) {
    if let evaluateJavaScript {
      evaluateJavaScript(js)
    } else {
      webView?.evaluateJavaScript(js, completionHandler: nil)
    }
  }

  /// Fires a DOM event on `window` (e.g. `appStateChange` style notifications).
  public func triggerWindowEvent(_ name: String, detail: [String: Any] = [:]) {
    let json =
      (try? JSONSerialization.data(withJSONObject: CapacitorBridgeScript.jsonSafe(detail)))
      .flatMap { String(data: $0, encoding: .utf8) } ?? "{}"
    evaluate(
      "window.dispatchEvent(new CustomEvent(\(CapacitorBridgeScript.jsString(name)), { detail: \(json) }));"
    )
  }

  /// Normalizes a Web UI language setting to `"system"`, `"zh-CN"`, `"en"`, or `"ja"`.
  nonisolated public static func normalizedUiLanguage(_ raw: String?) -> String {
    guard let trimmed = raw?.trimmingCharacters(in: .whitespacesAndNewlines), !trimmed.isEmpty
    else { return "system" }
    switch trimmed.lowercased() {
    case "zh-cn", "zh-hans": return "zh-CN"
    case "en": return "en"
    case "ja": return "ja"
    default: return "system"
    }
  }

  /// Resolves localized OK / Cancel button titles for `WKUIDelegate` JS alerts matching the single
  /// active UI language (falling back to English when system language is neither Chinese nor
  /// Japanese).
  nonisolated public static func localizedAlertLabels(
    uiLanguage: String, preferredLanguages: [String] = Locale.preferredLanguages
  ) -> (ok: String, cancel: String) {
    let explicit = normalizedUiLanguage(uiLanguage)
    let resolved: String
    if explicit != "system" {
      resolved = explicit
    } else {
      let sys = (preferredLanguages.first ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        .lowercased()
      if sys.hasPrefix("zh") {
        resolved = "zh-CN"
      } else if sys.hasPrefix("ja") {
        resolved = "ja"
      } else {
        resolved = "en"
      }
    }
    switch resolved {
    case "zh-CN": return (ok: "确定", cancel: "取消")
    case "ja": return (ok: "OK", cancel: "キャンセル")
    default: return (ok: "OK", cancel: "Cancel")
    }
  }

  /// Top-most presented view controller for pickers / mail compose.
  public func presentingViewController() -> UIViewController? {
    var top = viewController ?? webView?.window?.rootViewController
    while let presented = top?.presentedViewController, !presented.isBeingDismissed {
      top = presented
    }
    return top
  }
}

// MARK: - WKScriptMessageHandler

/// Avoids the `WKUserContentController` → handler retain cycle.
final class WeakScriptMessageHandler: NSObject, WKScriptMessageHandler {
  weak var bridge: CapacitorBridge?
  init(_ bridge: CapacitorBridge) { self.bridge = bridge }

  func userContentController(
    _ userContentController: WKUserContentController, didReceive message: WKScriptMessage
  ) {
    let body = UncheckedBox(message.body)
    MainActor.assumeIsolated {
      guard let bridge else { return }
      if let call = CapacitorCallMessage(body: body.value) {
        bridge.dispatch(call)
      } else if let dict = body.value as? [String: Any], (dict["type"] as? String) == "js.error" {
        #if DEBUG
          print("[minipod:web:error] \(dict["error"] ?? "")")
        #endif
      }
    }
  }
}

// MARK: - WKUIDelegate

extension CapacitorBridge: WKUIDelegate {
  public func webView(
    _ webView: WKWebView, runJavaScriptTextInputPanelWithPrompt prompt: String,
    defaultText: String?,
    initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping @MainActor (String?) -> Void
  ) {
    if let answer = CapacitorBridgeScript.promptResponse(for: prompt) {
      completionHandler(answer)
      return
    }
    guard let presenter = presentingViewController() else {
      completionHandler(defaultText)
      return
    }
    let labels = CapacitorBridge.localizedAlertLabels(uiLanguage: uiLanguage)
    let alert = UIAlertController(title: nil, message: prompt, preferredStyle: .alert)
    alert.addTextField { $0.text = defaultText }
    alert.addAction(
      UIAlertAction(title: labels.cancel, style: .cancel) { _ in completionHandler(nil) })
    alert.addAction(
      UIAlertAction(title: labels.ok, style: .default) { [weak alert] _ in
        completionHandler(alert?.textFields?.first?.text ?? "")
      })
    presenter.present(alert, animated: true)
  }

  public func webView(
    _ webView: WKWebView, runJavaScriptAlertPanelWithMessage message: String,
    initiatedByFrame frame: WKFrameInfo,
    completionHandler: @escaping @MainActor () -> Void
  ) {
    guard let presenter = presentingViewController() else {
      completionHandler()
      return
    }
    let labels = CapacitorBridge.localizedAlertLabels(uiLanguage: uiLanguage)
    let alert = UIAlertController(title: nil, message: message, preferredStyle: .alert)
    alert.addAction(UIAlertAction(title: labels.ok, style: .default) { _ in completionHandler() })
    presenter.present(alert, animated: true)
  }

  public func webView(
    _ webView: WKWebView, runJavaScriptConfirmPanelWithMessage message: String,
    initiatedByFrame frame: WKFrameInfo,
    completionHandler: @escaping @MainActor (Bool) -> Void
  ) {
    guard let presenter = presentingViewController() else {
      completionHandler(false)
      return
    }
    let labels = CapacitorBridge.localizedAlertLabels(uiLanguage: uiLanguage)
    let alert = UIAlertController(title: nil, message: message, preferredStyle: .alert)
    alert.addAction(
      UIAlertAction(title: labels.cancel, style: .cancel) { _ in completionHandler(false) })
    alert.addAction(
      UIAlertAction(title: labels.ok, style: .default) { _ in completionHandler(true) })
    presenter.present(alert, animated: true)
  }

  /// `window.open` / `target=_blank`: hand the URL to the system instead of a new WebView.
  public func webView(
    _ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration,
    for navigationAction: WKNavigationAction, windowFeatures: WKWindowFeatures
  ) -> WKWebView? {
    if let url = navigationAction.request.url, url.scheme?.lowercased() != CapacitorServer.scheme {
      openExternalURL(url)
    }
    return nil
  }
}

// MARK: - WKNavigationDelegate

extension CapacitorBridge: WKNavigationDelegate {
  public func webView(
    _ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction,
    decisionHandler: @escaping @MainActor (WKNavigationActionPolicy) -> Void
  ) {
    guard let url = navigationAction.request.url else {
      decisionHandler(.allow)
      return
    }
    let scheme = url.scheme?.lowercased() ?? ""
    let isMainFrame = navigationAction.targetFrame?.isMainFrame ?? true
    if scheme == CapacitorServer.scheme || scheme == "about" || scheme == "blob" || scheme == "data"
    {
      decisionHandler(.allow)
      return
    }
    if isMainFrame || !(scheme == "http" || scheme == "https") {
      // Same as Android's BridgeWebViewClient: external links / magnet: / mailto: leave the app.
      openExternalURL(url)
      decisionHandler(.cancel)
      return
    }
    decisionHandler(.allow)
  }

  public func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
    clearAllPluginListeners()
    webView.reload()
  }

  /// Drops stale listener callback ids on every plugin before the page reloads, so events are never
  /// routed to callback ids of the terminated page (which the reloaded JS may reuse).
  public func clearAllPluginListeners() {
    for plugin in plugins.values { plugin.clearListeners() }
  }

  public func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
    (viewController as? MiniPodWebViewController)?.syncSafeArea(force: true)
  }
}
