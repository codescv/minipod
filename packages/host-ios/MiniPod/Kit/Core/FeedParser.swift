import Foundation

/// RSS 2.0 / RSS 0.91 / RSS 1.0 (RDF) / Atom 1.0 podcast feed parser built on Foundation's
/// streaming `XMLParser`, with iTunes, Podcasting 2.0 (`podcast:`), `content:`, Media RSS,
/// Dublin Core, Google Play and Podlove Simple Chapters (`psc:`) namespace support.
///
/// Mirrors MiniPod's `SyndParser` + namespace handlers (AntennaPod parity).
public final class FeedParser: NSObject, XMLParserDelegate {
  public enum NS {
    public static let itunes = "http://www.itunes.com/dtds/podcast-1.0.dtd"
    public static let podcast = "https://podcastindex.org/namespace/1.0"
    public static let podcastLegacy =
      "https://github.com/Podcastindex-org/podcast-namespace/blob/main/docs/1.0.md"
    public static let content = "http://purl.org/rss/1.0/modules/content/"
    public static let atom = "http://www.w3.org/2005/Atom"
    public static let media = "http://search.yahoo.com/mrss/"
    public static let psc = "http://podlove.org/simple-chapters"
    public static let dc = "http://purl.org/dc/elements/1.1/"
    public static let rdf = "http://www.w3.org/1999/02/22-rdf-syntax-ns#"
    public static let rss10 = "http://purl.org/rss/1.0/"
    public static let googlePlay = "http://www.google.com/schemas/play-podcasts/1.0"
  }

  /// Fallback prefix -> namespace mapping for feeds that use prefixes without declaring them.
  static let wellKnownPrefixes: [String: String] = [
    "itunes": NS.itunes, "podcast": NS.podcast, "content": NS.content, "atom": NS.atom,
    "atom10": NS.atom, "media": NS.media, "psc": NS.psc, "dc": NS.dc, "rdf": NS.rdf,
    "googleplay": NS.googlePlay,
  ]

  private struct Element {
    let name: String
    let uri: String
    let attributes: [String: String]
    var text: String
  }

  private struct MutableItem {
    var guid: String?
    var title: String?
    var description: String?
    var link: String?
    var imageUrl: String?
    var itunesImageSet = false
    var pubDate: EpochMs?
    var updated: EpochMs?
    var durationMs: Int64?
    var enclosureUrl: String?
    var enclosureMime: String?
    var enclosureSize: Int64?
    var mediaContentUrl: String?
    var mediaContentMime: String?
    var mediaContentSize: Int64?
    var chaptersUrl: String?
    var chaptersType: String?
    var transcripts: [TranscriptLink] = []
    var funding: [FundingLink] = []
    var chapters: [Chapter] = []
    var season: Int?
    var episodeNumber: Int?
    var explicit: Bool?
  }

  private var feedType: FeedType?
  private var feedTitle: String?
  private var feedAuthor: String?
  private var feedDescription: String?
  private var feedLink: String?
  private var feedImage: String?
  private var feedItunesImageSet = false
  private var feedLanguage: String?
  private var feedFunding: [FundingLink] = []
  private var newFeedUrl: String?
  private var nextPageUrl: String?
  private var items: [ParsedEpisode] = []

  private var stack: [Element] = []
  private var nsScopes: [[String: String]] = [[:]]
  private var current: MutableItem?
  private let baseUrl: String?
  private var cdataDepthText = ""

  private init(baseUrl: String?) {
    self.baseUrl = baseUrl
  }

  // MARK: Public API

  /// Parses feed bytes. `baseUrl` (the feed URL) resolves relative links.
  public static func parse(data: Data, baseUrl: String? = nil) throws -> ParsedFeed {
    let cleaned = preprocess(data)
    let delegate = FeedParser(baseUrl: baseUrl)
    let parser = XMLParser(data: cleaned)
    parser.shouldProcessNamespaces = false
    parser.shouldReportNamespacePrefixes = false
    parser.shouldResolveExternalEntities = false
    parser.delegate = delegate
    let ok = parser.parse()
    if !ok && delegate.feedType == nil {
      let reason = parser.parserError?.localizedDescription ?? "unknown XML error"
      throw MiniPodError(.feedParse, "Feed is not valid XML: \(reason)")
    }
    guard let type = delegate.feedType else {
      throw MiniPodError(.feedParse, "Document is not an RSS, RDF or Atom feed")
    }
    return ParsedFeed(
      type: type,
      title: delegate.feedTitle ?? "",
      author: delegate.feedAuthor,
      descriptionHTML: delegate.feedDescription,
      link: delegate.feedLink,
      imageUrl: delegate.feedImage,
      language: delegate.feedLanguage,
      funding: delegate.feedFunding,
      newFeedUrl: delegate.newFeedUrl,
      nextPageUrl: delegate.nextPageUrl,
      episodes: delegate.items)
  }

  public static func parse(string: String, baseUrl: String? = nil) throws -> ParsedFeed {
    try parse(data: Data(string.utf8), baseUrl: baseUrl)
  }

  /// Makes real-world feeds palatable to a strict XML parser: strips a UTF-8 BOM and leading
  /// whitespace, maps HTML named entities (`&nbsp;`, `&mdash;` ...) to numeric references and
  /// escapes bare `&` outside CDATA sections.
  static func preprocess(_ data: Data) -> Data {
    var bytes = [UInt8](data)
    if bytes.starts(with: [0xEF, 0xBB, 0xBF]) { bytes.removeFirst(3) }
    while let first = bytes.first, first == 0x20 || first == 0x0A || first == 0x0D || first == 0x09
    {
      bytes.removeFirst()
    }
    // Only rewrite entities for UTF-8 / ASCII documents (declared encodings stay untouched).
    guard var text = String(bytes: bytes, encoding: .utf8) else { return Data(bytes) }
    if let declEnd = text.range(of: "?>"), text.hasPrefix("<?xml") {
      let decl = text[text.startIndex..<declEnd.upperBound].lowercased()
      if decl.contains("encoding") && !decl.contains("utf-8") && !decl.contains("us-ascii") {
        // Re-declare as UTF-8 since we already decoded successfully as UTF-8.
        text = "<?xml version=\"1.0\" encoding=\"UTF-8\"?>" + text[declEnd.upperBound...]
      }
    }
    var out = ""
    out.reserveCapacity(text.utf8.count + 64)
    var rest = Substring(text)
    while !rest.isEmpty {
      if let cdataStart = rest.range(of: "<![CDATA[") {
        out += fixEntities(rest[rest.startIndex..<cdataStart.lowerBound])
        if let cdataEnd = rest.range(of: "]]>", range: cdataStart.upperBound..<rest.endIndex) {
          out += rest[cdataStart.lowerBound..<cdataEnd.upperBound]
          rest = rest[cdataEnd.upperBound...]
        } else {
          out += rest[cdataStart.lowerBound...]
          rest = rest[rest.endIndex...]
        }
      } else {
        out += fixEntities(rest)
        rest = rest[rest.endIndex...]
      }
    }
    return Data(out.utf8)
  }

  private static let xmlEntities: Set<String> = ["amp", "lt", "gt", "quot", "apos"]

  private static func fixEntities(_ s: Substring) -> String {
    guard s.contains("&") else { return String(s) }
    var out = ""
    var idx = s.startIndex
    while idx < s.endIndex {
      let ch = s[idx]
      if ch != "&" {
        out.append(ch)
        idx = s.index(after: idx)
        continue
      }
      let window = s[s.index(after: idx)...].prefix(12)
      if let semi = window.firstIndex(of: ";") {
        let name = String(s[s.index(after: idx)..<semi])
        let isNumeric =
          name.hasPrefix("#") && name.count > 1
          && name.dropFirst().allSatisfy({ $0.isHexDigit || $0 == "x" || $0 == "X" })
        let isWord = !name.isEmpty && name.allSatisfy({ $0.isLetter || $0.isNumber })
        if isNumeric || xmlEntities.contains(name) {
          out += "&\(name);"
          idx = s.index(after: semi)
          continue
        }
        if isWord, let decoded = HTMLSanitizer.namedEntities[name] {
          for scalar in decoded.unicodeScalars { out += "&#\(scalar.value);" }
          idx = s.index(after: semi)
          continue
        }
      }
      out += "&amp;"
      idx = s.index(after: idx)
    }
    return out
  }

  // MARK: Helpers

  private func resolve(_ href: String?) -> String? {
    guard let h = href?.trimmingCharacters(in: .whitespacesAndNewlines), !h.isEmpty else {
      return nil
    }
    if let baseUrl, let base = URL(string: baseUrl), URL(string: h)?.scheme == nil,
      let resolved = URL(string: h, relativeTo: base)?.absoluteString
    {
      return resolved
    }
    return h
  }

  private func splitQName(_ qName: String) -> (prefix: String, local: String) {
    if let colon = qName.firstIndex(of: ":") {
      return (String(qName[..<colon]), String(qName[qName.index(after: colon)...]))
    }
    return ("", qName)
  }

  private func namespace(for prefix: String) -> String {
    for scope in nsScopes.reversed() {
      if let uri = scope[prefix] { return uri }
    }
    if prefix.isEmpty { return "" }
    return FeedParser.wellKnownPrefixes[prefix.lowercased()] ?? prefix
  }

  private var parent: Element? { stack.count >= 2 ? stack[stack.count - 2] : nil }
  private var grandparent: Element? { stack.count >= 3 ? stack[stack.count - 3] : nil }

  private func isPodcastNS(_ uri: String) -> Bool {
    uri == NS.podcast || uri == NS.podcastLegacy
      || uri.hasPrefix("https://podcastindex.org/namespace")
  }

  private func isDefaultNS(_ uri: String) -> Bool {
    uri.isEmpty || uri == NS.rss10 || uri.hasPrefix("http://backend.userland.com/rss")
  }

  private func setLonger(_ target: inout String?, _ candidate: String?) {
    guard let c = candidate?.trimmingCharacters(in: .whitespacesAndNewlines), !c.isEmpty else {
      return
    }
    if target == nil || c.count > target!.count { target = c }
  }

  private func cleanText(_ s: String) -> String? {
    let t = s.trimmingCharacters(in: .whitespacesAndNewlines)
    return t.isEmpty ? nil : t
  }

  private func firstSrcsetUrl(_ raw: String?) -> String? {
    guard let raw = raw?.trimmingCharacters(in: .whitespaces), !raw.isEmpty else { return nil }
    let first = raw.split(separator: ",").first.map(String.init) ?? raw
    return first.trimmingCharacters(in: .whitespaces).split(separator: " ").first.map(String.init)
  }

  // MARK: XMLParserDelegate

  public func parser(
    _ parser: XMLParser, didStartElement elementName: String, namespaceURI: String?,
    qualifiedName qName: String?, attributes attributeDict: [String: String] = [:]
  ) {
    var scope: [String: String] = [:]
    var attrs: [String: String] = [:]
    for (k, v) in attributeDict {
      if k == "xmlns" {
        scope[""] = v
      } else if k.hasPrefix("xmlns:") {
        scope[String(k.dropFirst(6))] = v
      } else {
        // Keep attributes by local name (e.g. `rdf:about` -> `about`), first wins.
        let local = splitQName(k).local
        if attrs[local] == nil || !k.contains(":") { attrs[local] = v }
      }
    }
    nsScopes.append(scope)
    let (prefix, local) = splitQName(elementName)
    let uri = namespace(for: prefix)
    stack.append(Element(name: local, uri: uri, attributes: attrs, text: ""))
    onStart(local: local, uri: uri, attrs: attrs)
  }

  public func parser(_ parser: XMLParser, foundCharacters string: String) {
    guard !stack.isEmpty else { return }
    stack[stack.count - 1].text += string
  }

  public func parser(_ parser: XMLParser, foundCDATA CDATABlock: Data) {
    guard !stack.isEmpty else { return }
    let s =
      String(data: CDATABlock, encoding: .utf8) ?? String(decoding: CDATABlock, as: UTF8.self)
    stack[stack.count - 1].text += s
  }

  public func parser(
    _ parser: XMLParser, didEndElement elementName: String, namespaceURI: String?,
    qualifiedName qName: String?
  ) {
    guard let element = stack.last else { return }
    onEnd(element)
    stack.removeLast()
    if nsScopes.count > 1 { nsScopes.removeLast() }
  }

  // MARK: Element handlers

  private func onStart(local: String, uri: String, attrs: [String: String]) {
    let parentName = parent?.name
    if feedType == nil {
      if local == "rss" {
        let version = attrs["version"] ?? "2.0"
        feedType = version.hasPrefix("0.9") ? .rss091 : .rss20
      } else if local == "feed" && (uri == NS.atom || uri.isEmpty) {
        feedType = .atom
      } else if local == "RDF" {
        feedType = .rdf
      }
    }

    if (local == "item" && (parentName == "channel" || parentName == "RDF" || parentName == "rss"))
      || (local == "entry" && feedType == .atom && parentName == "feed")
    {
      current = MutableItem()
      return
    }

    if uri == NS.itunes {
      if local == "image", let href = resolve(attrs["href"] ?? attrs["url"]) {
        if current != nil {
          current!.imageUrl = href
          current!.itunesImageSet = true
        } else {
          feedImage = href
          feedItunesImageSet = true
        }
      }
      return
    }

    if isPodcastNS(uri) {
      switch local {
      case "funding":
        if let url = resolve(attrs["url"]) {
          let link = FundingLink(url: url, message: "")
          if current != nil { current!.funding.append(link) } else { feedFunding.append(link) }
        }
      case "images", "image":
        let candidate =
          local == "images"
          ? (firstSrcsetUrl(attrs["srcset"]) ?? attrs["href"] ?? attrs["url"])
          : (attrs["href"] ?? attrs["url"] ?? firstSrcsetUrl(attrs["srcset"]))
        if let url = resolve(candidate) {
          if current != nil {
            if !current!.itunesImageSet && current!.imageUrl == nil { current!.imageUrl = url }
          } else if !feedItunesImageSet && feedImage == nil {
            feedImage = url
          }
        }
      case "chapters":
        if current != nil, let url = resolve(attrs["url"]) {
          current!.chaptersUrl = url
          current!.chaptersType = attrs["type"]?.trimmingCharacters(in: .whitespaces)
        }
      case "transcript":
        if current != nil, let url = resolve(attrs["url"]),
          let type = attrs["type"]?.trimmingCharacters(in: .whitespaces), !type.isEmpty
        {
          current!.transcripts.append(
            TranscriptLink(url: url, type: type, language: attrs["language"]))
        }
      default: break
      }
      return
    }

    if uri == NS.psc, local == "chapter", current != nil {
      if let startRaw = attrs["start"], let start = FeedDates.parseTimestampMs(startRaw) {
        let title = (attrs["title"] ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        current!.chapters.append(
          Chapter(
            startMs: start, title: title, url: resolve(attrs["href"]),
            imageUrl: resolve(attrs["image"]), source: .psc))
      }
      return
    }

    if uri == NS.media, current != nil {
      if local == "content", let url = resolve(attrs["url"]) {
        let mime = attrs["type"]
        let medium = attrs["medium"]
        let isMedia =
          MimeTypes.isMediaEnclosure(mime: mime, url: url) || medium == "audio"
          || medium == "video"
        if isMedia && current!.mediaContentUrl == nil {
          current!.mediaContentUrl = url
          current!.mediaContentMime = mime ?? (medium.map { "\($0)/*" })
          current!.mediaContentSize = attrs["fileSize"].flatMap { Int64($0) }
        } else if medium == "image" || (mime?.hasPrefix("image/") ?? false) {
          if current!.imageUrl == nil { current!.imageUrl = url }
        }
      } else if local == "thumbnail", let url = resolve(attrs["url"]), current!.imageUrl == nil {
        current!.imageUrl = url
      }
      return
    }

    let isAtomElement = uri == NS.atom || (feedType == .atom && uri.isEmpty)
    if isAtomElement && local == "link" {
      let rel = attrs["rel"] ?? "alternate"
      let href = resolve(attrs["href"])
      if current != nil {
        if rel == "enclosure", let href {
          if current!.enclosureUrl == nil {
            current!.enclosureUrl = href
            current!.enclosureMime = attrs["type"]
            current!.enclosureSize = attrs["length"].flatMap { Int64($0) }
          }
        } else if rel == "alternate", current!.link == nil {
          current!.link = href
        } else if rel == "payment", let href {
          current!.funding.append(FundingLink(url: href, message: attrs["title"] ?? ""))
        }
      } else {
        switch rel {
        case "next": nextPageUrl = href
        case "alternate": if feedLink == nil { feedLink = href }
        case "payment":
          if let href { feedFunding.append(FundingLink(url: href, message: attrs["title"] ?? "")) }
        default: break
        }
      }
      return
    }

    if isDefaultNS(uri), local == "enclosure", current != nil, parentName == "item" {
      if let url = resolve(attrs["url"]) {
        let mime = attrs["type"]
        // Prefer the first real media enclosure; replace a non-media one if found later.
        let existingIsMedia =
          current!.enclosureUrl.map {
            MimeTypes.isMediaEnclosure(mime: current!.enclosureMime, url: $0)
          } ?? false
        if current!.enclosureUrl == nil
          || (!existingIsMedia && MimeTypes.isMediaEnclosure(mime: mime, url: url))
        {
          current!.enclosureUrl = url
          current!.enclosureMime = mime
          current!.enclosureSize = attrs["length"].flatMap {
            Int64($0.trimmingCharacters(in: .whitespaces))
          }
        }
      }
    }
  }

  private func onEnd(_ el: Element) {
    let parentName = parent?.name
    let text = el.text

    // Close an item.
    if (el.name == "item" || (el.name == "entry" && feedType == .atom)) && current != nil
      && (parentName == "channel" || parentName == "RDF" || parentName == "rss"
        || parentName == "feed")
    {
      finishItem()
      return
    }

    if el.uri == NS.itunes {
      switch el.name {
      case "author":
        if current == nil, feedAuthor == nil { feedAuthor = cleanText(text) }
      case "duration":
        if current != nil { current!.durationMs = FeedDates.parseDurationMs(text) }
      case "summary":
        if current != nil {
          setLonger(&current!.description, text)
        } else if parentName == "channel" {
          setLonger(&feedDescription, text)
        }
      case "subtitle":
        if current == nil, feedDescription == nil { feedDescription = cleanText(text) }
      case "new-feed-url":
        if current == nil { newFeedUrl = resolve(text) }
      case "season":
        if current != nil { current!.season = Int(text.trimmingCharacters(in: .whitespaces)) }
      case "episode":
        if current != nil {
          current!.episodeNumber = Int(text.trimmingCharacters(in: .whitespaces))
        }
      case "explicit":
        if current != nil {
          let v = text.trimmingCharacters(in: .whitespaces).lowercased()
          current!.explicit = v == "yes" || v == "true" || v == "explicit"
        }
      case "title":
        if current != nil, current!.title == nil { current!.title = cleanText(text) }
      default: break
      }
      return
    }

    if isPodcastNS(el.uri) {
      if el.name == "funding", let msg = cleanText(text) {
        if current != nil, !current!.funding.isEmpty {
          current!.funding[current!.funding.count - 1].message = msg
        } else if current == nil, !feedFunding.isEmpty {
          feedFunding[feedFunding.count - 1].message = msg
        }
      }
      return
    }

    if el.uri == NS.content, el.name == "encoded" {
      if current != nil {
        setLonger(&current!.description, text)
      } else {
        setLonger(&feedDescription, text)
      }
      return
    }

    if el.uri == NS.dc {
      if el.name == "date", current != nil, current!.pubDate == nil {
        current!.pubDate = FeedDates.parse(text)
      } else if el.name == "creator", current == nil, feedAuthor == nil {
        feedAuthor = cleanText(text)
      }
      return
    }

    if el.uri == NS.media {
      if el.name == "description", current != nil { setLonger(&current!.description, text) }
      return
    }

    if el.uri == NS.googlePlay {
      if el.name == "description", current == nil { setLonger(&feedDescription, text) }
      return
    }

    let isAtomElement = el.uri == NS.atom || (feedType == .atom && el.uri.isEmpty)
    if isAtomElement && feedType == .atom {
      switch el.name {
      case "id":
        if current != nil, parentName == "entry" { current!.guid = cleanText(text) }
      case "title":
        if parentName == "entry", current != nil {
          current!.title = cleanText(HTMLSanitizer.plainText(text))
        } else if parentName == "feed" {
          feedTitle = cleanText(HTMLSanitizer.plainText(text))
        }
      case "subtitle":
        if parentName == "feed" { setLonger(&feedDescription, text) }
      case "content", "summary":
        if parentName == "entry", current != nil { setLonger(&current!.description, text) }
      case "published":
        if parentName == "entry", current != nil { current!.pubDate = FeedDates.parse(text) }
      case "updated":
        if parentName == "entry", current != nil { current!.updated = FeedDates.parse(text) }
      case "logo", "icon":
        if parentName == "feed", feedImage == nil || (el.name == "logo" && !feedItunesImageSet) {
          if el.name == "logo" || feedImage == nil { feedImage = resolve(text) }
        }
      case "name":
        if parentName == "author", grandparent?.name == "feed", feedAuthor == nil {
          feedAuthor = cleanText(text)
        }
      default: break
      }
      return
    }

    guard isDefaultNS(el.uri) else { return }
    switch el.name {
    case "guid":
      if current != nil, parentName == "item" { current!.guid = cleanText(text) }
    case "title":
      if parentName == "item", current != nil {
        current!.title = cleanText(text)
      } else if parentName == "channel" {
        feedTitle = cleanText(text)
      }
    case "link":
      if parentName == "item", current != nil {
        if current!.link == nil { current!.link = resolve(text) }
      } else if parentName == "channel", feedLink == nil {
        feedLink = resolve(text)
      }
    case "pubDate", "pubdate":
      if parentName == "item", current != nil { current!.pubDate = FeedDates.parse(text) }
    case "url":
      if parentName == "image" {
        if grandparent?.name == "channel" || grandparent?.name == "RDF" {
          if feedImage == nil { feedImage = resolve(text) }
        } else if grandparent?.name == "item", current != nil, current!.imageUrl == nil {
          current!.imageUrl = resolve(text)
        }
      }
    case "description":
      if parentName == "item", current != nil {
        setLonger(&current!.description, text)
      } else if parentName == "channel" {
        setLonger(&feedDescription, text)
      }
    case "language":
      if parentName == "channel" { feedLanguage = cleanText(text) }
    case "managingEditor", "author":
      if parentName == "channel", feedAuthor == nil { feedAuthor = cleanText(text) }
    default: break
    }
  }

  private func finishItem() {
    guard var item = current else { return }
    current = nil
    if item.enclosureUrl == nil, let media = item.mediaContentUrl {
      item.enclosureUrl = media
      item.enclosureMime = item.mediaContentMime
      item.enclosureSize = item.mediaContentSize
    }
    let pubDate = item.pubDate ?? item.updated
    let title =
      item.title ?? item.description.map { String(HTMLSanitizer.plainText($0).prefix(80)) } ?? ""
    let identity = MiniPodIdentity.episodeIdentity(
      guid: item.guid, enclosureUrl: item.enclosureUrl, title: title, pubDate: pubDate)
    let mediaType: MediaType =
      item.enclosureUrl == nil
      ? .unknown
      : {
        let t = MimeTypes.mediaType(mime: item.enclosureMime, url: item.enclosureUrl)
        return t == .unknown ? .audio : t
      }()
    let chapters = item.chapters.sorted { $0.startMs < $1.startMs }
    items.append(
      ParsedEpisode(
        identity: identity, guid: item.guid, title: title, descriptionHTML: item.description,
        link: item.link, imageUrl: item.imageUrl, pubDate: pubDate, durationMs: item.durationMs,
        enclosureUrl: item.enclosureUrl, enclosureMime: item.enclosureMime,
        enclosureSize: item.enclosureSize, mediaType: mediaType, chaptersUrl: item.chaptersUrl,
        chaptersType: item.chaptersType, transcripts: item.transcripts, funding: item.funding,
        chapters: chapters, season: item.season, episodeNumber: item.episodeNumber,
        explicit: item.explicit))
  }
}
