import Foundation

/// Show-notes HTML sanitiser (whitelist-based, no WebKit) producing safe HTML, plain text, or a
/// styled `AttributedString` (bold / italic / code / links / lists / headings / paragraphs).
public enum HTMLSanitizer {
  public enum Token: Equatable, Sendable {
    case text(String)
    case start(name: String, attributes: [String: String], selfClosing: Bool)
    case end(name: String)
  }

  static let allowedTags: Set<String> = [
    "p", "br", "a", "b", "strong", "i", "em", "u", "ul", "ol", "li", "h1", "h2", "h3", "h4", "h5",
    "h6", "blockquote", "code", "pre", "div", "span", "hr",
  ]
  static let droppedWithContent: Set<String> = [
    "script", "style", "iframe", "object", "embed", "noscript", "template", "svg", "form",
    "head", "title",
  ]
  static let blockTags: Set<String> = [
    "p", "div", "ul", "ol", "li", "h1", "h2", "h3", "h4", "h5", "h6", "blockquote", "pre", "hr",
    "tr", "table", "section", "article", "header", "footer",
  ]

  // MARK: Tokenizer

  public static func tokenize(_ html: String) -> [Token] {
    var tokens: [Token] = []
    let chars = Array(html.unicodeScalars)
    var i = 0
    var text = String.UnicodeScalarView()

    func flushText() {
      if !text.isEmpty {
        tokens.append(.text(decodeEntities(String(text))))
        text = String.UnicodeScalarView()
      }
    }

    func hasPrefix(_ s: String, at idx: Int) -> Bool {
      let scalars = Array(s.unicodeScalars)
      guard idx + scalars.count <= chars.count else { return false }
      for (k, c) in scalars.enumerated() where chars[idx + k] != c { return false }
      return true
    }

    while i < chars.count {
      let c = chars[i]
      if c != "<" {
        text.append(c)
        i += 1
        continue
      }
      if hasPrefix("<!--", at: i) {
        flushText()
        var j = i + 4
        while j < chars.count && !hasPrefix("-->", at: j) { j += 1 }
        i = min(chars.count, j + 3)
        continue
      }
      if hasPrefix("<![CDATA[", at: i) {
        var j = i + 9
        var cdata = String.UnicodeScalarView()
        while j < chars.count && !hasPrefix("]]>", at: j) {
          cdata.append(chars[j])
          j += 1
        }
        flushText()
        tokens.append(.text(String(cdata)))
        i = min(chars.count, j + 3)
        continue
      }
      // Find the end of the tag, respecting quoted attribute values.
      var j = i + 1
      var quote: Unicode.Scalar?
      while j < chars.count {
        let d = chars[j]
        if let q = quote {
          if d == q { quote = nil }
        } else if d == "\"" || d == "'" {
          quote = d
        } else if d == ">" {
          break
        }
        j += 1
      }
      guard j < chars.count else {
        // Unterminated '<' -> treat as text.
        text.append(c)
        i += 1
        continue
      }
      let inner = String(String.UnicodeScalarView(chars[(i + 1)..<j]))
      i = j + 1
      if inner.hasPrefix("!") || inner.hasPrefix("?") { continue }
      guard let first = inner.unicodeScalars.first,
        first == "/" || CharacterSet.letters.contains(first)
      else {
        text.append(contentsOf: "<\(inner)>".unicodeScalars)
        continue
      }
      flushText()
      if inner.hasPrefix("/") {
        let name =
          inner.dropFirst().trimmingCharacters(in: .whitespacesAndNewlines)
          .split(whereSeparator: { $0 == " " || $0 == "\n" || $0 == "\t" }).first.map(String.init)?
          .lowercased() ?? ""
        tokens.append(.end(name: name))
      } else {
        let (name, attrs, selfClosing) = parseTag(inner)
        tokens.append(.start(name: name, attributes: attrs, selfClosing: selfClosing))
      }
    }
    flushText()
    return tokens
  }

  static func parseTag(_ inner: String) -> (String, [String: String], Bool) {
    var body = inner
    var selfClosing = false
    if body.hasSuffix("/") {
      selfClosing = true
      body.removeLast()
    }
    let scalars = Array(body.unicodeScalars)
    var idx = 0
    var name = String.UnicodeScalarView()
    while idx < scalars.count && !CharacterSet.whitespacesAndNewlines.contains(scalars[idx]) {
      name.append(scalars[idx])
      idx += 1
    }
    var attrs: [String: String] = [:]
    while idx < scalars.count {
      while idx < scalars.count && CharacterSet.whitespacesAndNewlines.contains(scalars[idx]) {
        idx += 1
      }
      var key = String.UnicodeScalarView()
      while idx < scalars.count && scalars[idx] != "="
        && !CharacterSet.whitespacesAndNewlines.contains(scalars[idx])
      {
        key.append(scalars[idx])
        idx += 1
      }
      while idx < scalars.count && CharacterSet.whitespacesAndNewlines.contains(scalars[idx]) {
        idx += 1
      }
      var value = ""
      if idx < scalars.count && scalars[idx] == "=" {
        idx += 1
        while idx < scalars.count && CharacterSet.whitespacesAndNewlines.contains(scalars[idx]) {
          idx += 1
        }
        if idx < scalars.count && (scalars[idx] == "\"" || scalars[idx] == "'") {
          let q = scalars[idx]
          idx += 1
          var v = String.UnicodeScalarView()
          while idx < scalars.count && scalars[idx] != q {
            v.append(scalars[idx])
            idx += 1
          }
          idx += 1
          value = String(v)
        } else {
          var v = String.UnicodeScalarView()
          while idx < scalars.count && !CharacterSet.whitespacesAndNewlines.contains(scalars[idx]) {
            v.append(scalars[idx])
            idx += 1
          }
          value = String(v)
        }
      }
      if !key.isEmpty { attrs[String(key).lowercased()] = decodeEntities(value) }
    }
    return (String(name).lowercased(), attrs, selfClosing)
  }

  // MARK: Entities

  static let namedEntities: [String: String] = [
    "amp": "&", "lt": "<", "gt": ">", "quot": "\"", "apos": "'", "nbsp": "\u{00A0}",
    "mdash": "—", "ndash": "–", "hellip": "…", "lsquo": "‘", "rsquo": "’", "ldquo": "“",
    "rdquo": "”", "copy": "©", "reg": "®", "trade": "™", "bull": "•", "middot": "·",
    "eacute": "é", "egrave": "è", "aacute": "á", "agrave": "à", "uuml": "ü", "ouml": "ö",
    "auml": "ä", "szlig": "ß", "ccedil": "ç", "euro": "€", "pound": "£", "yen": "¥",
    "times": "×", "deg": "°", "laquo": "«", "raquo": "»", "iexcl": "¡", "iquest": "¿",
  ]

  public static func decodeEntities(_ s: String) -> String {
    guard s.contains("&") else { return s }
    var out = ""
    out.reserveCapacity(s.count)
    var idx = s.startIndex
    while idx < s.endIndex {
      let ch = s[idx]
      guard ch == "&", let semi = s[idx...].prefix(12).firstIndex(of: ";") else {
        out.append(ch)
        idx = s.index(after: idx)
        continue
      }
      let entity = String(s[s.index(after: idx)..<semi])
      var replacement: String?
      if entity.hasPrefix("#x") || entity.hasPrefix("#X") {
        if let code = UInt32(entity.dropFirst(2), radix: 16), let sc = Unicode.Scalar(code) {
          replacement = String(Character(sc))
        }
      } else if entity.hasPrefix("#") {
        if let code = UInt32(entity.dropFirst()), let sc = Unicode.Scalar(code) {
          replacement = String(Character(sc))
        }
      } else {
        replacement = namedEntities[entity] ?? namedEntities[entity.lowercased()]
      }
      if let replacement {
        out += replacement
        idx = s.index(after: semi)
      } else {
        out.append(ch)
        idx = s.index(after: idx)
      }
    }
    return out
  }

  static func escape(_ s: String) -> String {
    s.replacingOccurrences(of: "&", with: "&amp;").replacingOccurrences(of: "<", with: "&lt;")
      .replacingOccurrences(of: ">", with: "&gt;").replacingOccurrences(of: "\"", with: "&quot;")
  }

  /// Only `http(s)`, `mailto` and podcast-relative fragment links survive.
  public static func isSafeHref(_ href: String) -> Bool {
    let lower = href.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    return lower.hasPrefix("http://") || lower.hasPrefix("https://") || lower.hasPrefix("mailto:")
  }

  // MARK: Sanitised HTML

  /// Returns whitelist-sanitised HTML: scripts/styles/iframes removed with their content,
  /// event-handler attributes and `javascript:` links stripped, unknown tags unwrapped.
  public static func sanitize(_ html: String) -> String {
    var out = ""
    var dropDepth = 0
    var dropName: String?
    for token in tokenize(html) {
      switch token {
      case .text(let t):
        if dropDepth == 0 { out += escape(t) }
      case .start(let name, let attrs, let selfClosing):
        if dropDepth > 0 {
          if name == dropName && !selfClosing { dropDepth += 1 }
          continue
        }
        if droppedWithContent.contains(name) {
          if !selfClosing {
            dropDepth = 1
            dropName = name
          }
          continue
        }
        guard allowedTags.contains(name) else { continue }
        if name == "a" {
          if let href = attrs["href"], isSafeHref(href) {
            out += "<a href=\"\(escape(href.trimmingCharacters(in: .whitespaces)))\">"
          } else {
            out += "<a>"
          }
        } else if name == "br" || name == "hr" {
          out += "<\(name)/>"
        } else {
          out += "<\(name)>"
        }
      case .end(let name):
        if dropDepth > 0 {
          if name == dropName {
            dropDepth -= 1
            if dropDepth == 0 { dropName = nil }
          }
          continue
        }
        if allowedTags.contains(name) && name != "br" && name != "hr" { out += "</\(name)>" }
      }
    }
    return out
  }

  // MARK: Plain text & attributed

  /// One styled run of rendered show notes.
  public struct Run: Equatable, Sendable {
    public var text: String
    public var bold: Bool
    public var italic: Bool
    public var code: Bool
    public var link: String?
    public var heading: Bool
  }

  /// Renders HTML (or plain text) into styled runs with block-level line breaks and list bullets.
  public static func runs(_ html: String) -> [Run] {
    let looksLikeHTML = html.range(of: "<[a-zA-Z/!]", options: .regularExpression) != nil
    if !looksLikeHTML {
      let text = decodeEntities(html).trimmingCharacters(in: .whitespacesAndNewlines)
      return text.isEmpty
        ? [] : [Run(text: text, bold: false, italic: false, code: false, link: nil, heading: false)]
    }
    var runs: [Run] = []
    var bold = 0
    var italic = 0
    var code = 0
    var heading = 0
    var links: [String?] = []
    var listStack: [(ordered: Bool, counter: Int)] = []
    var dropDepth = 0
    var dropName: String?
    var pre = 0

    func appendText(_ raw: String) {
      var t = raw
      if pre == 0 {
        t = t.replacingOccurrences(of: "\r", with: " ").replacingOccurrences(of: "\n", with: " ")
          .replacingOccurrences(of: "\t", with: " ")
        while t.contains("  ") { t = t.replacingOccurrences(of: "  ", with: " ") }
        let endsWithBreak = runs.last.map { $0.text.hasSuffix("\n") } ?? true
        if endsWithBreak { t = String(t.drop(while: { $0 == " " })) }
      }
      guard !t.isEmpty else { return }
      let link = links.last(where: { $0 != nil }) ?? nil
      let run = Run(
        text: t, bold: bold > 0 || heading > 0, italic: italic > 0, code: code > 0 || pre > 0,
        link: link, heading: heading > 0)
      if var last = runs.last, last.bold == run.bold, last.italic == run.italic,
        last.code == run.code, last.link == run.link, last.heading == run.heading
      {
        last.text += run.text
        runs[runs.count - 1] = last
      } else {
        runs.append(run)
      }
    }

    func lineBreak(_ count: Int = 1) {
      guard !runs.isEmpty else { return }
      // Trim trailing spaces and cap consecutive newlines at `count`.
      var last = runs[runs.count - 1]
      while last.text.hasSuffix(" ") { last.text.removeLast() }
      runs[runs.count - 1] = last
      let existing = last.text.reversed().prefix(while: { $0 == "\n" }).count
      if existing < count {
        let plain = Run(
          text: String(repeating: "\n", count: count - existing), bold: false, italic: false,
          code: false, link: nil, heading: false)
        runs.append(plain)
      }
    }

    for token in tokenize(html) {
      switch token {
      case .text(let t):
        if dropDepth == 0 { appendText(t) }
      case .start(let name, let attrs, let selfClosing):
        if dropDepth > 0 {
          if name == dropName && !selfClosing { dropDepth += 1 }
          continue
        }
        if droppedWithContent.contains(name) {
          if !selfClosing {
            dropDepth = 1
            dropName = name
          }
          continue
        }
        switch name {
        case "br": lineBreak(1)
        case "b", "strong": bold += 1
        case "i", "em": italic += 1
        case "code": code += 1
        case "pre":
          lineBreak(2)
          pre += 1
        case "a":
          let href = attrs["href"].flatMap { isSafeHref($0) ? $0 : nil }
          links.append(href)
        case "h1", "h2", "h3", "h4", "h5", "h6":
          lineBreak(2)
          heading += 1
        case "ul":
          listStack.append((false, 0))
          lineBreak(1)
        case "ol":
          listStack.append((true, 0))
          lineBreak(1)
        case "li":
          lineBreak(1)
          if !listStack.isEmpty {
            listStack[listStack.count - 1].counter += 1
            let top = listStack[listStack.count - 1]
            let indent = String(repeating: "  ", count: max(0, listStack.count - 1))
            appendText(indent + (top.ordered ? "\(top.counter). " : "• "))
          } else {
            appendText("• ")
          }
        case "hr": lineBreak(2)
        default:
          if blockTags.contains(name) { lineBreak(name == "div" ? 1 : 2) }
        }
      case .end(let name):
        if dropDepth > 0 {
          if name == dropName {
            dropDepth -= 1
            if dropDepth == 0 { dropName = nil }
          }
          continue
        }
        switch name {
        case "b", "strong": bold = max(0, bold - 1)
        case "i", "em": italic = max(0, italic - 1)
        case "code": code = max(0, code - 1)
        case "pre":
          pre = max(0, pre - 1)
          lineBreak(2)
        case "a": if !links.isEmpty { links.removeLast() }
        case "h1", "h2", "h3", "h4", "h5", "h6":
          heading = max(0, heading - 1)
          lineBreak(2)
        case "ul", "ol":
          if !listStack.isEmpty { listStack.removeLast() }
          lineBreak(2)
        case "li": lineBreak(1)
        default:
          if blockTags.contains(name) { lineBreak(name == "div" ? 1 : 2) }
        }
      }
    }
    // Trim leading/trailing whitespace across the whole document.
    while let first = runs.first, first.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    {
      runs.removeFirst()
    }
    while let last = runs.last, last.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
      runs.removeLast()
    }
    if var first = runs.first {
      first.text = String(first.text.drop(while: { $0.isWhitespace }))
      runs[0] = first
    }
    if var last = runs.last {
      while last.text.last?.isWhitespace == true { last.text.removeLast() }
      runs[runs.count - 1] = last
    }
    return runs
  }

  /// Plain text rendering of show notes.
  public static func plainText(_ html: String) -> String {
    runs(html).map(\.text).joined()
  }

  /// Styled rendering of show notes for SwiftUI `Text`.
  public static func attributedString(_ html: String) -> AttributedString {
    var result = AttributedString()
    for run in runs(html) {
      var piece = AttributedString(run.text)
      var intent: InlinePresentationIntent = []
      if run.bold { intent.insert(.stronglyEmphasized) }
      if run.italic { intent.insert(.emphasized) }
      if run.code { intent.insert(.code) }
      if !intent.isEmpty { piece.inlinePresentationIntent = intent }
      if let link = run.link, let url = URL(string: link) { piece.link = url }
      result.append(piece)
    }
    return result
  }

  /// Extracts `HH:MM:SS` / `MM:SS` timestamps from show notes (tap-to-seek chapters fallback).
  public static func timestamps(in text: String) -> [Int64] {
    guard
      let regex = try? NSRegularExpression(
        pattern: "(?<![\\d:])(\\d{1,2}:)?\\d{1,2}:\\d{2}(?![\\d:])")
    else { return [] }
    let ns = text as NSString
    return regex.matches(in: text, range: NSRange(location: 0, length: ns.length)).compactMap {
      FeedDates.parseTimestampMs(ns.substring(with: $0.range))
    }
  }
}
