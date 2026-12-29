import CryptoKit
import Foundation

/// ECDSA P-256 (`SHA256withECDSA`) verification and SHA-256 helpers matching Android & Node.js.
public enum VibeOtaCrypto {
  /// Deterministic canonical payload signed by `scripts/release-ota.mjs`.
  public static func canonicalSigningPayload(
    appId: String,
    webVersion: String,
    minNativeBridgeVersion: Int,
    bundleUrl: String,
    sha256: String,
    sizeBytes: Int64,
    publishedAt: String
  ) -> Data {
    let text =
      "vibe-ota-v1\n"
      + "appId=\(appId)\n"
      + "webVersion=\(webVersion)\n"
      + "minNativeBridgeVersion=\(minNativeBridgeVersion)\n"
      + "bundleUrl=\(bundleUrl)\n"
      + "sha256=\(sha256)\n"
      + "sizeBytes=\(sizeBytes)\n"
      + "publishedAt=\(publishedAt)\n"
    return Data(text.utf8)
  }

  public static func verifyP256Signature(
    publicKeySpkiBase64: String,
    payload: Data,
    signatureDerBase64: String
  ) -> Bool {
    let trimmedKey = publicKeySpkiBase64.trimmingCharacters(in: .whitespacesAndNewlines)
    let trimmedSig = signatureDerBase64.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmedKey.isEmpty, !trimmedSig.isEmpty,
      let keyDer = Data(base64Encoded: trimmedKey),
      let sigDer = Data(base64Encoded: trimmedSig)
    else {
      return false
    }
    do {
      let publicKey = try P256.Signing.PublicKey(derRepresentation: keyDer)
      let signature = try P256.Signing.ECDSASignature(derRepresentation: sigDer)
      return publicKey.isValidSignature(signature, for: payload)
    } catch {
      return false
    }
  }

  public static func sha256Hex(of data: Data) -> String {
    let digest = SHA256.hash(data: data)
    return digest.map { String(format: "%02x", $0) }.joined()
  }

  public static func sha256Hex(fileURL: URL) throws -> String {
    let handle = try FileHandle(forReadingFrom: fileURL)
    defer { try? handle.close() }
    var hasher = SHA256()
    while true {
      let chunk = try handle.read(upToCount: 64 * 1024) ?? Data()
      if chunk.isEmpty { break }
      hasher.update(data: chunk)
    }
    let digest = hasher.finalize()
    return digest.map { String(format: "%02x", $0) }.joined()
  }

  public static func isValidSha256Hex(_ value: String) -> Bool {
    guard value.count == 64 else { return false }
    return value.unicodeScalars.allSatisfy { s in
      (s.value >= 0x30 && s.value <= 0x39) || (s.value >= 0x61 && s.value <= 0x66)
    }
  }

  public static func constantTimeEquals(_ a: String, _ b: String) -> Bool {
    let ab = Array(a.utf8)
    let bb = Array(b.utf8)
    guard ab.count == bb.count else { return false }
    var diff: UInt8 = 0
    for i in 0..<ab.count {
      diff |= ab[i] ^ bb[i]
    }
    return diff == 0
  }
}
