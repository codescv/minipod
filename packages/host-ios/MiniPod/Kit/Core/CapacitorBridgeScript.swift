import Foundation

/// One `window.Capacitor.PluginHeaders` entry (same shape as Android's `JSExport`).
public struct CapacitorPluginHeader: Equatable, Sendable {
  public struct Method: Equatable, Sendable {
    public let name: String
    /// `"promise"` for promise methods; `nil` for callback methods such as `addListener`, so
    /// `@capacitor/core` uses `nativeCallback` and receives the synchronous `callbackId`.
    public let rtype: String?

    public init(_ name: String, rtype: String? = "promise") {
      self.name = name
      self.rtype = rtype
    }

    public static func promise(_ name: String) -> Method { Method(name, rtype: "promise") }
    public static func callback(_ name: String) -> Method { Method(name, rtype: nil) }
  }

  public let name: String
  public let methods: [Method]

  public init(name: String, methods: [Method]) {
    self.name = name
    self.methods = methods
  }

  /// Promise methods + the standard listener methods every Capacitor plugin exposes.
  public init(name: String, promiseMethods: [String], listeners: Bool = true) {
    var methods = promiseMethods.map(Method.promise)
    if listeners {
      methods.append(.callback("addListener"))
      methods.append(.callback("removeListener"))
      methods.append(.promise("removeAllListeners"))
    }
    methods.append(.promise("checkPermissions"))
    methods.append(.promise("requestPermissions"))
    self.init(name: name, methods: methods)
  }

  var jsonObject: [String: Any] {
    [
      "name": name,
      "methods": methods.map { m -> [String: Any] in
        var o: [String: Any] = ["name": m.name]
        if let rtype = m.rtype { o["rtype"] = rtype }
        return o
      },
    ]
  }
}

/// A decoded `window.webkit.messageHandlers.bridge.postMessage(...)` plugin call.
public struct CapacitorCallMessage: @unchecked Sendable {
  public let callbackId: String
  public let pluginId: String
  public let methodName: String
  public let options: [String: Any]

  /// `nil` for non-plugin messages (`js.error`, `cordova`, malformed).
  public init?(body: Any) {
    guard let dict = body as? [String: Any] else { return nil }
    let type = (dict["type"] as? String) ?? "message"
    guard type == "message",
      let pluginId = dict["pluginId"] as? String,
      let methodName = dict["methodName"] as? String
    else { return nil }
    self.callbackId =
      (dict["callbackId"] as? String) ?? (dict["callbackId"] as? NSNumber)?.stringValue ?? "-1"
    self.pluginId = pluginId
    self.methodName = methodName
    self.options = (dict["options"] as? [String: Any]) ?? [:]
  }

  public init(callbackId: String, pluginId: String, methodName: String, options: [String: Any]) {
    self.callbackId = callbackId
    self.pluginId = pluginId
    self.methodName = methodName
    self.options = options
  }
}

/// JavaScript glue between WKWebView and `native-bridge.js` / `@capacitor/core`.
public enum CapacitorBridgeScript {
  /// JSON for `window.Capacitor.PluginHeaders`.
  public static func pluginHeadersJSON(_ headers: [CapacitorPluginHeader]) -> String {
    let objects = headers.map(\.jsonObject)
    guard
      let data = try? JSONSerialization.data(
        withJSONObject: objects, options: [.sortedKeys, .withoutEscapingSlashes]),
      let json = String(data: data, encoding: .utf8)
    else { return "[]" }
    return json
  }

  /// The `.atDocumentStart` user script: Capacitor globals, server URL, `native-bridge.js`, and
  /// plugin exports + headers (the same sequence Capacitor iOS's `JSExport` injects).
  public static func userScript(
    nativeBridgeJS: String, headers: [CapacitorPluginHeader],
    serverURL: String = CapacitorServer.serverURL,
    debug: Bool = false
  ) -> String {
    let flag = debug ? "true" : "false"
    // Like Capacitor's JSExport: callable stubs until `registerPlugin` installs its proxy.
    let exports = headers.map { header -> String in
      let name = jsString(header.name)
      var lines = ["p[\(name)] = p[\(name)] || {};"]
      for method in header.methods {
        let m = jsString(method.name)
        let body: String
        if method.name == "addListener" {
          body = "function (e, cb) { return a.addListener(\(name), e, cb); }"
        } else if method.rtype == "promise" {
          body = "function (o) { return a.nativePromise(\(name), \(m), o); }"
        } else {
          body = "function (o, cb) { return a.nativeCallback(\(name), \(m), o, cb); }"
        }
        lines.append("p[\(name)][\(m)] = p[\(name)][\(m)] || \(body);")
      }
      return lines.joined(separator: "\n")
    }.joined(separator: "\n")
    return """
      window.Capacitor = { DEBUG: \(flag), isLoggingEnabled: \(flag), Plugins: {} };
      window.WEBVIEW_SERVER_URL = \(jsString(serverURL));
      \(nativeBridgeJS)
      ;(function (w) {
        var a = (w.Capacitor = w.Capacitor || {});
        var p = (a.Plugins = a.Plugins || {});
        \(exports)
        a.PluginHeaders = \(pluginHeadersJSON(headers));
      })(window);
      """
  }

  /// `window.Capacitor.fromNative(<result>)` for a plugin result / event.
  public static func fromNativeJS(_ result: [String: Any]) -> String {
    let sanitized = jsonSafe(result)
    guard JSONSerialization.isValidJSONObject(sanitized),
      let data = try? JSONSerialization.data(
        withJSONObject: sanitized, options: [.withoutEscapingSlashes]),
      let json = String(data: data, encoding: .utf8)
    else {
      return
        "window.Capacitor.fromNative({callbackId:\(jsString((result["callbackId"] as? String) ?? "-1")),pluginId:\(jsString((result["pluginId"] as? String) ?? "")),methodName:\(jsString((result["methodName"] as? String) ?? "")),success:false,error:{message:'Result is not JSON-serializable'}})"
    }
    return "window.Capacitor.fromNative(\(json))"
  }

  /// Sets `--m-safe-*` and `--safe-area-inset-*` on `<html>` (mirrors Android `MainActivity`).
  public static func safeAreaJS(top: Double, right: Double, bottom: Double, left: Double) -> String
  {
    func px(_ v: Double) -> String {
      String(format: "%.2fpx", locale: Locale(identifier: "en_US_POSIX"), max(0, v))
    }
    let pairs = [("top", top), ("right", right), ("bottom", bottom), ("left", left)]
    let body = pairs.map { side, value in
      "r.setProperty('--m-safe-\(side)','\(px(value))');r.setProperty('--safe-area-inset-\(side)','\(px(value))');"
    }.joined()
    return
      "(function(){var r=document.documentElement&&document.documentElement.style;if(!r)return;\(body)})();"
  }

  /// Synchronous answers to `native-bridge.js` `prompt(JSON.stringify({type: …}))` probes.
  /// Returns `nil` for prompts that are not Capacitor bridge probes (real `window.prompt`).
  public static func promptResponse(for prompt: String) -> String? {
    guard let data = prompt.data(using: .utf8),
      let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
      let type = object["type"] as? String
    else { return nil }
    switch type {
    case "CapacitorHttp": return "false"
    case "CapacitorCookies.isEnabled": return "false"
    case "CapacitorCookies.get": return ""
    case "CapacitorCookies.set": return ""
    case "CapacitorCookies": return ""
    default: return nil
    }
  }

  /// A JS string literal (JSON-escaped, including U+2028/U+2029).
  public static func jsString(_ s: String) -> String {
    guard
      let data = try? JSONSerialization.data(
        withJSONObject: [s], options: [.fragmentsAllowed, .withoutEscapingSlashes]),
      var json = String(data: data, encoding: .utf8)
    else { return "\"\"" }
    json.removeFirst()
    json.removeLast()
    return json.replacingOccurrences(of: "\u{2028}", with: "\\u2028").replacingOccurrences(
      of: "\u{2029}", with: "\\u2029")
  }

  /// Recursively converts values into JSON-compatible Foundation types.
  public static func jsonSafe(_ value: Any) -> Any {
    switch value {
    case let d as [String: Any]:
      return d.mapValues { jsonSafe($0) }
    case let a as [Any]:
      return a.map { jsonSafe($0) }
    case let s as String: return s
    case let n as NSNumber:
      return n.doubleValue.isFinite ? n : NSNull()
    case let i as Int: return i
    case let i as Int64: return NSNumber(value: i)
    case let u as UInt64: return NSNumber(value: u)
    case let d as Double: return d.isFinite ? d : NSNull()
    case let b as Bool: return b
    case let date as Date: return date.timeIntervalSince1970 * 1000
    case let url as URL: return url.absoluteString
    case let data as Data: return data.base64EncodedString()
    case is NSNull: return NSNull()
    default: return String(describing: value)
    }
  }
}
