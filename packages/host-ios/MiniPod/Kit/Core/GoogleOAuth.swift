import CryptoKit
import Foundation

/// Google OAuth 2.0 for installed apps (PKCE, `drive.appdata` / `drive.file` scopes) helpers used
/// by the Google Drive sync adapters. UI presentation lives in the app layer.
public enum GoogleOAuth {
  /// `drive-appdata` sync provider: hidden per-app `appDataFolder`.
  public static let scope = "https://www.googleapis.com/auth/drive.appdata"
  /// `drive-file` sync provider: user-visible files created / opened by the app.
  public static let fileScope = "https://www.googleapis.com/auth/drive.file"
  /// Every Drive scope the iOS host can request through `authGoogleSignIn`.
  public static let supportedScopes: [String] = [scope, fileScope]
  public static let authEndpoint = "https://accounts.google.com/o/oauth2/v2/auth"
  public static let tokenEndpoint = "https://oauth2.googleapis.com/token"

  /// iOS client redirect: reversed client id + `:/oauthredirect`.
  public static func redirectScheme(clientId: String) -> String {
    clientId.split(separator: ".").reversed().joined(separator: ".")
  }

  public static func redirectURI(clientId: String) -> String {
    "\(redirectScheme(clientId: clientId)):/oauthredirect"
  }

  public static func base64URL(_ data: Data) -> String {
    data.base64EncodedString().replacingOccurrences(of: "+", with: "-")
      .replacingOccurrences(of: "/", with: "_").replacingOccurrences(of: "=", with: "")
  }

  public static func makeCodeVerifier() -> String {
    var bytes = [UInt8](repeating: 0, count: 32)
    for i in bytes.indices { bytes[i] = UInt8.random(in: 0...255) }
    return base64URL(Data(bytes))
  }

  /// RFC 7636 S256 challenge.
  public static func codeChallenge(for verifier: String) -> String {
    base64URL(Data(SHA256.hash(data: Data(verifier.utf8))))
  }

  /// Maps a requested scope (full URL, `drive.appdata` / `drive.file`, or the JS provider ids
  /// `drive-appdata` / `drive-file`) to its canonical Drive scope URL, or `nil` if unsupported.
  public static func normalizedScope(_ raw: String) -> String? {
    switch raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
    case scope, "drive.appdata", "drive-appdata", "appdata": return scope
    case fileScope, "drive.file", "drive-file", "file": return fileScope
    default: return nil
    }
  }

  public static func authorizationURL(
    clientId: String, verifier: String, state: String, scope: String = GoogleOAuth.scope
  ) throws -> URL {
    try SafeURL.make(
      authEndpoint,
      query: [
        ("client_id", clientId), ("redirect_uri", redirectURI(clientId: clientId)),
        ("response_type", "code"), ("scope", scope),
        ("code_challenge", codeChallenge(for: verifier)),
        ("code_challenge_method", "S256"), ("access_type", "offline"), ("prompt", "consent"),
        ("state", state),
      ])
  }

  public struct Tokens: Sendable, Equatable {
    public var accessToken: String
    public var refreshToken: String?
    public var expiresAt: Date

    public init(accessToken: String, refreshToken: String?, expiresAt: Date) {
      self.accessToken = accessToken
      self.refreshToken = refreshToken
      self.expiresAt = expiresAt
    }
  }

  /// OAuth 2.0 error codes indicating a permanently revoked or invalid grant/client.
  public static let revocationErrorCodes: Set<String> = [
    "invalid_grant",
    "unauthorized_client",
    "invalid_client",
  ]

  /// OAuth 2.0 error codes indicating a transient server-side outage that should be retried.
  private static let transientOAuthErrorCodes: Set<String> = [
    "temporarily_unavailable",
    "server_error",
  ]

  /// Maps a transport-layer failure into a transient `MiniPodError(.network, ...)` whose message
  /// always embeds an ASCII English keyword (`network` / `timeout` / `offline`) so the JS token
  /// provider classifies it as retryable regardless of the device UI locale.
  public static func classifyTransportError(_ error: Error) -> Error {
    if error is CancellationError { return error }
    if let urlError = error as? URLError {
      if urlError.code == .cancelled && Task.isCancelled {
        return CancellationError()
      }
      switch urlError.code {
      case .timedOut:
        return MiniPodError(
          .network, "Google OAuth network timeout: \(urlError.localizedDescription)")
      case .notConnectedToInternet, .dataNotAllowed:
        return MiniPodError(
          .network, "Google OAuth network offline: \(urlError.localizedDescription)")
      default:
        return MiniPodError(
          .network,
          "Google OAuth network error (URLError \(urlError.code.rawValue)): "
            + urlError.localizedDescription)
      }
    }
    if let mp = error as? MiniPodError {
      guard mp.code == .network else { return mp }
      if mp.message.localizedCaseInsensitiveContains("network")
        || mp.message.localizedCaseInsensitiveContains("timeout")
        || mp.message.localizedCaseInsensitiveContains("offline")
      {
        return mp
      }
      return MiniPodError(.network, "Google OAuth network error: \(mp.message)")
    }
    return MiniPodError(.network, "Google OAuth network error: \(error.localizedDescription)")
  }

  /// Returns `true` when `error` represents a permanent OAuth 2.0 revocation (`HTTP 400`/`401` with
  /// `invalid_grant`, `unauthorized_client`, or `invalid_client`), distinguishing it from transient
  /// network/5xx/429 outages and other non-revocation errors.
  public static func isRevocationError(_ error: Error) -> Bool {
    guard let mp = error as? MiniPodError, mp.code == .syncAuth else { return false }
    let prefix = "Google OAuth error: "
    guard mp.message.hasPrefix(prefix) else { return false }
    let remainder = mp.message.dropFirst(prefix.count)
    let oauthCode: String
    let statusCode: Int?
    if let openParen = remainder.range(of: " (HTTP "), remainder.hasSuffix(")") {
      oauthCode = String(remainder[..<openParen.lowerBound])
        .trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
      let codeStr = remainder[openParen.upperBound..<remainder.index(before: remainder.endIndex)]
      guard let parsed = Int(codeStr) else { return false }
      statusCode = parsed
    } else {
      oauthCode = String(remainder).trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
      statusCode = nil
    }
    if let statusCode, statusCode != 400 && statusCode != 401 {
      return false
    }
    return revocationErrorCodes.contains(oauthCode)
  }

  /// Returns `true` when `error` represents a transient transport or server outage (`URLError`,
  /// HTTP `5xx`/`429`/`408`, or OAuth `temporarily_unavailable`).
  public static func isTransientNetworkError(_ error: Error) -> Bool {
    if let mp = error as? MiniPodError { return mp.code == .network }
    if let urlError = error as? URLError {
      return !(urlError.code == .cancelled && Task.isCancelled)
    }
    return false
  }

  public static func parseTokenResponse(
    _ data: Data, statusCode: Int? = nil, now: Date = Date()
  ) throws -> Tokens {
    if let statusCode {
      if statusCode == 429 || (500...599).contains(statusCode) {
        throw MiniPodError(.network, "Google OAuth network error (HTTP \(statusCode))")
      }
      if statusCode == 408 {
        throw MiniPodError(.network, "Google OAuth network timeout (HTTP 408)")
      }
    }
    guard let o = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] else {
      if let statusCode, !(200..<300).contains(statusCode) {
        throw MiniPodError(.syncAuth, "Google OAuth error (HTTP \(statusCode))")
      }
      throw MiniPodError(.syncAuth, "Invalid token response")
    }
    if let rawErr = o["error"] as? String {
      let err = rawErr.trimmingCharacters(in: .whitespacesAndNewlines)
      if transientOAuthErrorCodes.contains(err.lowercased()) {
        if let statusCode {
          throw MiniPodError(.network, "Google OAuth network error: \(err) (HTTP \(statusCode))")
        }
        throw MiniPodError(.network, "Google OAuth network error: \(err)")
      }
      if let statusCode {
        throw MiniPodError(.syncAuth, "Google OAuth error: \(err) (HTTP \(statusCode))")
      }
      throw MiniPodError(.syncAuth, "Google OAuth error: \(err)")
    }
    if let statusCode, !(200..<300).contains(statusCode) {
      throw MiniPodError(.syncAuth, "Google OAuth error (HTTP \(statusCode))")
    }
    guard let access = o["access_token"] as? String, !access.isEmpty else {
      throw MiniPodError(.syncAuth, "Token response has no access_token")
    }
    let expires = (o["expires_in"] as? Double) ?? Double(o["expires_in"] as? Int ?? 3600)
    let rawRefresh = (o["refresh_token"] as? String)?.trimmingCharacters(
      in: .whitespacesAndNewlines)
    let refreshToken = (rawRefresh?.isEmpty == false) ? rawRefresh : nil
    return Tokens(
      accessToken: access, refreshToken: refreshToken,
      expiresAt: now.addingTimeInterval(expires - 60))
  }

  private static func form(_ items: [String: String]) -> Data {
    var c = URLComponents()
    c.queryItems = items.sorted { $0.key < $1.key }.map {
      URLQueryItem(name: $0.key, value: $0.value)
    }
    return Data((c.percentEncodedQuery ?? "").replacingOccurrences(of: "+", with: "%2B").utf8)
  }

  private static func post(_ items: [String: String], transport: HTTPTransport) async throws
    -> Tokens
  {
    var req = MiniPodHTTP.request(
      try SafeURL.make(tokenEndpoint), method: "POST",
      headers: ["Content-Type": "application/x-www-form-urlencoded"])
    req.httpBody = form(items)
    let data: Data
    let response: HTTPURLResponse
    do {
      (data, response) = try await transport.send(req)
    } catch {
      throw classifyTransportError(error)
    }
    return try parseTokenResponse(data, statusCode: response.statusCode)
  }

  public static func exchange(
    code: String, verifier: String, clientId: String,
    transport: HTTPTransport = URLSessionTransport()
  ) async throws -> Tokens {
    try await post(
      [
        "code": code, "client_id": clientId, "code_verifier": verifier,
        "redirect_uri": redirectURI(clientId: clientId), "grant_type": "authorization_code",
      ], transport: transport)
  }

  public static func refresh(
    refreshToken: String, clientId: String, transport: HTTPTransport = URLSessionTransport()
  ) async throws -> Tokens {
    try await post(
      ["refresh_token": refreshToken, "client_id": clientId, "grant_type": "refresh_token"],
      transport: transport)
  }
}

/// Caches the short-lived Drive access token across sync runs.
public actor GoogleTokenCache {
  private var tokens: GoogleOAuth.Tokens?
  private let clientId: String
  private var refreshToken: String
  private let transport: HTTPTransport

  public init(
    clientId: String, refreshToken: String, transport: HTTPTransport = URLSessionTransport()
  ) {
    self.clientId = clientId
    self.refreshToken = refreshToken
    self.transport = transport
  }

  public func accessToken() async throws -> String {
    if let t = tokens, t.expiresAt > Date() { return t.accessToken }
    let fresh = try await GoogleOAuth.refresh(
      refreshToken: refreshToken, clientId: clientId, transport: transport)
    if let rotated = fresh.refreshToken, !rotated.isEmpty { refreshToken = rotated }
    tokens = fresh
    return fresh.accessToken
  }
}
