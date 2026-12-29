import Foundation

/// Native implementation of Capacitor's built-in `CapacitorHttp` plugin (`request`, `get`,
/// `post`, `put`, `patch`, `delete`), used by `native-bridge.js` for patched non-GET `fetch` /
/// `XMLHttpRequest` calls and by direct `CapacitorHttp.*` calls.
public enum CapacitorHttpClient {
  /// Builds the `URLRequest` for `HttpOptions` (`url`, `method`, `headers`, `params`, `data`,
  /// `dataType`, `connectTimeout`, `readTimeout`, `disableRedirects`, `shouldEncodeUrlParams`).
  public static func makeRequest(_ options: [String: Any], defaultMethod: String = "GET") throws
    -> URLRequest
  {
    guard let urlString = options["url"] as? String,
      var components = URLComponents(string: urlString)
    else {
      throw CapacitorPluginError("Invalid URL", code: "INVALID_URL")
    }
    if let params = options["params"] as? [String: Any], !params.isEmpty {
      var items = components.queryItems ?? []
      for key in params.keys.sorted() {
        if let list = params[key] as? [Any] {
          items.append(contentsOf: list.map { URLQueryItem(name: key, value: stringify($0)) })
        } else if let value = params[key] {
          items.append(URLQueryItem(name: key, value: stringify(value)))
        }
      }
      components.queryItems = items
    }
    guard let url = components.url, let scheme = url.scheme?.lowercased(),
      scheme == "http" || scheme == "https"
    else {
      throw CapacitorPluginError("Invalid URL", code: "INVALID_URL")
    }
    var request = URLRequest(url: url)
    request.httpMethod = ((options["method"] as? String) ?? defaultMethod).uppercased()
    let timeoutMs = max(
      (options["connectTimeout"] as? NSNumber)?.doubleValue ?? 0,
      (options["readTimeout"] as? NSNumber)?.doubleValue ?? 0)
    request.timeoutInterval = timeoutMs > 0 ? timeoutMs / 1000 : 60
    var headers: [String: String] = [:]
    for (key, value) in (options["headers"] as? [String: Any]) ?? [:] {
      // Android-only workaround header (`x-cap-user-agent`) becomes the real User-Agent.
      if key.lowercased() == "x-cap-user-agent" {
        headers["User-Agent"] = stringify(value); continue
      }
      headers[key] = stringify(value)
    }
    for (key, value) in headers { request.setValue(value, forHTTPHeaderField: key) }
    if let body = try makeBody(
      data: options["data"], dataType: options["dataType"] as? String,
      contentType: request.value(forHTTPHeaderField: "Content-Type"), request: &request)
    {
      request.httpBody = body
    }
    return request
  }

  /// Request body for the `data` / `dataType` pair produced by `native-bridge.js` `convertBody`.
  static func makeBody(
    data: Any?, dataType: String?, contentType: String?, request: inout URLRequest
  ) throws -> Data? {
    guard let data, !(data is NSNull) else { return nil }
    let type = (dataType ?? "").lowercased()
    let ct = (contentType ?? "").lowercased()
    if ["file", "base64", "base64file"].contains(type), let text = data as? String {
      return try CapacitorFilesystem.decodeBase64(text)
    }
    if type == "formdata", let parts = data as? [[String: Any]] {
      var boundary =
        "----MiniPodFormBoundary\(UUID().uuidString.replacingOccurrences(of: "-", with: ""))"
      if let range = contentType?.range(of: "boundary=", options: .caseInsensitive) {
        boundary = String(contentType![range.upperBound...]).trimmingCharacters(
          in: CharacterSet(charactersIn: "\" "))
      } else {
        request.setValue(
          "multipart/form-data; boundary=\(boundary)", forHTTPHeaderField: "Content-Type")
      }
      return try multipartBody(parts, boundary: boundary)
    }
    if let text = data as? String {
      return Data(text.utf8)
    }
    if ct.contains("application/x-www-form-urlencoded"), let dict = data as? [String: Any] {
      var components = URLComponents()
      components.queryItems = dict.keys.sorted().map {
        URLQueryItem(name: $0, value: stringify(dict[$0]!))
      }
      return Data(
        (components.percentEncodedQuery ?? "").replacingOccurrences(of: "+", with: "%2B").utf8)
    }
    if JSONSerialization.isValidJSONObject(data) {
      if request.value(forHTTPHeaderField: "Content-Type") == nil {
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
      }
      return try JSONSerialization.data(withJSONObject: data, options: [.fragmentsAllowed])
    }
    return Data(stringify(data).utf8)
  }

  static func multipartBody(_ parts: [[String: Any]], boundary: String) throws -> Data {
    var body = Data()
    func append(_ s: String) { body.append(Data(s.utf8)) }
    for part in parts {
      guard let key = part["key"] as? String else { continue }
      append("--\(boundary)\r\n")
      if (part["type"] as? String) == "base64File" {
        let fileName = (part["fileName"] as? String) ?? "file"
        let contentType = (part["contentType"] as? String) ?? "application/octet-stream"
        append("Content-Disposition: form-data; name=\"\(key)\"; filename=\"\(fileName)\"\r\n")
        append("Content-Type: \(contentType)\r\n\r\n")
        body.append(try CapacitorFilesystem.decodeBase64((part["value"] as? String) ?? ""))
      } else {
        append("Content-Disposition: form-data; name=\"\(key)\"\r\n\r\n")
        append(stringify(part["value"] ?? ""))
      }
      append("\r\n")
    }
    append("--\(boundary)--\r\n")
    return body
  }

  /// `HttpResponse` `{ data, status, headers, url }`. `data` is parsed JSON for
  /// `application/json`, base64 for `responseType` `arraybuffer`/`blob`, else text.
  public static func makeResponse(data: Data, response: HTTPURLResponse, responseType: String?)
    -> [String: Any]
  {
    var headers: [String: String] = [:]
    for (key, value) in response.allHeaderFields {
      headers[String(describing: key)] = String(describing: value)
    }
    let contentType = (response.value(forHTTPHeaderField: "Content-Type") ?? "").lowercased()
    let type = (responseType ?? "text").lowercased()
    let payload: Any
    if type == "arraybuffer" || type == "blob" {
      payload = data.base64EncodedString()
    } else if contentType.contains("application/json") || type == "json" {
      payload =
        (try? JSONSerialization.jsonObject(with: data, options: [.fragmentsAllowed]))
        ?? decodeText(data)
    } else {
      payload = decodeText(data)
    }
    return [
      "data": payload,
      "status": response.statusCode,
      "headers": headers,
      "url": response.url?.absoluteString ?? "",
    ]
  }

  static func decodeText(_ data: Data) -> String {
    String(data: data, encoding: .utf8) ?? String(data: data, encoding: .isoLatin1) ?? ""
  }

  static func stringify(_ value: Any) -> String {
    switch value {
    case let s as String: return s
    case let n as NSNumber:
      if CFGetTypeID(n) == CFBooleanGetTypeID() { return n.boolValue ? "true" : "false" }
      return n.stringValue
    default:
      if JSONSerialization.isValidJSONObject(value),
        let data = try? JSONSerialization.data(withJSONObject: value),
        let s = String(data: data, encoding: .utf8)
      {
        return s
      }
      return String(describing: value)
    }
  }

  /// Performs the request; `completion` receives the `HttpResponse` dictionary or an error.
  public static func perform(
    _ options: [String: Any], defaultMethod: String = "GET", session: URLSession = .shared,
    completion: @escaping @Sendable (Result<[String: Any], CapacitorPluginError>) -> Void
  ) {
    let request: URLRequest
    do {
      request = try makeRequest(options, defaultMethod: defaultMethod)
    } catch let error as CapacitorPluginError {
      completion(.failure(error))
      return
    } catch {
      completion(.failure(CapacitorPluginError(error.localizedDescription)))
      return
    }
    let responseType = options["responseType"] as? String
    let disableRedirects = (options["disableRedirects"] as? Bool) ?? false
    let delegate = disableRedirects ? NoRedirectDelegate() : nil
    let task = session.dataTask(with: request) { data, response, error in
      if let error {
        completion(
          .failure(
            CapacitorPluginError(
              error.localizedDescription,
              code: (error as NSError).code == NSURLErrorTimedOut ? "TIMEOUT" : nil)))
        return
      }
      guard let http = response as? HTTPURLResponse else {
        completion(.failure(CapacitorPluginError("No HTTP response")))
        return
      }
      completion(
        .success(makeResponse(data: data ?? Data(), response: http, responseType: responseType)))
    }
    if let delegate { task.delegate = delegate }
    task.resume()
  }

  private final class NoRedirectDelegate: NSObject, URLSessionTaskDelegate, @unchecked Sendable {
    func urlSession(
      _ session: URLSession, task: URLSessionTask,
      willPerformHTTPRedirection response: HTTPURLResponse,
      newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void
    ) {
      completionHandler(nil)
    }
  }
}

/// Streams an HTTP(S) URL to disk (`Filesystem.downloadFile`), reporting cumulative progress.
public final class CapacitorDownloader: NSObject, URLSessionDataDelegate, @unchecked Sendable {
  public typealias Progress = @Sendable (_ bytes: Int64, _ contentLength: Int64) -> Void
  public typealias Completion = @Sendable (Result<URL, CapacitorPluginError>) -> Void

  private let lock = NSLock()
  private var session: URLSession!
  private var jobs: [Int: Job] = [:]

  private final class Job {
    let destination: URL
    let temp: URL
    let handle: FileHandle
    let progress: Progress?
    let completion: Completion
    var received: Int64 = 0
    var expected: Int64 = 0
    var status = 0
    var lastEmit = Date.distantPast

    init(
      destination: URL, temp: URL, handle: FileHandle, progress: Progress?,
      completion: @escaping Completion
    ) {
      self.destination = destination
      self.temp = temp
      self.handle = handle
      self.progress = progress
      self.completion = completion
    }
  }

  public override init() {
    super.init()
    let config = URLSessionConfiguration.default
    config.timeoutIntervalForRequest = 60
    config.timeoutIntervalForResource = 60 * 60 * 6
    session = URLSession(configuration: config, delegate: self, delegateQueue: nil)
  }

  /// Starts a download; returns a cancel closure.
  @discardableResult
  public func download(
    _ options: [String: Any], to destination: URL, progress: Progress?,
    completion: @escaping Completion
  ) -> () -> Void {
    let request: URLRequest
    do {
      request = try CapacitorHttpClient.makeRequest(options)
    } catch let error as CapacitorPluginError {
      completion(.failure(error))
      return {}
    } catch {
      completion(.failure(CapacitorPluginError(error.localizedDescription)))
      return {}
    }
    let fm = FileManager.default
    do {
      try fm.createDirectory(
        at: destination.deletingLastPathComponent(), withIntermediateDirectories: true)
      let temp = destination.deletingLastPathComponent()
        .appendingPathComponent(".\(destination.lastPathComponent).\(UUID().uuidString).part")
      fm.createFile(atPath: temp.path, contents: nil)
      let handle = try FileHandle(forWritingTo: temp)
      let task = session.dataTask(with: request)
      lock.lock()
      jobs[task.taskIdentifier] = Job(
        destination: destination, temp: temp, handle: handle, progress: progress,
        completion: completion)
      lock.unlock()
      task.resume()
      return { task.cancel() }
    } catch {
      completion(
        .failure(
          CapacitorPluginError("Unable to create destination: \(error.localizedDescription)")))
      return {}
    }
  }

  private func job(_ task: URLSessionTask) -> Job? {
    lock.lock()
    defer { lock.unlock() }
    return jobs[task.taskIdentifier]
  }

  public func urlSession(
    _ session: URLSession, dataTask: URLSessionDataTask, didReceive response: URLResponse,
    completionHandler: @escaping (URLSession.ResponseDisposition) -> Void
  ) {
    if let job = job(dataTask) {
      job.status = (response as? HTTPURLResponse)?.statusCode ?? 200
      job.expected = max(0, response.expectedContentLength)
    }
    completionHandler(.allow)
  }

  public func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data)
  {
    guard let job = job(dataTask) else { return }
    do {
      try job.handle.write(contentsOf: data)
    } catch {
      dataTask.cancel()
      return
    }
    job.received += Int64(data.count)
    let now = Date()
    if now.timeIntervalSince(job.lastEmit) >= 0.1 {
      job.lastEmit = now
      job.progress?(job.received, job.expected)
    }
  }

  public func urlSession(
    _ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?
  ) {
    lock.lock()
    let job = jobs.removeValue(forKey: task.taskIdentifier)
    lock.unlock()
    guard let job else { return }
    try? job.handle.close()
    let fm = FileManager.default
    if let error {
      try? fm.removeItem(at: job.temp)
      let cancelled = (error as NSError).code == NSURLErrorCancelled
      job.completion(
        .failure(
          CapacitorPluginError(cancelled ? "Download cancelled" : error.localizedDescription)))
      return
    }
    guard (200..<300).contains(job.status) else {
      try? fm.removeItem(at: job.temp)
      job.completion(
        .failure(CapacitorPluginError("HTTP \(job.status)", code: "HTTP_\(job.status)")))
      return
    }
    job.progress?(job.received, max(job.expected, job.received))
    do {
      if fm.fileExists(atPath: job.destination.path) { try fm.removeItem(at: job.destination) }
      try fm.moveItem(at: job.temp, to: job.destination)
      job.completion(.success(job.destination))
    } catch {
      try? fm.removeItem(at: job.temp)
      job.completion(.failure(CapacitorPluginError(error.localizedDescription)))
    }
  }
}
