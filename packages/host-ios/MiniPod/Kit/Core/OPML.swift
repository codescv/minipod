import Foundation

/// One `<outline type="rss" xmlUrl=...>` entry.
public struct OpmlOutline: Codable, Sendable, Equatable, Hashable {
  public var title: String
  public var xmlUrl: String
  public var htmlUrl: String?
  public var category: String?

  public init(title: String, xmlUrl: String, htmlUrl: String? = nil, category: String? = nil) {
    self.title = title
    self.xmlUrl = xmlUrl
    self.htmlUrl = htmlUrl
    self.category = category
  }
}

/// OPML 2.0 import / export (AntennaPod-compatible), tolerant of nested category outlines,
/// `url` instead of `xmlUrl`, missing `type`, and HTML entities.
public enum OPML {
  private final class Delegate: NSObject, XMLParserDelegate {
    var outlines: [OpmlOutline] = []
    var sawOpml = false
    var categoryStack: [String?] = []
    var seen: Set<String> = []

    func parser(
      _ parser: XMLParser, didStartElement elementName: String, namespaceURI: String?,
      qualifiedName qName: String?, attributes attributeDict: [String: String] = [:]
    ) {
      let name = elementName.lowercased()
      if name == "opml" { sawOpml = true }
      guard name == "outline" else { return }
      var attrs: [String: String] = [:]
      for (k, v) in attributeDict { attrs[k.lowercased()] = v }
      let url = (attrs["xmlurl"] ?? attrs["url"])?.trimmingCharacters(in: .whitespacesAndNewlines)
      let type = attrs["type"]?.lowercased()
      let title = (attrs["title"] ?? attrs["text"] ?? "").trimmingCharacters(
        in: .whitespacesAndNewlines)
      if let url, !url.isEmpty, type == nil || type == "rss" || type == "atom" || type == "link" {
        if !seen.contains(url) {
          seen.insert(url)
          outlines.append(
            OpmlOutline(
              title: title.isEmpty ? url : title, xmlUrl: url, htmlUrl: attrs["htmlurl"],
              category: categoryStack.compactMap { $0 }.last))
        }
        categoryStack.append(nil)
      } else {
        categoryStack.append(title.isEmpty ? nil : title)
      }
    }

    func parser(
      _ parser: XMLParser, didEndElement elementName: String, namespaceURI: String?,
      qualifiedName qName: String?
    ) {
      if elementName.lowercased() == "outline", !categoryStack.isEmpty {
        categoryStack.removeLast()
      }
    }
  }

  public static func parse(data: Data) throws -> [OpmlOutline] {
    let delegate = Delegate()
    let parser = XMLParser(data: FeedParser.preprocess(data))
    parser.delegate = delegate
    parser.shouldResolveExternalEntities = false
    let ok = parser.parse()
    if !delegate.sawOpml {
      throw MiniPodError(
        .feedParse,
        "Not an OPML file" + (ok ? "" : ": \(parser.parserError?.localizedDescription ?? "")"))
    }
    return delegate.outlines
  }

  public static func parse(string: String) throws -> [OpmlOutline] {
    try parse(data: Data(string.utf8))
  }

  private static func escapeAttr(_ s: String) -> String {
    var out = ""
    for ch in s.unicodeScalars {
      switch ch {
      case "&": out += "&amp;"
      case "<": out += "&lt;"
      case ">": out += "&gt;"
      case "\"": out += "&quot;"
      case "'": out += "&apos;"
      case "\n": out += "&#10;"
      case "\r": out += "&#13;"
      case "\t": out += "&#9;"
      default:
        // Drop characters illegal in XML 1.0.
        if ch.value < 0x20 { continue }
        out.unicodeScalars.append(ch)
      }
    }
    return out
  }

  /// Exports subscriptions as OPML 2.0 (sorted by title for deterministic output).
  public static func export(
    _ outlines: [OpmlOutline], title: String = "MiniPod Subscriptions", dateCreated: EpochMs? = nil
  ) -> String {
    var xml = "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n"
    xml += "<opml version=\"2.0\">\n"
    xml += "  <head>\n"
    xml += "    <title>\(escapeAttr(title))</title>\n"
    if let dateCreated {
      xml += "    <dateCreated>\(FeedDates.rfc822String(dateCreated))</dateCreated>\n"
    }
    xml += "  </head>\n"
    xml += "  <body>\n"
    let sorted = outlines.sorted {
      let a = $0.title.lowercased()
      let b = $1.title.lowercased()
      return a == b ? $0.xmlUrl < $1.xmlUrl : a < b
    }
    for o in sorted {
      var line =
        "    <outline type=\"rss\" text=\"\(escapeAttr(o.title))\" title=\"\(escapeAttr(o.title))\" xmlUrl=\"\(escapeAttr(o.xmlUrl))\""
      if let html = o.htmlUrl, !html.isEmpty { line += " htmlUrl=\"\(escapeAttr(html))\"" }
      line += "/>\n"
      xml += line
    }
    xml += "  </body>\n"
    xml += "</opml>\n"
    return xml
  }
}
