import CryptoKit
import Foundation

/// Deterministic MiniPod identities (`feedKey`, `episodeKey`, URL canonicalisation), byte-for-byte
/// compatible with `packages/core/src/discovery/UrlNormalizer.ts` and `feed/identity.ts` so that
/// Android / PC / iOS sync documents address the same entities.
public enum MiniPodIdentity {
  public static let localFolderPrefix = "local-folder:"

  public static func sha1Hex(_ text: String) -> String {
    let digest = Insecure.SHA1.hash(data: Data(text.utf8))
    return digest.map { String(format: "%02x", $0) }.joined()
  }

  /// `guid -> enclosureUrl -> title + "|" + pubDateEpochMs` (§7.2).
  public static func episodeIdentity(
    guid: String?, enclosureUrl: String?, title: String?, pubDate: EpochMs?
  ) -> String {
    if let g = guid?.trimmingCharacters(in: .whitespacesAndNewlines), !g.isEmpty { return g }
    if let e = enclosureUrl?.trimmingCharacters(in: .whitespacesAndNewlines), !e.isEmpty {
      return e
    }
    let t = (title ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
    return "\(t)|\(pubDate ?? 0)"
  }

  /// `"e_" + sha1Hex(feedKey + "\n" + identity)`.
  public static func episodeKey(feedKey: FeedKey, identity: String) -> EpisodeKey {
    "e_" + sha1Hex("\(feedKey)\n\(identity)")
  }

  /// `"f_" + sha1Hex(schemeLessCanonical(url))` (or `"l_" + sha1Hex(ref)` for local folders).
  public static func feedKey(_ rawUrl: String) throws -> FeedKey {
    let trimmed = rawUrl.trimmingCharacters(in: .whitespacesAndNewlines)
    if trimmed.hasPrefix(localFolderPrefix) {
      return "l_" + sha1Hex(String(trimmed.dropFirst(localFolderPrefix.count)))
    }
    return "f_" + sha1Hex(try schemeLessCanonical(trimmed))
  }

  /// Normalises podcast URL schemes (`feed://`, `pcast:`, `itpc://`, AntennaPod deeplinks,
  /// `subscribeonandroid.com/...`, protocol-relative and scheme-less URLs).
  public static func prepareUrl(_ rawUrl: String, baseUrl: String? = nil) throws -> String {
    let trimmed = rawUrl.trimmingCharacters(in: .whitespacesAndNewlines)
    if trimmed.isEmpty { throw MiniPodError(.invalidURL, "URL must not be empty") }
    if trimmed.hasPrefix(localFolderPrefix) { return trimmed }

    if let baseUrl, !baseUrl.trimmingCharacters(in: .whitespaces).isEmpty,
      trimmed.hasPrefix("/") || trimmed.hasPrefix("./") || trimmed.hasPrefix("../")
        || trimmed.hasPrefix("?")
    {
      let base = try prepareUrl(baseUrl)
      guard let resolved = URL(string: trimmed, relativeTo: URL(string: base))?.absoluteString
      else {
        throw MiniPodError(.invalidURL, "Invalid relative URL: \(trimmed)")
      }
      return resolved
    }

    let lower = trimmed.lowercased()
    for prefix in ["feed://", "pcast://", "pcast:", "itpc://", "itpc:", "antennapod-subscribe://"]
    where lower.hasPrefix(prefix) {
      return try prepareUrl(String(trimmed.dropFirst(prefix.count)))
    }
    if lower.contains("antennapod.org/deeplink/subscribe") {
      let normalized =
        lower.hasPrefix("http://") || lower.hasPrefix("https://") ? trimmed : "https://\(trimmed)"
      guard let comps = URLComponents(string: normalized),
        let target = comps.queryItems?.first(where: { $0.name == "url" })?.value, !target.isEmpty
      else {
        throw MiniPodError(
          .invalidURL, "AntennaPod subscribe deeplink is missing the \"url\" query parameter")
      }
      return try prepareUrl(target)
    }
    if let range = trimmed.range(of: "subscribeonandroid.com/", options: .caseInsensitive) {
      let rest = String(trimmed[range.upperBound...])
      let restLower = rest.lowercased()
      if ["http://", "https://", "feed://", "itpc://", "pcast:"].contains(where: {
        restLower.hasPrefix($0)
      }) {
        return try prepareUrl(rest)
      }
      var before = String(trimmed[..<range.lowerBound])
      if before.lowercased().hasSuffix("www.") { before.removeLast(4) }
      return try prepareUrl(before + rest)
    }
    if trimmed.hasPrefix("//") { return "https:\(trimmed)" }
    if !lower.hasPrefix("http://") && !lower.hasPrefix("https://") { return "http://\(trimmed)" }
    return trimmed
  }

  /// Scheme-less canonical identity: lowercase host, default ports and userinfo/fragment dropped,
  /// empty path segments collapsed (case preserved), query kept verbatim.
  public static func schemeLessCanonical(_ rawUrl: String) throws -> String {
    let prepared = try prepareUrl(rawUrl)
    guard let comps = URLComponents(string: prepared), let rawHost = comps.host, !rawHost.isEmpty
    else {
      throw MiniPodError(.invalidURL, "Invalid feed URL: \(rawUrl)")
    }
    let hostname = rawHost.lowercased()
    var host = hostname
    if let port = comps.port, port != 80, port != 443 { host += ":\(port)" }

    var resolved: [String] = []
    for seg in comps.percentEncodedPath.split(separator: "/", omittingEmptySubsequences: true) {
      if seg == "." { continue }
      if seg == ".." {
        _ = resolved.popLast()
      } else {
        resolved.append(String(seg))
      }
    }
    let path = resolved.joined(separator: "/")

    var query = ""
    if let q = prepared.firstIndex(of: "?") {
      let after = prepared[prepared.index(after: q)...]
      let end = after.firstIndex(of: "#") ?? after.endIndex
      query = String(after[..<end]).trimmingCharacters(in: .whitespaces)
    }
    return query.isEmpty ? "\(host)/\(path)" : "\(host)/\(path)?\(query)"
  }

  /// Generates a fresh random device id: `d_` + 32 lowercase hex chars.
  public static func newDeviceId() -> DeviceId {
    "d_" + UUID().uuidString.replacingOccurrences(of: "-", with: "").lowercased()
  }
}

public enum MimeTypes {
  private static let audioExtensions: Set<String> = [
    "mp3", "m4a", "aac", "ogg", "oga", "opus", "flac", "wav", "m4b", "mka", "wma",
  ]
  private static let videoExtensions: Set<String> = ["mp4", "m4v", "mov", "webm", "mkv", "3gp"]

  public static func mediaType(mime: String?, url: String?) -> MediaType {
    if let mime = mime?.lowercased() {
      if mime.hasPrefix("audio/") { return .audio }
      if mime.hasPrefix("video/") { return .video }
    }
    if let url, let ext = URL(string: url)?.pathExtension.lowercased(), !ext.isEmpty {
      if audioExtensions.contains(ext) { return .audio }
      if videoExtensions.contains(ext) { return .video }
    }
    return .unknown
  }

  public static func isMediaEnclosure(mime: String?, url: String?) -> Bool {
    mediaType(mime: mime, url: url) != .unknown
  }
}
