import Foundation

/// Lenient RFC-822 / RFC-1123 / ISO-8601 date parsing and iTunes duration parsing,
/// tolerant of the malformed dates commonly found in real-world podcast feeds.
public enum FeedDates {
  private final class Formatters: @unchecked Sendable {
    let lock = NSLock()
    let rfc822: [DateFormatter]
    let iso: [DateFormatter]

    init() {
      func make(_ format: String) -> DateFormatter {
        let f = DateFormatter()
        f.locale = Locale(identifier: "en_US_POSIX")
        f.timeZone = TimeZone(secondsFromGMT: 0)
        f.dateFormat = format
        return f
      }
      rfc822 = [
        "EEE, dd MMM yyyy HH:mm:ss Z",
        "EEE, dd MMM yyyy HH:mm:ss zzz",
        "EEE, d MMM yyyy HH:mm:ss Z",
        "EEE, dd MMM yyyy HH:mm Z",
        "EEE, dd MMM yyyy HH:mm zzz",
        "dd MMM yyyy HH:mm:ss Z",
        "d MMM yyyy HH:mm:ss Z",
        "dd MMM yyyy HH:mm:ss zzz",
        "EEE, dd MMM yy HH:mm:ss Z",
        "EEE, dd MMM yyyy HH:mm:ss",
        "EEE, dd MMM yyyy",
        "dd MMM yyyy",
        "EEEE, dd MMMM yyyy HH:mm:ss Z",
        "EEE, dd MMMM yyyy HH:mm:ss Z",
        "yyyy-MM-dd HH:mm:ss Z",
        "yyyy-MM-dd HH:mm:ss",
      ].map(make)
      iso = [
        "yyyy-MM-dd'T'HH:mm:ss.SSSXXXXX",
        "yyyy-MM-dd'T'HH:mm:ssXXXXX",
        "yyyy-MM-dd'T'HH:mm:ss.SSS",
        "yyyy-MM-dd'T'HH:mm:ss",
        "yyyy-MM-dd'T'HH:mmXXXXX",
        "yyyy-MM-dd",
      ].map(make)
    }
  }

  private static let formatters = Formatters()

  private static let timezoneAbbreviations: [String: String] = [
    "UT": "+0000", "UTC": "+0000", "GMT": "+0000", "Z": "+0000",
    "EST": "-0500", "EDT": "-0400", "CST": "-0600", "CDT": "-0500",
    "MST": "-0700", "MDT": "-0600", "PST": "-0800", "PDT": "-0700",
    "BST": "+0100", "CET": "+0100", "CEST": "+0200", "JST": "+0900",
    "AEST": "+1000", "AEDT": "+1100",
  ]

  /// Parses an RSS `pubDate` / Atom `published` / DC `date` string into epoch ms.
  public static func parse(_ raw: String?) -> EpochMs? {
    guard var text = raw?.trimmingCharacters(in: .whitespacesAndNewlines), !text.isEmpty else {
      return nil
    }
    text = text.replacingOccurrences(of: "  ", with: " ")
    // Normalise named time zones to numeric offsets ("... 10:00:00 PST" -> "... -0800").
    if let lastSpace = text.lastIndex(of: " ") {
      let tz = String(text[text.index(after: lastSpace)...]).uppercased()
      if let offset = timezoneAbbreviations[tz] {
        text = String(text[..<lastSpace]) + " " + offset
      }
    }
    // Some feeds use "+05:30" style offsets in RFC-822 dates.
    if text.contains(","), text.count > 6 {
      let tail = text.suffix(6)
      if tail.first == "+" || tail.first == "-", tail.dropFirst(3).first == ":" {
        text = String(text.dropLast(6)) + tail.replacingOccurrences(of: ":", with: "")
      }
    }
    let f = formatters
    f.lock.lock()
    defer { f.lock.unlock() }
    let candidates =
      text.contains("T") && text.first?.isNumber == true ? f.iso + f.rfc822 : f.rfc822 + f.iso
    for formatter in candidates {
      if let date = formatter.date(from: text) {
        return SafeTime.ms(fromSeconds: date.timeIntervalSince1970)
      }
    }
    // Strip a bogus weekday prefix ("Thu, 31 Feb ..." / mismatched day names) and retry.
    if let comma = text.firstIndex(of: ",") {
      let rest = text[text.index(after: comma)...].trimmingCharacters(in: .whitespaces)
      for formatter in f.rfc822 where !formatter.dateFormat.hasPrefix("EEE") {
        if let date = formatter.date(from: rest) {
          return SafeTime.ms(fromSeconds: date.timeIntervalSince1970)
        }
      }
    }
    return nil
  }

  /// Formats epoch ms as RFC-822 (used by OPML `dateCreated`).
  public static func rfc822String(_ ms: EpochMs) -> String {
    let f = formatters
    f.lock.lock()
    defer { f.lock.unlock() }
    return f.rfc822[0].string(from: Date(timeIntervalSince1970: TimeInterval(ms) / 1000))
  }

  /// Parses `<itunes:duration>` (`"HH:MM:SS"`, `"MM:SS"`, `"SSSS"`, `"1:02:03.5"`, `"PT1H2M"`) to ms.
  public static func parseDurationMs(_ raw: String?) -> Int64? {
    guard let text = raw?.trimmingCharacters(in: .whitespacesAndNewlines), !text.isEmpty else {
      return nil
    }
    if text.uppercased().hasPrefix("PT") { return parseISODuration(text.uppercased()) }
    let parts = text.split(separator: ":", omittingEmptySubsequences: false).map {
      $0.trimmingCharacters(in: .whitespaces)
    }
    guard !parts.isEmpty, parts.count <= 3 else { return nil }
    var total = 0.0
    for part in parts {
      guard let value = Double(part), value >= 0, value.isFinite else { return nil }
      total = total * 60 + value
    }
    guard let ms = SafeTime.ms(fromSeconds: total), ms > 0 else { return nil }
    return ms
  }

  private static func parseISODuration(_ text: String) -> Int64? {
    var number = ""
    var total = 0.0
    for ch in text.dropFirst(2) {
      if ch.isNumber || ch == "." {
        number.append(ch)
        continue
      }
      guard let value = Double(number) else { return nil }
      switch ch {
      case "H": total += value * 3600
      case "M": total += value * 60
      case "S": total += value
      default: return nil
      }
      number = ""
    }
    return total > 0 ? SafeTime.ms(fromSeconds: total) : nil
  }

  /// Parses a timestamp like `"00:01:02.500"`, `"01:02,5"`, `"62.5"` (chapters / transcripts) to ms.
  public static func parseTimestampMs(_ raw: String) -> Int64? {
    let text = raw.trimmingCharacters(in: .whitespacesAndNewlines).replacingOccurrences(
      of: ",", with: ".")
    guard !text.isEmpty else { return nil }
    let parts = text.split(separator: ":", omittingEmptySubsequences: false)
    guard parts.count <= 3 else { return nil }
    var total = 0.0
    for part in parts {
      guard let v = Double(part), v >= 0 else { return nil }
      total = total * 60 + v
    }
    return SafeTime.ms(fromSeconds: total)
  }
}
