import Foundation

/// Podcasting 2.0 JSON chapters (`<podcast:chapters type="application/json+chapters">`),
/// Podlove Simple Chapters normalisation, and chapter navigation math.
public enum ChapterParser {
  /// Parses `application/json+chapters` documents (spec v1.x). Chapters with `toc: false`
  /// are excluded from navigation, matching MiniPod / AntennaPod.
  public static func parsePodcastIndexJSON(_ data: Data) throws -> [Chapter] {
    guard let root = try JSONSerialization.jsonObject(with: data) as? [String: Any],
      let list = root["chapters"] as? [[String: Any]]
    else {
      throw MiniPodError(.feedParse, "Chapters JSON has no \"chapters\" array")
    }
    var out: [Chapter] = []
    for item in list {
      if let toc = item["toc"] as? Bool, toc == false { continue }
      guard let start = number(item["startTime"]), start >= 0,
        let startMs = SafeTime.ms(fromSeconds: start)
      else { continue }
      let end = number(item["endTime"])
      let title = (item["title"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
      out.append(
        Chapter(
          startMs: startMs,
          endMs: end.flatMap { SafeTime.ms(fromSeconds: $0) },
          title: title,
          url: item["url"] as? String,
          imageUrl: item["img"] as? String,
          source: .podcastIndexJSON))
    }
    return normalize(out)
  }

  private static func number(_ any: Any?) -> Double? {
    if let d = any as? Double { return d.isFinite ? d : nil }
    if let i = any as? Int { return Double(i) }
    if let s = any as? String { return Double(s) }
    return nil
  }

  /// Sorts by start, drops duplicate starts, and fills `endMs` from the next chapter / duration.
  public static func normalize(_ chapters: [Chapter], durationMs: Int64? = nil) -> [Chapter] {
    var sorted = chapters.sorted { $0.startMs < $1.startMs }
    var deduped: [Chapter] = []
    for c in sorted where deduped.last?.startMs != c.startMs { deduped.append(c) }
    sorted = deduped
    for i in sorted.indices {
      let nextStart = i + 1 < sorted.count ? sorted[i + 1].startMs : durationMs
      if let nextStart, sorted[i].endMs == nil || sorted[i].endMs! > nextStart {
        sorted[i].endMs = nextStart
      }
    }
    return sorted
  }

  /// Index of the chapter containing `positionMs`, or `nil` before the first chapter.
  public static func currentIndex(_ chapters: [Chapter], positionMs: Int64) -> Int? {
    var lo = 0
    var hi = chapters.count - 1
    var found: Int?
    while lo <= hi {
      let mid = (lo + hi) / 2
      if chapters[mid].startMs <= positionMs {
        found = mid
        lo = mid + 1
      } else {
        hi = mid - 1
      }
    }
    return found
  }

  /// Seek target for "next chapter" (nil when already in the last chapter).
  public static func nextChapterStart(_ chapters: [Chapter], positionMs: Int64) -> Int64? {
    chapters.first(where: { $0.startMs > positionMs })?.startMs
  }

  /// Seek target for "previous chapter": restart the current chapter unless within the first
  /// 3 seconds of it, in which case jump to the previous one (Apple Podcasts / AntennaPod UX).
  public static func previousChapterStart(_ chapters: [Chapter], positionMs: Int64) -> Int64 {
    guard let idx = currentIndex(chapters, positionMs: positionMs) else { return 0 }
    if positionMs - chapters[idx].startMs > 3_000 || idx == 0 { return chapters[idx].startMs }
    return chapters[idx - 1].startMs
  }
}

/// One transcript cue.
public struct TranscriptSegment: Codable, Sendable, Equatable, Hashable {
  public var startMs: Int64
  public var endMs: Int64
  public var speaker: String?
  public var text: String

  public init(startMs: Int64, endMs: Int64, speaker: String? = nil, text: String) {
    self.startMs = startMs
    self.endMs = endMs
    self.speaker = speaker
    self.text = text
  }
}

/// `<podcast:transcript>` parsers: SubRip (`application/srt`, `application/x-subrip`),
/// WebVTT (`text/vtt`), Podcasting 2.0 JSON (`application/json`) and HTML/plain fallback.
public enum TranscriptParser {
  public enum Format: Equatable, Sendable {
    case srt, vtt, json, html, plain
  }

  public static func format(forMime mime: String, url: String? = nil, sample: String? = nil)
    -> Format
  {
    let m = mime.lowercased()
    if m.contains("json") { return .json }
    if m.contains("vtt") { return .vtt }
    if m.contains("srt") || m.contains("subrip") { return .srt }
    if m.contains("html") { return .html }
    if let ext = url.flatMap({ URL(string: $0)?.pathExtension.lowercased() }) {
      switch ext {
      case "json": return .json
      case "vtt": return .vtt
      case "srt": return .srt
      case "html", "htm": return .html
      default: break
      }
    }
    if let sample {
      let t = sample.trimmingCharacters(in: .whitespacesAndNewlines)
      if t.hasPrefix("WEBVTT") { return .vtt }
      if t.hasPrefix("{") { return .json }
      if t.contains("-->") { return .srt }
    }
    return .plain
  }

  public static func parse(_ text: String, format: Format) throws -> [TranscriptSegment] {
    switch format {
    case .srt: return parseSRT(text)
    case .vtt: return parseVTT(text)
    case .json: return try parseJSON(Data(text.utf8))
    case .html:
      let plain = HTMLSanitizer.plainText(text)
      return plain.isEmpty ? [] : [TranscriptSegment(startMs: 0, endMs: 0, text: plain)]
    case .plain:
      let t = text.trimmingCharacters(in: .whitespacesAndNewlines)
      return t.isEmpty ? [] : [TranscriptSegment(startMs: 0, endMs: 0, text: t)]
    }
  }

  private static func blocks(_ text: String) -> [[String]] {
    let normalized = text.replacingOccurrences(of: "\r\n", with: "\n").replacingOccurrences(
      of: "\r", with: "\n")
    var result: [[String]] = []
    var current: [String] = []
    for line in normalized.components(separatedBy: "\n") {
      if line.trimmingCharacters(in: .whitespaces).isEmpty {
        if !current.isEmpty { result.append(current) }
        current = []
      } else {
        current.append(line)
      }
    }
    if !current.isEmpty { result.append(current) }
    return result
  }

  private static func parseTiming(_ line: String) -> (Int64, Int64)? {
    let parts = line.components(separatedBy: "-->")
    guard parts.count == 2 else { return nil }
    let startText = parts[0].trimmingCharacters(in: .whitespaces)
    // VTT cue settings follow the end timestamp after whitespace.
    let endText =
      parts[1].trimmingCharacters(in: .whitespaces).split(separator: " ").first.map(
        String.init) ?? ""
    guard let s = FeedDates.parseTimestampMs(startText), let e = FeedDates.parseTimestampMs(endText)
    else { return nil }
    return (s, max(s, e))
  }

  /// Strips inline markup (`<i>`, `<b>`, `<c.color>`, `{\an8}`) from a cue line.
  private static func stripCueTags(_ s: String) -> String {
    var out = s.replacingOccurrences(of: "<[^>]+>", with: "", options: .regularExpression)
    out = out.replacingOccurrences(of: "\\{\\\\[^}]*\\}", with: "", options: .regularExpression)
    return HTMLSanitizer.decodeEntities(out).trimmingCharacters(in: .whitespaces)
  }

  public static func parseSRT(_ text: String) -> [TranscriptSegment] {
    var out: [TranscriptSegment] = []
    for block in blocks(text) {
      guard let timingIdx = block.firstIndex(where: { $0.contains("-->") }),
        case (let s, let e)? = parseTiming(block[timingIdx])
      else { continue }
      let lines = block[(timingIdx + 1)...].map(stripCueTags).filter { !$0.isEmpty }
      guard !lines.isEmpty else { continue }
      let (speaker, body) = splitSpeaker(lines.joined(separator: " "))
      out.append(TranscriptSegment(startMs: s, endMs: e, speaker: speaker, text: body))
    }
    return out.sorted { $0.startMs < $1.startMs }
  }

  public static func parseVTT(_ text: String) -> [TranscriptSegment] {
    var out: [TranscriptSegment] = []
    for block in blocks(text) {
      guard let first = block.first else { continue }
      if first.hasPrefix("WEBVTT") || first.hasPrefix("NOTE") || first.hasPrefix("STYLE")
        || first.hasPrefix("REGION")
      {
        // A header block might still contain a cue if no blank line followed it.
        if !block.contains(where: { $0.contains("-->") }) || first.hasPrefix("NOTE") { continue }
      }
      guard let timingIdx = block.firstIndex(where: { $0.contains("-->") }),
        case (let s, let e)? = parseTiming(block[timingIdx])
      else { continue }
      var speaker: String?
      var lines: [String] = []
      for raw in block[(timingIdx + 1)...] {
        if speaker == nil, let range = raw.range(of: "<v[ .][^>]*>", options: .regularExpression) {
          let tag = raw[range]
          let name = tag.dropFirst(2).dropLast().trimmingCharacters(in: .whitespaces)
          // `<v.loud Esme>` -> "Esme"
          speaker = name.split(separator: " ").dropFirst(name.hasPrefix(".") ? 1 : 0).joined(
            separator: " ")
          if speaker?.isEmpty == true { speaker = nil }
        }
        let cleaned = stripCueTags(raw)
        if !cleaned.isEmpty { lines.append(cleaned) }
      }
      guard !lines.isEmpty else { continue }
      var body = lines.joined(separator: " ")
      if speaker == nil {
        let split = splitSpeaker(body)
        speaker = split.0
        body = split.1
      }
      out.append(TranscriptSegment(startMs: s, endMs: e, speaker: speaker, text: body))
    }
    return out.sorted { $0.startMs < $1.startMs }
  }

  /// "SPEAKER: text" heuristics (short leading label followed by a colon).
  private static func splitSpeaker(_ line: String) -> (String?, String) {
    guard let colon = line.firstIndex(of: ":") else { return (nil, line) }
    let label = line[..<colon].trimmingCharacters(in: .whitespaces)
    let rest = line[line.index(after: colon)...].trimmingCharacters(in: .whitespaces)
    if !label.isEmpty, label.count <= 32, !label.contains(where: { $0.isNumber }), !rest.isEmpty,
      label.split(separator: " ").count <= 4
    {
      return (label, rest)
    }
    return (nil, line)
  }

  public static func parseJSON(_ data: Data) throws -> [TranscriptSegment] {
    guard let root = try JSONSerialization.jsonObject(with: data) as? [String: Any],
      let segments = root["segments"] as? [[String: Any]]
    else {
      throw MiniPodError(.feedParse, "Transcript JSON has no \"segments\" array")
    }
    var out: [TranscriptSegment] = []
    for seg in segments {
      guard let body = (seg["body"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines),
        !body.isEmpty
      else { continue }
      let start = (seg["startTime"] as? Double) ?? Double(seg["startTime"] as? Int ?? 0)
      let end = (seg["endTime"] as? Double) ?? Double(seg["endTime"] as? Int ?? 0)
      guard let startMs = SafeTime.ms(fromSeconds: start), startMs >= 0,
        let endMs = SafeTime.ms(fromSeconds: max(start, end))
      else { continue }
      let speaker = (seg["speaker"] as? String).flatMap { $0.isEmpty ? nil : $0 }
      out.append(
        TranscriptSegment(
          startMs: startMs, endMs: endMs, speaker: speaker, text: body))
    }
    return mergeWordLevel(out.sorted { $0.startMs < $1.startMs })
  }

  /// Many hosts emit word-level JSON segments; merge consecutive same-speaker words into
  /// sentence-sized cues (break on sentence punctuation, speaker change, or > 2 s gaps).
  static func mergeWordLevel(_ segments: [TranscriptSegment]) -> [TranscriptSegment] {
    let wordLevel = segments.count > 8 && segments.allSatisfy { !$0.text.contains(" ") }
    guard wordLevel else { return segments }
    var out: [TranscriptSegment] = []
    for seg in segments {
      if var last = out.last, last.speaker == seg.speaker, seg.startMs - last.endMs < 2_000,
        !(last.text.hasSuffix(".") || last.text.hasSuffix("?") || last.text.hasSuffix("!")),
        last.text.count < 240
      {
        last.text += " " + seg.text
        last.endMs = max(last.endMs, seg.endMs)
        out[out.count - 1] = last
      } else {
        out.append(seg)
      }
    }
    return out
  }

  /// Index of the active cue at `positionMs` (last cue whose start <= position).
  public static func activeIndex(_ segments: [TranscriptSegment], positionMs: Int64) -> Int? {
    var lo = 0
    var hi = segments.count - 1
    var found: Int?
    while lo <= hi {
      let mid = (lo + hi) / 2
      if segments[mid].startMs <= positionMs {
        found = mid
        lo = mid + 1
      } else {
        hi = mid - 1
      }
    }
    return found
  }
}
