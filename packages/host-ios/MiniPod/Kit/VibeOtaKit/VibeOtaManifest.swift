import Foundation

public enum VibeOtaError: Error, LocalizedError, Equatable, Sendable {
  case invalidManifest(String)
  case invalidSignature
  case disallowedUrl(String)
  case networkError(String)
  case sizeMismatch(expected: Int64, actual: Int64)
  case sha256Mismatch
  case zipError(String)
  case ioError(String)

  public var errorDescription: String? {
    switch self {
    case .invalidManifest(let msg): return "Invalid OTA manifest: \(msg)"
    case .invalidSignature: return "OTA manifest signature verification failed"
    case .disallowedUrl(let msg): return "Disallowed OTA URL: \(msg)"
    case .networkError(let msg): return "OTA network error: \(msg)"
    case .sizeMismatch(let expected, let actual):
      return "OTA bundle size mismatch: expected \(expected), got \(actual)"
    case .sha256Mismatch: return "OTA bundle SHA-256 mismatch"
    case .zipError(let msg): return "OTA ZIP error: \(msg)"
    case .ioError(let msg): return "OTA I/O error: \(msg)"
    }
  }
}

/// Validated and ECDSA P-256 signature-verified OTA manifest.
public struct VibeOtaManifest: Equatable, Sendable {
  public let schema: Int
  public let appId: String
  public let webVersion: String
  public let minNativeBridgeVersion: Int
  public let bundleUrl: String
  public let sha256: String
  public let sizeBytes: Int64
  public let publishedAt: String
  public let signature: String

  private struct RawManifest: Decodable {
    let schema: Int?
    let appId: String?
    let webVersion: String?
    let minNativeBridgeVersion: Int?
    let bundleUrl: String?
    let sha256: String?
    let sizeBytes: Int64?
    let publishedAt: String?
    let signature: String?
  }

  public static func parseAndVerify(data: Data, config: VibeOtaConfig) throws -> VibeOtaManifest {
    let raw: RawManifest
    do {
      raw = try JSONDecoder().decode(RawManifest.self, from: data)
    } catch {
      throw VibeOtaError.invalidManifest("malformed JSON")
    }

    guard raw.schema == 1 else {
      throw VibeOtaError.invalidManifest("unsupported schema \(String(describing: raw.schema))")
    }
    guard let appId = raw.appId, appId == config.appId else {
      throw VibeOtaError.invalidManifest("appId mismatch")
    }
    guard let webVersion = raw.webVersion, VibeOtaSemver.isValid(webVersion) else {
      throw VibeOtaError.invalidManifest("invalid webVersion")
    }
    guard let minBridge = raw.minNativeBridgeVersion, minBridge >= 1 else {
      throw VibeOtaError.invalidManifest("invalid minNativeBridgeVersion")
    }
    guard let bundleUrl = raw.bundleUrl else {
      throw VibeOtaError.invalidManifest("missing bundleUrl")
    }
    try validateUrl(bundleUrl, config: config)

    guard let sha256 = raw.sha256, VibeOtaCrypto.isValidSha256Hex(sha256) else {
      throw VibeOtaError.invalidManifest("invalid sha256")
    }
    guard let sizeBytes = raw.sizeBytes, sizeBytes > 0, sizeBytes <= config.maxBundleBytes else {
      throw VibeOtaError.invalidManifest("invalid sizeBytes")
    }
    guard let publishedAt = raw.publishedAt,
      !publishedAt.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
      publishedAt.count <= 64,
      !publishedAt.contains("\n"),
      !publishedAt.contains("\r")
    else {
      throw VibeOtaError.invalidManifest("invalid publishedAt")
    }
    guard let signature = raw.signature,
      !signature.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    else {
      throw VibeOtaError.invalidManifest("missing signature")
    }

    let payload = VibeOtaCrypto.canonicalSigningPayload(
      appId: appId,
      webVersion: webVersion,
      minNativeBridgeVersion: minBridge,
      bundleUrl: bundleUrl,
      sha256: sha256,
      sizeBytes: sizeBytes,
      publishedAt: publishedAt
    )
    guard
      VibeOtaCrypto.verifyP256Signature(
        publicKeySpkiBase64: config.publicKeySpkiBase64,
        payload: payload,
        signatureDerBase64: signature
      )
    else {
      throw VibeOtaError.invalidSignature
    }

    return VibeOtaManifest(
      schema: 1,
      appId: appId,
      webVersion: webVersion,
      minNativeBridgeVersion: minBridge,
      bundleUrl: bundleUrl,
      sha256: sha256,
      sizeBytes: sizeBytes,
      publishedAt: publishedAt,
      signature: signature
    )
  }

  public static func validateUrl(_ rawUrl: String, config: VibeOtaConfig) throws {
    let trimmed = rawUrl.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !rawUrl.isEmpty,
      rawUrl == trimmed,
      !rawUrl.contains("\n"),
      !rawUrl.contains("\r"),
      let components = URLComponents(string: rawUrl),
      let scheme = components.scheme?.lowercased(),
      let host = components.host?.lowercased(),
      !host.isEmpty
    else {
      throw VibeOtaError.disallowedUrl("malformed URL")
    }
    guard components.user == nil, components.password == nil else {
      throw VibeOtaError.disallowedUrl("refusing URL with userinfo")
    }
    if scheme == "https" {
      if let port = components.port, port != 443 {
        throw VibeOtaError.disallowedUrl("refusing non-443 HTTPS port \(port)")
      }
      guard !config.allowedBundleHosts.isEmpty, config.allowedBundleHosts.contains(host) else {
        throw VibeOtaError.disallowedUrl("disallowed host \(host)")
      }
      return
    }
    if config.allowLoopbackHttpForTests && scheme == "http"
      && (host == "127.0.0.1" || host == "localhost")
    {
      return
    }
    throw VibeOtaError.disallowedUrl("refusing non-HTTPS scheme \(scheme)")
  }
}
