import Foundation

/// Podcast discovery sources with AntennaPod parity: Apple iTunes Search + Top charts,
/// Podcast Index (signed API), gpodder.net and fyyd, plus direct RSS / Apple URL resolution.
public enum Discovery {
  // MARK: Response parsers (pure, unit-tested)

  public static func parseItunesSearch(_ data: Data) throws -> [SearchResult] {
    guard let root = try JSONSerialization.jsonObject(with: data) as? [String: Any],
      let results = root["results"] as? [[String: Any]]
    else { throw MiniPodError(.feedParse, "Unexpected iTunes response") }
    return results.compactMap { r in
      guard let feed = r["feedUrl"] as? String, !feed.isEmpty else { return nil }
      return SearchResult(
        title: (r["collectionName"] as? String) ?? (r["trackName"] as? String) ?? feed,
        author: r["artistName"] as? String, feedUrl: feed,
        imageUrl: (r["artworkUrl600"] as? String) ?? (r["artworkUrl100"] as? String),
        source: "apple", episodeCount: r["trackCount"] as? Int)
    }
  }

  /// Apple top-podcasts RSS JSON (`/rss/toppodcasts/...json`) -> iTunes collection ids.
  public static func parseItunesTopIds(_ data: Data) throws -> [String] {
    guard let root = try JSONSerialization.jsonObject(with: data) as? [String: Any],
      let feed = root["feed"] as? [String: Any]
    else { throw MiniPodError(.feedParse, "Unexpected top-list response") }
    let entries: [[String: Any]]
    if let list = feed["entry"] as? [[String: Any]] {
      entries = list
    } else if let single = feed["entry"] as? [String: Any] {
      entries = [single]
    } else if let results = feed["results"] as? [[String: Any]] {
      return results.compactMap { $0["id"] as? String }
    } else {
      entries = []
    }
    return entries.compactMap { e in
      ((e["id"] as? [String: Any])?["attributes"] as? [String: Any])?["im:id"] as? String
    }
  }

  public static func parsePodcastIndex(_ data: Data) throws -> [SearchResult] {
    guard let root = try JSONSerialization.jsonObject(with: data) as? [String: Any],
      let feeds = root["feeds"] as? [[String: Any]]
    else { throw MiniPodError(.feedParse, "Unexpected Podcast Index response") }
    return feeds.compactMap { f in
      guard let url = f["url"] as? String, !url.isEmpty else { return nil }
      let image = [(f["artwork"] as? String), (f["image"] as? String)].compactMap { $0 }.first {
        !$0.isEmpty
      }
      return SearchResult(
        title: (f["title"] as? String) ?? url, author: f["author"] as? String, feedUrl: url,
        imageUrl: image, source: "podcastindex", episodeCount: f["episodeCount"] as? Int)
    }
  }

  public static func parseGpodder(_ data: Data) throws -> [SearchResult] {
    guard let list = try JSONSerialization.jsonObject(with: data) as? [[String: Any]] else {
      throw MiniPodError(.feedParse, "Unexpected gpodder response")
    }
    return list.compactMap { p in
      guard let url = p["url"] as? String, !url.isEmpty else { return nil }
      let logo = (p["scaled_logo_url"] as? String) ?? (p["logo_url"] as? String)
      return SearchResult(
        title: (p["title"] as? String) ?? url, author: p["author"] as? String, feedUrl: url,
        imageUrl: logo, source: "gpodder")
    }
  }

  public static func parseFyyd(_ data: Data) throws -> [SearchResult] {
    guard let root = try JSONSerialization.jsonObject(with: data) as? [String: Any],
      let list = root["data"] as? [[String: Any]]
    else { throw MiniPodError(.feedParse, "Unexpected fyyd response") }
    return list.compactMap { p in
      guard let url = p["xmlURL"] as? String, !url.isEmpty else { return nil }
      return SearchResult(
        title: (p["title"] as? String) ?? url, author: p["author"] as? String, feedUrl: url,
        imageUrl: (p["imgURL"] as? String) ?? (p["layoutImageURL"] as? String), source: "fyyd",
        episodeCount: p["episode_count"] as? Int)
    }
  }

  /// Merges results from several sources, de-duplicated by `feedKey`, interleaving sources in
  /// rank order so each directory's best hits surface first (MiniPod `CombinedSearcher`).
  public static func combine(_ lists: [[SearchResult]]) -> [SearchResult] {
    var seen = Set<String>()
    var out: [SearchResult] = []
    let longest = lists.map(\.count).max() ?? 0
    for i in 0..<longest {
      for list in lists where i < list.count {
        let r = list[i]
        let key = (try? MiniPodIdentity.feedKey(r.feedUrl)) ?? r.feedUrl
        if seen.insert(key).inserted { out.append(r) }
      }
    }
    return out
  }

  /// Podcast Index auth headers: `Authorization = sha1(key + secret + unixTime)`.
  public static func podcastIndexHeaders(key: String, secret: String, nowSeconds: Int64)
    -> [String: String]
  {
    [
      "X-Auth-Key": key,
      "X-Auth-Date": String(nowSeconds),
      "Authorization": MiniPodIdentity.sha1Hex(key + secret + String(nowSeconds)),
    ]
  }

  /// Extracts an Apple Podcasts collection id from `podcasts.apple.com/.../id123456789`.
  public static func applePodcastId(from url: String) -> String? {
    guard url.contains("apple.com"),
      let range = url.range(of: "id[0-9]{5,}", options: .regularExpression)
    else { return nil }
    return String(url[range].dropFirst(2))
  }

  /// `<link rel="alternate" type="application/rss+xml|atom+xml" href=...>` feed autodiscovery.
  public static func discoverFeedLinks(html: String, baseUrl: String) -> [String] {
    var out: [String] = []
    for token in HTMLSanitizer.tokenize(html) {
      guard case .start(let name, let attrs, _) = token, name == "link" else { continue }
      let rel = attrs["rel"]?.lowercased() ?? ""
      let type = attrs["type"]?.lowercased() ?? ""
      guard rel.contains("alternate"),
        type.contains("rss") || type.contains("atom") || type.contains("xml"),
        let href = attrs["href"], !href.isEmpty
      else { continue }
      let resolved = URL(string: href, relativeTo: URL(string: baseUrl))?.absoluteString ?? href
      if !out.contains(resolved) { out.append(resolved) }
    }
    return out
  }

  // MARK: Network clients

  public struct Client: Sendable {
    public var transport: HTTPTransport
    public var country: String
    public var podcastIndexKey: String?
    public var podcastIndexSecret: String?

    public init(
      transport: HTTPTransport = URLSessionTransport(), country: String = "us",
      podcastIndexKey: String? = nil, podcastIndexSecret: String? = nil
    ) {
      self.transport = transport
      self.country = country
      self.podcastIndexKey = podcastIndexKey
      self.podcastIndexSecret = podcastIndexSecret
    }

    private func get(_ url: URL, headers: [String: String] = [:]) async throws -> Data {
      let (data, resp) = try await transport.send(MiniPodHTTP.request(url, headers: headers))
      guard (200..<300).contains(resp.statusCode) else {
        throw MiniPodError(.network, "HTTP \(resp.statusCode) from \(url.host ?? "")")
      }
      return data
    }

    private func url(_ base: String, _ items: [String: String]) throws -> URL {
      try SafeURL.make(base, query: items.sorted { $0.key < $1.key }.map { ($0.key, $0.value) })
    }

    /// ISO-3166 alpha-2 storefront from free-form user input (fallback `us`).
    public static func sanitizeCountry(_ raw: String) -> String {
      let letters = raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
      guard letters.count == 2,
        letters.unicodeScalars.allSatisfy({ $0.value >= 97 && $0.value <= 122 })
      else { return "us" }
      return letters
    }

    /// Apple top-podcasts RSS JSON endpoint for a sanitised storefront.
    public static func topPodcastsURL(country: String, limit: Int) throws -> URL {
      let safeLimit = max(1, min(limit, 200))
      return try SafeURL.make(
        "https://itunes.apple.com/\(sanitizeCountry(country))/rss/toppodcasts/limit=\(safeLimit)/explicit=true/json"
      )
    }

    public func searchItunes(_ term: String) async throws -> [SearchResult] {
      let data = try await get(
        url(
          "https://itunes.apple.com/search",
          [
            "media": "podcast", "term": term, "limit": "50",
            "country": Client.sanitizeCountry(country),
          ]))
      return try Discovery.parseItunesSearch(data)
    }

    public func searchPodcastIndex(_ term: String) async throws -> [SearchResult] {
      guard let key = podcastIndexKey, let secret = podcastIndexSecret, !key.isEmpty,
        !secret.isEmpty
      else { return [] }
      let now = Int64(Date().timeIntervalSince1970)
      let data = try await get(
        url("https://api.podcastindex.org/api/1.0/search/byterm", ["q": term, "max": "50"]),
        headers: Discovery.podcastIndexHeaders(key: key, secret: secret, nowSeconds: now))
      return try Discovery.parsePodcastIndex(data)
    }

    public func searchGpodder(_ term: String) async throws -> [SearchResult] {
      let data = try await get(
        url("https://gpodder.net/search.json", ["q": term, "scale_logo": "256"]))
      return try Discovery.parseGpodder(data)
    }

    public func searchFyyd(_ term: String) async throws -> [SearchResult] {
      let data = try await get(
        url("https://api.fyyd.de/0.2/search/podcast/", ["title": term, "count": "30"]))
      return try Discovery.parseFyyd(data)
    }

    /// Searches all directories concurrently; failing sources are skipped.
    public func searchAll(_ term: String) async -> [SearchResult] {
      async let apple = try? searchItunes(term)
      async let pi = try? searchPodcastIndex(term)
      async let gp = try? searchGpodder(term)
      async let fy = try? searchFyyd(term)
      let lists = await [apple ?? [], pi ?? [], gp ?? [], fy ?? []]
      return Discovery.combine(lists)
    }

    public func lookupItunes(ids: [String]) async throws -> [SearchResult] {
      guard !ids.isEmpty else { return [] }
      let data = try await get(
        url(
          "https://itunes.apple.com/lookup",
          [
            "id": ids.joined(separator: ","), "entity": "podcast",
            "country": Client.sanitizeCountry(country),
          ]))
      return try Discovery.parseItunesSearch(data)
    }

    /// Apple top podcasts for the configured country.
    public func topPodcasts(limit: Int = 25) async throws -> [SearchResult] {
      let data = try await get(Client.topPodcastsURL(country: country, limit: limit))
      let ids = try Discovery.parseItunesTopIds(data)
      return try await lookupItunes(ids: ids)
    }
  }
}

/// Fetches and parses feeds, following Apple Podcasts links and HTML feed autodiscovery.
public struct FeedService: Sendable {
  public var transport: HTTPTransport

  public init(transport: HTTPTransport = URLSessionTransport()) {
    self.transport = transport
  }

  public struct Fetched: Sendable {
    public var feedUrl: String
    public var feed: ParsedFeed
    /// Permanent redirect / `itunes:new-feed-url` target, when the feed moved.
    public var movedTo: String?
  }

  public func fetch(_ rawUrl: String, depth: Int = 0) async throws -> Fetched {
    var urlString = try MiniPodIdentity.prepareUrl(rawUrl)
    if let id = Discovery.applePodcastId(from: urlString) {
      let results = try await Discovery.Client(transport: transport).lookupItunes(ids: [id])
      guard let feed = results.first?.feedUrl else {
        throw MiniPodError(.notFound, "Apple Podcasts id \(id) has no public RSS feed")
      }
      urlString = feed
    }
    guard let url = URL(string: urlString) else {
      throw MiniPodError(.invalidURL, "Invalid feed URL: \(rawUrl)")
    }
    var req = MiniPodHTTP.request(url)
    req.setValue(
      "application/rss+xml, application/atom+xml, application/xml;q=0.9, text/xml;q=0.8, */*;q=0.5",
      forHTTPHeaderField: "Accept")
    let (data, resp) = try await transport.send(req)
    guard (200..<300).contains(resp.statusCode) else {
      throw MiniPodError(.network, "Feed request failed with HTTP \(resp.statusCode)")
    }
    let finalUrl = resp.url?.absoluteString ?? urlString
    do {
      let feed = try FeedParser.parse(data: data, baseUrl: finalUrl)
      var moved: String?
      if let n = feed.newFeedUrl, n != urlString { moved = n }
      return Fetched(feedUrl: urlString, feed: feed, movedTo: moved)
    } catch {
      // Maybe an HTML landing page: try feed autodiscovery once.
      guard depth == 0,
        let html = String(data: data, encoding: .utf8) ?? String(data: data, encoding: .isoLatin1),
        let link = Discovery.discoverFeedLinks(html: html, baseUrl: finalUrl).first
      else { throw error }
      return try await fetch(link, depth: depth + 1)
    }
  }
}
