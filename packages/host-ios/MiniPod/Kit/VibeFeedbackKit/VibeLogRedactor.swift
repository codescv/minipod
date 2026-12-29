// Copyright 2026 Google LLC

import Foundation

/// Unified idempotent secret and session-token redactor for Vibe iOS diagnostic logs.
///
/// Invariant: `redact(redact(x)) == redact(x)` for all inputs.
public enum VibeLogRedactor {
  private static let wifiPasswordRegex = try! NSRegularExpression(
    pattern: #"(?i)(WIFI:(?:(?:\\.|[^;\\\r\n])*;)*?P:)((?:\\.|[^;\\\r\n])++)(;|\r|\n|$)"#,
    options: []
  )

  private static let authHeaderRegex = try! NSRegularExpression(
    pattern: #"(?i)(Authorization[ \t]*:[ \t]*(?:Bearer|Basic)[ \t]+)((?:(?!\\n)[^\s,;"'])++)"#,
    options: []
  )

  private static let bearerBasicRegex = try! NSRegularExpression(
    pattern: #"(?i)((?:\b|(?<=\\n))(?:Bearer|Basic)[ \t]+)([A-Za-z0-9\-._~+/=]{8,})"#,
    options: []
  )

  private static let urlCredentialsRegex = try! NSRegularExpression(
    pattern: #"(?i)((?:https?|ftps?|webdavs?|wss?)://)([^/\s:@]+):([^/\s@]+)@"#,
    options: []
  )

  private static let secretKeyBody =
    #"(?:[A-Za-z0-9]+[._-])*(?:pass|password|passwd|pwd|passphrase|psk|secret|client[_-]secret|access[_-]token|refresh[_-]token|id[_-]token|api[_-]key|apikey|x[_-]api[_-]key|x[_-]goog[_-]api[_-]key|pin)"#

  private static let jsonSecretRegex = try! NSRegularExpression(
    pattern: #"(?i)(""# + secretKeyBody + #""\s*:\s*")((?:\\.|[^"\\])++)(")"#,
    options: []
  )

  private static let singleQuotedDictSecretRegex = try! NSRegularExpression(
    pattern: #"(?i)('"# + secretKeyBody + #"'\s*:\s*')((?:\\.|[^'\\])++)(')"#,
    options: []
  )

  private static let quotedKVSecretRegex = try! NSRegularExpression(
    pattern:
      #"(?i)(?:(?<![A-Za-z0-9_"'.-])|(?<=\\n))("# + secretKeyBody
      + #"[ \t]*[=:][ \t]*)(?:(")((?:\\.|[^"\\])++)(")|(')((?:\\.|[^'\\])++)('))"#,
    options: []
  )

  private static let kvSecretRegex = try! NSRegularExpression(
    pattern:
      #"(?i)(?:(?<![A-Za-z0-9_"'.-])|(?<=\\n))("# + secretKeyBody
      + #"[ \t]*[=:][ \t]*)(?!<redacted>)((?:(?!\\n)[^\s&#;,)"'])++)"#,
    options: []
  )

  private static let querySecretRegex = try! NSRegularExpression(
    pattern:
      #"(?i)(?<=[?&])((?:key|api_key|apikey|access_token|refresh_token|id_token|client_secret|password|passwd|pwd|secret|code)=)(?!<redacted>)((?:(?!\\n)[^\s&#;,)"'])++)"#,
    options: []
  )

  private static let googleApiKeyRegex = try! NSRegularExpression(
    pattern: #"(?:\b|(?<=\\n))AIza[0-9A-Za-z_-]{20,}"#,
    options: []
  )

  private static let jsonTokenRegex = try! NSRegularExpression(
    pattern: #"(?i)("(?:tok|token)"\s*:\s*")((?:\\.|[^"\\])++)(")"#,
    options: []
  )

  private static let singleQuotedDictTokenRegex = try! NSRegularExpression(
    pattern: #"(?i)('(?:tok|token)'\s*:\s*')((?:\\.|[^'\\])++)(')"#,
    options: []
  )

  private static let quotedKVTokenRegex = try! NSRegularExpression(
    pattern:
      #"(?i)(?:(?<![A-Za-z0-9_"'.-])|(?<=\\n))((?:tok|token)[ \t]*[=:][ \t]*)(?:(")((?:\\.|[^"\\])++)(")|(')((?:\\.|[^'\\])++)('))"#,
    options: []
  )

  private static let kvTokenRegex = try! NSRegularExpression(
    pattern:
      #"(?i)(?:(?<![A-Za-z0-9_"'.-])|(?<=\\n))((?:tok|token)[ \t]*=[ \t]*)((?:(?!\\n)[^\s&#;,)"'])++)"#,
    options: []
  )

  /// Truncates a session or announce token to a safe 4-character prefix (`abcd…`) for correlation
  /// without leaking full tokens (`count <= 4` -> `…`).
  public static func tokenPrefix(_ raw: String?) -> String {
    guard let trimmed = raw?.trimmingCharacters(in: .whitespacesAndNewlines), !trimmed.isEmpty
    else { return "none" }
    if trimmed == "…" || trimmed == "<redacted>" || trimmed == "none" { return trimmed }
    if trimmed.hasSuffix("…") && trimmed.count <= 5 { return trimmed }
    if trimmed.count > 4 {
      return String(trimmed.prefix(4)) + "…"
    }
    return "…"
  }

  /// Redacts all supported secret and token classes. Strictly idempotent across repeated calls.
  public static func redact(_ input: String) -> String {
    guard !input.isEmpty else { return input }
    var text = input

    text = replaceRegex(wifiPasswordRegex, in: text) { ns, match in
      let prefix = ns.substring(with: match.range(at: 1))
      let suffix = ns.substring(with: match.range(at: 3))
      return "\(prefix)<redacted>\(suffix)"
    }
    text = replaceRegex(authHeaderRegex, in: text) { ns, match in
      let prefix = ns.substring(with: match.range(at: 1))
      return "\(prefix)<redacted>"
    }
    text = replaceRegex(bearerBasicRegex, in: text) { ns, match in
      let prefix = ns.substring(with: match.range(at: 1))
      return "\(prefix)<redacted>"
    }
    text = replaceRegex(urlCredentialsRegex, in: text) { ns, match in
      let scheme = ns.substring(with: match.range(at: 1))
      let user = ns.substring(with: match.range(at: 2))
      return "\(scheme)\(user):<redacted>@"
    }
    text = replaceRegex(jsonSecretRegex, in: text) { ns, match in
      let prefix = ns.substring(with: match.range(at: 1))
      let suffix = ns.substring(with: match.range(at: 3))
      return "\(prefix)<redacted>\(suffix)"
    }
    text = replaceRegex(singleQuotedDictSecretRegex, in: text) { ns, match in
      let prefix = ns.substring(with: match.range(at: 1))
      let suffix = ns.substring(with: match.range(at: 3))
      return "\(prefix)<redacted>\(suffix)"
    }
    text = replaceRegex(quotedKVSecretRegex, in: text) { ns, match in
      let prefix = ns.substring(with: match.range(at: 1))
      if match.range(at: 2).location != NSNotFound {
        let openQ = ns.substring(with: match.range(at: 2))
        let closeQ = ns.substring(with: match.range(at: 4))
        return "\(prefix)\(openQ)<redacted>\(closeQ)"
      }
      let openQ = ns.substring(with: match.range(at: 5))
      let closeQ = ns.substring(with: match.range(at: 7))
      return "\(prefix)\(openQ)<redacted>\(closeQ)"
    }
    text = replaceRegex(kvSecretRegex, in: text) { ns, match in
      let prefix = ns.substring(with: match.range(at: 1))
      return "\(prefix)<redacted>"
    }
    text = replaceRegex(querySecretRegex, in: text) { ns, match in
      let prefix = ns.substring(with: match.range(at: 1))
      return "\(prefix)<redacted>"
    }
    text = replaceRegex(googleApiKeyRegex, in: text) { _, _ in
      "<redacted>"
    }
    text = replaceRegex(jsonTokenRegex, in: text) { ns, match in
      let prefix = ns.substring(with: match.range(at: 1))
      let value = ns.substring(with: match.range(at: 2))
      let suffix = ns.substring(with: match.range(at: 3))
      return "\(prefix)\(tokenPrefix(value))\(suffix)"
    }
    text = replaceRegex(singleQuotedDictTokenRegex, in: text) { ns, match in
      let prefix = ns.substring(with: match.range(at: 1))
      let value = ns.substring(with: match.range(at: 2))
      let suffix = ns.substring(with: match.range(at: 3))
      return "\(prefix)\(tokenPrefix(value))\(suffix)"
    }
    text = replaceRegex(quotedKVTokenRegex, in: text) { ns, match in
      let prefix = ns.substring(with: match.range(at: 1))
      if match.range(at: 2).location != NSNotFound {
        let openQ = ns.substring(with: match.range(at: 2))
        let value = ns.substring(with: match.range(at: 3))
        let closeQ = ns.substring(with: match.range(at: 4))
        return "\(prefix)\(openQ)\(tokenPrefix(value))\(closeQ)"
      }
      let openQ = ns.substring(with: match.range(at: 5))
      let value = ns.substring(with: match.range(at: 6))
      let closeQ = ns.substring(with: match.range(at: 7))
      return "\(prefix)\(openQ)\(tokenPrefix(value))\(closeQ)"
    }
    text = replaceRegex(kvTokenRegex, in: text) { ns, match in
      let prefix = ns.substring(with: match.range(at: 1))
      let value = ns.substring(with: match.range(at: 2))
      return "\(prefix)\(tokenPrefix(value))"
    }
    return text
  }

  private static func replaceRegex(
    _ regex: NSRegularExpression,
    in text: String,
    transform: (NSString, NSTextCheckingResult) -> String
  ) -> String {
    let ns = text as NSString
    let matches = regex.matches(
      in: text, options: [], range: NSRange(location: 0, length: ns.length))
    guard !matches.isEmpty else { return text }
    var out = ""
    out.reserveCapacity(text.count)
    var cursor = 0
    for match in matches {
      if match.range.location > cursor {
        out.append(
          ns.substring(with: NSRange(location: cursor, length: match.range.location - cursor)))
      }
      out.append(transform(ns, match))
      cursor = match.range.location + match.range.length
    }
    if cursor < ns.length {
      out.append(ns.substring(from: cursor))
    }
    return out
  }
}
