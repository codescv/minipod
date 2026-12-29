import Foundation

/// `MiniPod.http` (iOS port of `MiniPodPlugin.http` on Android): one native HTTP request with a
/// manual redirect chain (`chain: [{status, url, location}]`, `finalUrl`, `maxRedirects`),
/// Basic Auth 401 retry (ISO-8859-1 first, then UTF-8; `Authorization` stripped on cross-origin
/// redirects), `range`, `bodyBase64`, `maxBodyBytes` and `timeoutMs`. No cookie jar, cache or
/// credential storage, exactly like the Android OkHttp client.
public final class MiniPodNativeHttp: NSObject, URLSessionDataDelegate, @unchecked Sendable {
  public static let defaultMaxRedirects = 10
  public static let defaultMaxBodyBytes = 64 * 1024 * 1024
  public static let defaultTimeoutMs = 30_000

  public static let shared = MiniPodNativeHttp()

  /// One executed request (after redirects).
  public struct Executed: @unchecked Sendable {
    public let status: Int
    public let headers: [String: String]
    public let finalURL: URL
    public let body: Data
  }

  private final class TaskState {
    var response: HTTPURLResponse?
    var body = Data()
    let maxBodyBytes: Int
    var overflow: String?
    let completion: (Result<Executed, Error>) -> Void
    init(maxBodyBytes: Int, completion: @escaping (Result<Executed, Error>) -> Void) {
      self.maxBodyBytes = maxBodyBytes
      self.completion = completion
    }
  }

  private let lock = NSLock()
  private var states: [Int: TaskState] = [:]
  private var session: URLSession!

  public init(configuration: URLSessionConfiguration = .ephemeral) {
    super.init()
    let config = configuration
    config.httpCookieStorage = nil
    config.httpShouldSetCookies = false
    config.urlCredentialStorage = nil
    config.urlCache = nil
    config.requestCachePolicy = .reloadIgnoringLocalCacheData
    config.timeoutIntervalForResource = 24 * 60 * 60
    session = URLSession(configuration: config, delegate: self, delegateQueue: nil)
  }

  // MARK: - Plugin entry point

  /// Runs a `MiniPodPluginHttpRequest` and returns a `MiniPodPluginHttpResponse` dictionary.
  public func perform(_ options: [String: Any]) async throws -> [String: Any] {
    guard let rawURL = (options["url"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines),
      !rawURL.isEmpty
    else {
      throw CapacitorPluginError("URL is required", code: "invalid-url")
    }
    let method = ((options["method"] as? String) ?? "GET").uppercased()
    let maxRedirects = MiniPodNativeHttp.int(options["maxRedirects"]) ?? Self.defaultMaxRedirects
    let maxBodyBytes = MiniPodNativeHttp.int(options["maxBodyBytes"]) ?? Self.defaultMaxBodyBytes
    let timeoutMs = MiniPodNativeHttp.int(options["timeoutMs"]) ?? Self.defaultTimeoutMs

    var headers: [String: String] = [:]
    for (key, value) in (options["headers"] as? [String: Any]) ?? [:] {
      if let s = value as? String {
        headers[key] = s
      } else if let n = value as? NSNumber {
        headers[key] = n.stringValue
      }
    }
    if let range = options["range"] as? [String: Any],
      let start = MiniPodNativeHttp.int64(range["start"])
    {
      if let end = MiniPodNativeHttp.int64(range["end"]) {
        headers["Range"] = "bytes=\(start)-\(end)"
      } else {
        headers["Range"] = "bytes=\(start)-"
      }
    }
    var body: Data?
    if let b64 = options["bodyBase64"] as? String, !b64.isEmpty {
      body = try CapacitorFilesystem.decodeBase64(b64)
    }
    guard var components = URLComponents(string: rawURL),
      let scheme = components.scheme?.lowercased(), scheme == "http" || scheme == "https",
      components.host?.isEmpty == false
    else {
      throw CapacitorPluginError("Invalid HTTP URL: \(rawURL)", code: "invalid-url")
    }
    var authUser: String?
    var authPass = ""
    if let user = components.user, !user.isEmpty {
      authUser = user.removingPercentEncoding ?? user
      authPass = (components.password ?? "").removingPercentEncoding ?? components.password ?? ""
      components.user = nil
      components.password = nil
    }
    guard let initialURL = components.url else {
      throw CapacitorPluginError("Invalid HTTP URL: \(rawURL)", code: "invalid-url")
    }
    if authUser == nil, let auth = options["auth"] as? [String: Any],
      let user = auth["username"] as? String
    {
      authUser = user
      authPass = (auth["password"] as? String) ?? ""
    }
    let timeout = TimeInterval(max(1_000, timeoutMs)) / 1000

    var chain: [[String: Any]] = []
    do {
      var result = try await executeChain(
        url: initialURL, method: method, headers: headers, body: body, maxRedirects: maxRedirects,
        maxBodyBytes: maxBodyBytes, timeout: timeout, chain: &chain)
      if result.status == 401 {
        let explicitAuth = MiniPodNativeHttp.header(headers, "Authorization")
        let downgraded = MiniPodNativeHttp.chainHasHttpsDowngrade(
          initialURL: initialURL, finalURL: result.finalURL, chain: chain)
        let staysSameOrigin = MiniPodNativeHttp.chainStaysSameOriginOrUpgrade(
          initialURL: initialURL, finalURL: result.finalURL, chain: chain)

        if let explicitAuth {
          // Never re-attach caller-supplied Authorization (e.g. Bearer/PAT/WebDAV) across
          // origins or after an HTTPS -> HTTP downgrade.
          if !downgraded, staysSameOrigin,
            result.finalURL.absoluteString != initialURL.absoluteString
          {
            var reattached = headers
            MiniPodNativeHttp.removeHeader(&reattached, "Authorization")
            reattached["Authorization"] = explicitAuth
            result = try await executeChain(
              url: result.finalURL, method: method, headers: reattached, body: body,
              maxRedirects: maxRedirects, maxBodyBytes: maxBodyBytes, timeout: timeout,
              chain: &chain)
          }
        } else if let authUser {
          let wwwAuth = MiniPodNativeHttp.header(result.headers, "www-authenticate")
          let canRetryBasic =
            !downgraded && (staysSameOrigin || MiniPodNativeHttp.hasBasicAuthChallenge(wwwAuth))
          if canRetryBasic {
            let iso = MiniPodNativeHttp.basicAuthorization(authUser, authPass, encoding: .isoLatin1)
            let utf8 = MiniPodNativeHttp.basicAuthorization(authUser, authPass, encoding: .utf8)
            var isoHeaders = headers
            MiniPodNativeHttp.removeHeader(&isoHeaders, "Authorization")
            isoHeaders["Authorization"] = iso
            let retryTarget = result.finalURL
            let chainCountBeforeIso = chain.count
            result = try await executeChain(
              url: retryTarget, method: method, headers: isoHeaders, body: body,
              maxRedirects: maxRedirects, maxBodyBytes: maxBodyBytes, timeout: timeout,
              chain: &chain)
            if result.status == 401, utf8 != iso {
              let isoRedirected =
                chain.count > chainCountBeforeIso
                || result.finalURL.absoluteString != retryTarget.absoluteString
              let canRetryUtf8: Bool
              if isoRedirected {
                let utf8Downgraded = MiniPodNativeHttp.chainHasHttpsDowngrade(
                  initialURL: initialURL, finalURL: result.finalURL, chain: chain)
                let utf8SameOrigin = MiniPodNativeHttp.chainStaysSameOriginOrUpgrade(
                  initialURL: initialURL, finalURL: result.finalURL, chain: chain)
                let utf8WwwAuth = MiniPodNativeHttp.header(result.headers, "www-authenticate")
                canRetryUtf8 =
                  !utf8Downgraded
                  && (utf8SameOrigin || MiniPodNativeHttp.hasBasicAuthChallenge(utf8WwwAuth))
              } else {
                canRetryUtf8 = true
              }
              if canRetryUtf8 {
                var utf8Headers = headers
                MiniPodNativeHttp.removeHeader(&utf8Headers, "Authorization")
                utf8Headers["Authorization"] = utf8
                result = try await executeChain(
                  url: result.finalURL, method: method, headers: utf8Headers, body: body,
                  maxRedirects: maxRedirects, maxBodyBytes: maxBodyBytes, timeout: timeout,
                  chain: &chain)
              }
            }
          }
        }
      }
      return [
        "status": result.status,
        "headers": result.headers,
        "finalUrl": result.finalURL.absoluteString,
        "chain": chain,
        "bodyBase64": result.body.base64EncodedString(),
      ]
    } catch let error as CapacitorPluginError {
      throw error
    } catch {
      let message = (error as NSError).localizedDescription
      throw CapacitorPluginError(message.isEmpty ? "HTTP request failed" : message, code: "network")
    }
  }

  // MARK: - Redirect chain

  func executeChain(
    url startURL: URL, method initialMethod: String, headers baseHeaders: [String: String],
    body initialBody: Data?, maxRedirects: Int, maxBodyBytes: Int, timeout: TimeInterval,
    chain: inout [[String: Any]]
  ) async throws -> Executed {
    var currentURL = startURL
    var currentMethod = initialMethod
    var currentBody = initialBody
    var currentHeaders = baseHeaders
    for hop in 0...max(0, maxRedirects) {
      var request = URLRequest(url: currentURL, timeoutInterval: timeout)
      request.httpMethod = currentMethod
      request.httpShouldHandleCookies = false
      for (key, value) in currentHeaders { request.setValue(value, forHTTPHeaderField: key) }
      if currentMethod != "GET" && currentMethod != "HEAD" {
        request.httpBody = currentBody ?? Data()
      }
      let executed = try await execute(
        request, maxBodyBytes: currentMethod == "HEAD" ? 0 : maxBodyBytes)
      let code = executed.status
      let location = MiniPodNativeHttp.header(executed.headers, "location")?.trimmingCharacters(
        in: .whitespaces)
      let isRedirect = [301, 302, 303, 307, 308].contains(code) && !(location ?? "").isEmpty
      if isRedirect, hop < maxRedirects, let location {
        guard
          let next = URL(string: location, relativeTo: currentURL)?.absoluteURL
            ?? location.addingPercentEncoding(withAllowedCharacters: .urlFragmentAllowed).flatMap({
              URL(string: $0, relativeTo: currentURL)?.absoluteURL
            })
        else {
          throw CapacitorPluginError("Invalid redirect Location: \(location)", code: "network")
        }
        chain.append([
          "status": code, "url": currentURL.absoluteString, "location": next.absoluteString,
        ])
        if !MiniPodNativeHttp.sameOriginHostPort(currentURL, next) {
          MiniPodNativeHttp.removeHeader(&currentHeaders, "Authorization")
        }
        if code == 303 || ((code == 301 || code == 302) && currentMethod == "POST") {
          currentMethod = "GET"
          currentBody = nil
          MiniPodNativeHttp.removeHeader(&currentHeaders, "Content-Length")
          MiniPodNativeHttp.removeHeader(&currentHeaders, "Content-Type")
        }
        currentURL = next
        continue
      }
      return Executed(
        status: code, headers: executed.headers, finalURL: currentURL,
        body: currentMethod == "HEAD" ? Data() : executed.body)
    }
    throw CapacitorPluginError("Maximum redirects (\(maxRedirects)) exceeded", code: "network")
  }

  /// One request without following redirects; body bounded by `maxBodyBytes`.
  func execute(_ request: URLRequest, maxBodyBytes: Int) async throws -> Executed {
    try await withCheckedThrowingContinuation { continuation in
      let task = session.dataTask(with: request)
      let state = TaskState(maxBodyBytes: maxBodyBytes) { continuation.resume(with: $0) }
      lock.lock()
      states[task.taskIdentifier] = state
      lock.unlock()
      task.resume()
    }
  }

  private func state(_ task: URLSessionTask) -> TaskState? {
    lock.lock()
    defer { lock.unlock() }
    return states[task.taskIdentifier]
  }

  public func urlSession(
    _ session: URLSession, task: URLSessionTask,
    willPerformHTTPRedirection response: HTTPURLResponse,
    newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void
  ) {
    completionHandler(nil)
  }

  public func urlSession(
    _ session: URLSession, task: URLSessionTask, didReceive challenge: URLAuthenticationChallenge,
    completionHandler: @escaping (URLSession.AuthChallengeDisposition, URLCredential?) -> Void
  ) {
    completionHandler(.performDefaultHandling, nil)
  }

  public func urlSession(
    _ session: URLSession, dataTask: URLSessionDataTask, didReceive response: URLResponse,
    completionHandler: @escaping (URLSession.ResponseDisposition) -> Void
  ) {
    guard let state = state(dataTask) else { return completionHandler(.cancel) }
    let http = response as? HTTPURLResponse
    lock.lock()
    state.response = http
    lock.unlock()
    let declared = response.expectedContentLength
    let encoded = MiniPodNativeHttp.isContentEncoded(http)
    if !encoded, declared > Int64(state.maxBodyBytes), state.maxBodyBytes > 0 {
      lock.lock()
      state.overflow =
        "Response content-length (\(declared)) exceeds maxBodyBytes (\(state.maxBodyBytes))"
      lock.unlock()
      return completionHandler(.cancel)
    }
    completionHandler(.allow)
  }

  public func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data)
  {
    guard let state = state(dataTask) else { return }
    lock.lock()
    if state.maxBodyBytes > 0, state.body.count + data.count > state.maxBodyBytes {
      state.overflow = "Response body exceeds maxBodyBytes (\(state.maxBodyBytes))"
      lock.unlock()
      dataTask.cancel()
      return
    }
    if state.maxBodyBytes > 0 { state.body.append(data) }
    lock.unlock()
  }

  public func urlSession(
    _ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?
  ) {
    lock.lock()
    let state = states.removeValue(forKey: task.taskIdentifier)
    lock.unlock()
    guard let state else { return }
    if let overflow = state.overflow {
      state.completion(.failure(CapacitorPluginError(overflow, code: "invalid-argument")))
      return
    }
    if let error {
      state.completion(.failure(error))
      return
    }
    guard let response = state.response, let url = response.url ?? task.originalRequest?.url else {
      state.completion(
        .failure(CapacitorPluginError("No HTTP response", code: "network")))
      return
    }
    state.completion(
      .success(
        Executed(
          status: response.statusCode, headers: MiniPodNativeHttp.lowercasedHeaders(response),
          finalURL: url, body: state.body)))
  }

  // MARK: - Helpers

  /// Lower-cased response headers; `Content-Encoding` / `Content-Length` are dropped when
  /// URLSession transparently decoded the body (same as OkHttp's transparent gzip).
  public static func lowercasedHeaders(_ response: HTTPURLResponse) -> [String: String] {
    var out: [String: String] = [:]
    let encoded = isContentEncoded(response)
    for (key, value) in response.allHeaderFields {
      let name = String(describing: key).lowercased()
      if encoded, name == "content-encoding" || name == "content-length" { continue }
      out[name] = String(describing: value)
    }
    return out
  }

  static func isContentEncoded(_ response: HTTPURLResponse?) -> Bool {
    guard let enc = response?.value(forHTTPHeaderField: "Content-Encoding")?.lowercased()
    else { return false }
    return ["gzip", "deflate", "br", "x-gzip"].contains(enc.trimmingCharacters(in: .whitespaces))
  }

  public static func basicAuthorization(
    _ user: String, _ password: String, encoding: String.Encoding
  )
    -> String
  {
    let raw = "\(user):\(password)"
    let data = raw.data(using: encoding) ?? Data(raw.utf8)
    return "Basic " + data.base64EncodedString()
  }

  /// Same-origin check matching Android `MiniPodPlugin.sameOriginHostPort`: same host with either
  /// identical scheme & effective port, or a same-host `http` → `https` upgrade (default `80→443`
  /// or identical explicit port). Strictly rejects `https` → `http` downgrades and cross-host hops.
  public static func sameOriginHostPort(_ a: URL, _ b: URL) -> Bool {
    guard let ha = a.host?.lowercased(), !ha.isEmpty,
      let hb = b.host?.lowercased(), ha == hb,
      let sa = a.scheme?.lowercased(),
      let sb = b.scheme?.lowercased(),
      sa == "http" || sa == "https",
      sb == "http" || sb == "https"
    else { return false }
    func effectivePort(_ u: URL, scheme: String) -> Int {
      u.port ?? (scheme == "https" ? 443 : 80)
    }
    let pa = effectivePort(a, scheme: sa)
    let pb = effectivePort(b, scheme: sb)
    if sa == sb {
      return pa == pb
    }
    if sa == "http" && sb == "https" {
      return (pa == 80 && pb == 443) || pa == pb
    }
    return false
  }

  /// `true` when `a` is `https` and `b` is not `https` (or `b` is neither `http` nor `https`).
  public static func isHttpsDowngrade(_ a: URL, _ b: URL) -> Bool {
    guard let sa = a.scheme?.lowercased(), let sb = b.scheme?.lowercased(),
      sb == "http" || sb == "https"
    else { return true }
    return sa == "https" && sb != "https"
  }

  /// `true` if any transition along `chain` or `initialURL -> finalURL` downgraded `https` →
  /// `http`.
  public static func chainHasHttpsDowngrade(
    initialURL: URL, finalURL: URL, chain: [[String: Any]]
  ) -> Bool {
    if isHttpsDowngrade(initialURL, finalURL) { return true }
    var sawHttps = initialURL.scheme?.lowercased() == "https"
    for hop in chain {
      if let fromStr = hop["url"] as? String, let fromURL = URL(string: fromStr) {
        if fromURL.scheme?.lowercased() == "https" { sawHttps = true }
      }
      guard let locStr = hop["location"] as? String, let nextURL = URL(string: locStr) else {
        return true
      }
      if sawHttps && nextURL.scheme?.lowercased() != "https" { return true }
      if nextURL.scheme?.lowercased() == "https" { sawHttps = true }
    }
    return sawHttps && finalURL.scheme?.lowercased() != "https"
  }

  /// `true` iff every hop in `chain` and `initialURL -> finalURL` satisfies `sameOriginHostPort`.
  public static func chainStaysSameOriginOrUpgrade(
    initialURL: URL, finalURL: URL, chain: [[String: Any]]
  ) -> Bool {
    if !sameOriginHostPort(initialURL, finalURL) { return false }
    var current = initialURL
    for hop in chain {
      guard let locStr = hop["location"] as? String, let nextURL = URL(string: locStr) else {
        return false
      }
      if !sameOriginHostPort(current, nextURL) { return false }
      current = nextURL
    }
    return sameOriginHostPort(current, finalURL)
  }

  /// `true` when `WWW-Authenticate` includes an HTTP `Basic` authentication challenge.
  public static func hasBasicAuthChallenge(_ wwwAuthenticate: String?) -> Bool {
    guard let header = wwwAuthenticate?.trimmingCharacters(in: .whitespacesAndNewlines),
      !header.isEmpty
    else { return false }
    return header.range(
      of: #"(?:^|,\s*)Basic(?:\s|$)"#, options: [.regularExpression, .caseInsensitive])
      != nil
  }

  public static func header(_ headers: [String: String], _ name: String) -> String? {
    headers.first { $0.key.caseInsensitiveCompare(name) == .orderedSame }?.value
  }

  public static func removeHeader(_ headers: inout [String: String], _ name: String) {
    for key in headers.keys where key.caseInsensitiveCompare(name) == .orderedSame {
      headers.removeValue(forKey: key)
    }
  }

  static func int(_ value: Any?) -> Int? {
    guard let n = value as? NSNumber else { return nil }
    let d = n.doubleValue
    guard d.isFinite else { return nil }
    return Int(max(Double(Int.min / 2), min(Double(Int.max / 2), d)))
  }

  static func int64(_ value: Any?) -> Int64? {
    guard let n = value as? NSNumber, n.doubleValue.isFinite else { return nil }
    return n.int64Value
  }
}
