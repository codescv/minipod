import Compression
import Foundation

/// Hardened ZIP extractor built on Apple's `Compression` framework (stored + raw DEFLATE, ZIP64
/// aware) with strict security guards:
/// - Verifies ZIP local header magic (`PK\x03\x04`) and unconditional IEEE CRC-32 per entry.
/// - Rejects encrypted entries, symlinks (`S_IFLNK`), Zip Slip (`..`, leading `/`, `\`, NUL,
///   control chars), duplicate case-insensitive paths, and `native-bridge.js`.
/// - Enforces canonical destination directory prefix containment, entry count cap, per-entry cap,
///   total uncompressed size cap (overflow-safe), and streaming DEFLATE completion bounds.
/// - Requires a valid non-empty root `index.html` (`<= 1 MiB`).
public enum VibeOtaZip {
  public static let maxIndexHtmlBytes: Int64 = 1024 * 1024

  private static let crcTable: [UInt32] = (0..<256).map { i -> UInt32 in
    var c = UInt32(i)
    for _ in 0..<8 { c = (c & 1) != 0 ? 0xEDB8_8320 ^ (c >> 1) : c >> 1 }
    return c
  }

  public static func crc32(_ data: Data) -> UInt32 {
    var crc: UInt32 = 0xFFFF_FFFF
    data.withUnsafeBytes { (buf: UnsafeRawBufferPointer) in
      for b in buf { crc = crcTable[Int((crc ^ UInt32(b)) & 0xFF)] ^ (crc >> 8) }
    }
    return crc ^ 0xFFFF_FFFF
  }

  private struct CentralEntry {
    let rawPath: String
    let gpFlags: UInt16
    let compressionMethod: UInt16
    let compressedSize: UInt64
    let uncompressedSize: UInt64
    let localHeaderOffset: UInt64
    let crc32: UInt32
    let externalAttrs: UInt32
    let versionMadeBy: UInt16
  }

  public static func extractSafe(zipURL: URL, to destDir: URL, config: VibeOtaConfig) throws {
    let data: Data
    do {
      data = try Data(contentsOf: zipURL, options: .mappedIfSafe)
    } catch {
      throw VibeOtaError.zipError("unable to read archive")
    }
    try extractSafe(data: data, to: destDir, config: config)
  }

  public static func extractSafe(data: Data, to destDir: URL, config: VibeOtaConfig) throws {
    guard config.maxEntryCount > 0, config.maxEntryBytes > 0, config.maxUncompressedBytes > 0 else {
      throw VibeOtaError.zipError("invalid extraction limits")
    }
    guard data.count >= 22, u32(data, 0) == 0x0403_4B50 else {
      throw VibeOtaError.zipError("archive does not start with ZIP magic")
    }

    let entries = try parseCentralDirectory(data, maxEntries: config.maxEntryCount)
    let fm = FileManager.default
    try fm.createDirectory(at: destDir, withIntermediateDirectories: true)
    let canonicalDest = destDir.resolvingSymlinksInPath().standardizedFileURL
    let allowedPrefix =
      canonicalDest.path.hasSuffix("/") ? canonicalDest.path : canonicalDest.path + "/"

    var seenPaths: Set<String> = []
    var totalUncompressed: Int64 = 0

    for entry in entries {
      // Reject traditional (bit 0 = 0x0001) and strong (bit 6 = 0x0040) ZIP encryption flags.
      if (entry.gpFlags & 0x0041) != 0 {
        throw VibeOtaError.zipError("encrypted ZIP entries are forbidden: \(entry.rawPath)")
      }

      // Reject Unix symlinks (S_IFMT == S_IFLNK = 0o120000).
      let hostOS = entry.versionMadeBy >> 8
      if hostOS == 3 || hostOS == 19 {
        let mode = (entry.externalAttrs >> 16) & 0xF000
        if mode == 0xA000 {
          throw VibeOtaError.zipError("symlinks are forbidden in OTA archive: \(entry.rawPath)")
        }
      }

      let isDir = entry.rawPath.hasSuffix("/")
      let relPath = try sanitizeEntryPath(entry.rawPath, isDirectory: isDir)
      if isDir {
        if !relPath.isEmpty {
          let dirURL = try resolveContained(
            canonicalDest, allowedPrefix: allowedPrefix, relPath: relPath)
          var existingIsDir: ObjCBool = false
          if fm.fileExists(atPath: dirURL.path, isDirectory: &existingIsDir)
            && !existingIsDir.boolValue
          {
            throw VibeOtaError.zipError("directory collides with file: \(relPath)")
          }
          try fm.createDirectory(at: dirURL, withIntermediateDirectories: true)
        }
        continue
      }

      let lowerRel = relPath.lowercased()
      if lowerRel == "native-bridge.js" || lowerRel.hasSuffix("/native-bridge.js") {
        throw VibeOtaError.zipError("OTA archive must not contain native-bridge.js")
      }
      if !seenPaths.insert(lowerRel).inserted {
        throw VibeOtaError.zipError("duplicate entry in OTA archive: \(relPath)")
      }

      guard let entrySize = Int64(exactly: entry.uncompressedSize),
        entrySize >= 0,
        entrySize <= config.maxEntryBytes
      else {
        throw VibeOtaError.zipError("entry exceeds size cap: \(relPath)")
      }
      let (nextTotal, overflow) = totalUncompressed.addingReportingOverflow(entrySize)
      guard !overflow, nextTotal <= config.maxUncompressedBytes else {
        throw VibeOtaError.zipError("archive exceeds uncompressed size cap")
      }
      totalUncompressed = nextTotal

      guard let maxEntryInt = Int(exactly: config.maxEntryBytes) else {
        throw VibeOtaError.zipError("entry cap exceeds addressable memory")
      }
      let content = try extractEntryData(data, entry: entry, maxEntryBytes: maxEntryInt)
      let outURL = try resolveContained(
        canonicalDest, allowedPrefix: allowedPrefix, relPath: relPath)
      let parentURL = outURL.deletingLastPathComponent()
      try fm.createDirectory(at: parentURL, withIntermediateDirectories: true)
      let canonicalParent = parentURL.resolvingSymlinksInPath().standardizedFileURL.path
      guard canonicalParent == canonicalDest.path || canonicalParent.hasPrefix(allowedPrefix) else {
        throw VibeOtaError.zipError("parent escapes destination: \(relPath)")
      }
      try content.write(to: outURL, options: .atomic)
    }

    let indexURL = canonicalDest.appendingPathComponent("index.html")
    var isDir: ObjCBool = false
    guard fm.fileExists(atPath: indexURL.path, isDirectory: &isDir), !isDir.boolValue,
      let attrs = try? fm.attributesOfItem(atPath: indexURL.path),
      let size = attrs[.size] as? Int64,
      size > 0, size <= maxIndexHtmlBytes
    else {
      throw VibeOtaError.zipError("OTA bundle missing valid index.html")
    }
  }

  static func sanitizeEntryPath(_ rawName: String, isDirectory: Bool) throws -> String {
    guard !rawName.isEmpty else {
      throw VibeOtaError.zipError("empty ZIP entry name")
    }
    if rawName.contains("\0") || rawName.contains("\\") {
      throw VibeOtaError.zipError("illegal character in ZIP entry: \(rawName)")
    }
    for scalar in rawName.unicodeScalars where scalar.value < 0x20 {
      throw VibeOtaError.zipError("control character in ZIP entry")
    }
    if rawName.hasPrefix("/") {
      throw VibeOtaError.zipError("absolute path in ZIP entry: \(rawName)")
    }
    let trimmed = isDirectory && rawName.hasSuffix("/") ? String(rawName.dropLast()) : rawName
    if trimmed.isEmpty && isDirectory { return "" }
    let segments = trimmed.split(separator: "/", omittingEmptySubsequences: false)
    for seg in segments {
      if seg.isEmpty || seg == "." || seg == ".." {
        throw VibeOtaError.zipError("path traversal or invalid segment in ZIP entry: \(rawName)")
      }
    }
    return trimmed
  }

  private static func resolveContained(
    _ canonicalDest: URL, allowedPrefix: String, relPath: String
  ) throws -> URL {
    let candidate = canonicalDest.appendingPathComponent(relPath).standardizedFileURL
    guard candidate.path.hasPrefix(allowedPrefix) else {
      throw VibeOtaError.zipError("ZIP entry escapes destination directory: \(relPath)")
    }
    return candidate
  }

  private static func extractEntryData(
    _ data: Data, entry: CentralEntry, maxEntryBytes: Int
  ) throws -> Data {
    guard let base = Int(exactly: entry.localHeaderOffset),
      base >= 0, base <= data.count - 30,
      u32(data, base) == 0x0403_4B50
    else {
      throw VibeOtaError.zipError("bad local header for \(entry.rawPath)")
    }
    let localFlags = u16(data, base + 6)
    if (localFlags & 0x0041) != 0 {
      throw VibeOtaError.zipError("encrypted local ZIP entry: \(entry.rawPath)")
    }
    let nameLen = Int(u16(data, base + 26))
    let extraLen = Int(u16(data, base + 28))
    let start = base + 30 + nameLen + extraLen
    guard let csize = Int(exactly: entry.compressedSize),
      csize >= 0, csize <= data.count, start <= data.count - csize
    else {
      throw VibeOtaError.zipError("entry exceeds archive bounds: \(entry.rawPath)")
    }
    guard let usize = Int(exactly: entry.uncompressedSize), usize >= 0, usize <= maxEntryBytes
    else {
      throw VibeOtaError.zipError("entry uncompressed size out of bounds: \(entry.rawPath)")
    }
    let raw = data.subdata(in: (data.startIndex + start)..<(data.startIndex + start + csize))
    let out: Data
    switch entry.compressionMethod {
    case 0:
      guard raw.count == usize else {
        throw VibeOtaError.zipError("stored size mismatch for \(entry.rawPath)")
      }
      out = raw
    case 8:
      out = try inflateRawDeflate(raw, expectedSize: usize)
    default:
      throw VibeOtaError.zipError("unsupported compression method \(entry.compressionMethod)")
    }
    guard crc32(out) == entry.crc32 else {
      throw VibeOtaError.zipError("CRC mismatch for \(entry.rawPath)")
    }
    return out
  }

  /// Streaming raw DEFLATE decoder requiring exact `COMPRESSION_STATUS_END` completion and exact
  /// `expectedSize` output (rejects silently truncated or oversized streams, including 0-byte).
  private static func inflateRawDeflate(_ raw: Data, expectedSize: Int) throws -> Data {
    guard expectedSize >= 0 else {
      throw VibeOtaError.zipError("negative expected DEFLATE size")
    }
    if expectedSize > 0 {
      guard !raw.isEmpty, expectedSize / 1032 <= raw.count else {
        throw VibeOtaError.zipError("implausible DEFLATE expansion ratio")
      }
    }
    let dummyDst = UnsafeMutablePointer<UInt8>.allocate(capacity: 1)
    let dummySrc = UnsafeMutablePointer<UInt8>.allocate(capacity: 1)
    defer {
      dummyDst.deallocate()
      dummySrc.deallocate()
    }
    var stream = compression_stream(
      dst_ptr: dummyDst,
      dst_size: 0,
      src_ptr: UnsafePointer(dummySrc),
      src_size: 0,
      state: nil
    )
    guard
      compression_stream_init(&stream, COMPRESSION_STREAM_DECODE, COMPRESSION_ZLIB)
        == COMPRESSION_STATUS_OK
    else {
      throw VibeOtaError.zipError("failed to initialize DEFLATE decoder")
    }
    defer { compression_stream_destroy(&stream) }

    var out = Data()
    out.reserveCapacity(expectedSize)
    let chunkSize = 32 * 1024
    var dstBuf = [UInt8](repeating: 0, count: chunkSize)

    let finalStatus: compression_status = raw.withUnsafeBytes { rawBuf in
      let srcBase = rawBuf.bindMemory(to: UInt8.self).baseAddress ?? UnsafePointer(dummySrc)
      stream.src_ptr = srcBase
      stream.src_size = raw.count

      while true {
        let stepStatus: compression_status = dstBuf.withUnsafeMutableBytes { dstRaw in
          let dstBase = dstRaw.bindMemory(to: UInt8.self).baseAddress!
          stream.dst_ptr = dstBase
          stream.dst_size = chunkSize
          let res = compression_stream_process(
            &stream, Int32(COMPRESSION_STREAM_FINALIZE.rawValue))
          let produced = chunkSize - stream.dst_size
          if produced > 0 {
            if out.count + produced > expectedSize {
              return COMPRESSION_STATUS_ERROR
            }
            out.append(dstBase, count: produced)
          }
          return res
        }
        if stepStatus == COMPRESSION_STATUS_END {
          return COMPRESSION_STATUS_END
        }
        if stepStatus != COMPRESSION_STATUS_OK {
          return stepStatus
        }
        if stream.src_size == 0 && stream.dst_size == chunkSize {
          return COMPRESSION_STATUS_ERROR
        }
      }
    }

    guard finalStatus == COMPRESSION_STATUS_END, out.count == expectedSize else {
      throw VibeOtaError.zipError(
        "DEFLATE stream mismatch (inflated \(out.count) of \(expectedSize) bytes)")
    }
    return out
  }

  private static func parseCentralDirectory(_ data: Data, maxEntries: Int) throws -> [CentralEntry]
  {
    let minOffset = max(0, data.count - 65_557)
    var eocdOffset: Int?
    var pos = data.count - 22
    while pos >= minOffset {
      if u32(data, pos) == 0x0605_4B50 {
        let commentLen = Int(u16(data, pos + 20))
        if pos + 22 + commentLen == data.count {
          eocdOffset = pos
          break
        }
      }
      pos -= 1
    }
    guard let eocd = eocdOffset else {
      throw VibeOtaError.zipError("missing end-of-central-directory record")
    }

    var totalEntries = UInt64(u16(data, eocd + 10))
    var cdSize = UInt64(u32(data, eocd + 12))
    var cdOffset = UInt64(u32(data, eocd + 16))

    if totalEntries == 0xFFFF || cdSize == 0xFFFF_FFFF || cdOffset == 0xFFFF_FFFF,
      eocd >= 20, u32(data, eocd - 20) == 0x0706_4B50
    {
      let z64Offset = u64(data, eocd - 12)
      guard let z64 = Int(exactly: z64Offset), z64 >= 0, z64 <= data.count - 56,
        u32(data, z64) == 0x0606_4B50
      else {
        throw VibeOtaError.zipError("corrupt ZIP64 EOCD")
      }
      totalEntries = u64(data, z64 + 32)
      cdSize = u64(data, z64 + 40)
      cdOffset = u64(data, z64 + 48)
    }

    guard maxEntries > 0, let entryCount = Int(exactly: totalEntries), entryCount <= maxEntries
    else {
      throw VibeOtaError.zipError("OTA archive exceeds max entry count")
    }
    guard let start = Int(exactly: cdOffset), let size = Int(exactly: cdSize),
      start >= 0, size >= 0, start <= data.count - size
    else {
      throw VibeOtaError.zipError("central directory out of bounds")
    }

    let end = start + size
    var cursor = start
    var entries: [CentralEntry] = []
    entries.reserveCapacity(entryCount)

    for _ in 0..<entryCount {
      guard cursor <= end - 46, u32(data, cursor) == 0x0201_4B50 else {
        throw VibeOtaError.zipError("corrupt central directory entry")
      }
      let versionMadeBy = u16(data, cursor + 4)
      let gpFlags = u16(data, cursor + 8)
      let method = u16(data, cursor + 10)
      let crc = u32(data, cursor + 16)
      var compSize = UInt64(u32(data, cursor + 20))
      var uncompSize = UInt64(u32(data, cursor + 24))
      let nameLen = Int(u16(data, cursor + 28))
      let extraLen = Int(u16(data, cursor + 30))
      let commentLen = Int(u16(data, cursor + 32))
      let externalAttrs = u32(data, cursor + 38)
      var localOffset = UInt64(u32(data, cursor + 42))

      let headerEnd = cursor + 46 + nameLen + extraLen + commentLen
      guard headerEnd <= end else {
        throw VibeOtaError.zipError("truncated central directory entry")
      }
      let nameData = data.subdata(
        in: (data.startIndex + cursor + 46)..<(data.startIndex + cursor + 46 + nameLen))
      guard let name = String(data: nameData, encoding: .utf8) else {
        throw VibeOtaError.zipError("non-UTF8 ZIP entry name")
      }

      if compSize == 0xFFFF_FFFF || uncompSize == 0xFFFF_FFFF || localOffset == 0xFFFF_FFFF {
        var extraPos = cursor + 46 + nameLen
        let extraEnd = extraPos + extraLen
        while extraPos <= extraEnd - 4 {
          let tag = u16(data, extraPos)
          let len = Int(u16(data, extraPos + 2))
          extraPos += 4
          guard extraPos + len <= extraEnd else { break }
          if tag == 0x0001 {
            var p = extraPos
            if uncompSize == 0xFFFF_FFFF && p + 8 <= extraPos + len {
              uncompSize = u64(data, p)
              p += 8
            }
            if compSize == 0xFFFF_FFFF && p + 8 <= extraPos + len {
              compSize = u64(data, p)
              p += 8
            }
            if localOffset == 0xFFFF_FFFF && p + 8 <= extraPos + len {
              localOffset = u64(data, p)
            }
            break
          }
          extraPos += len
        }
      }

      entries.append(
        CentralEntry(
          rawPath: name,
          gpFlags: gpFlags,
          compressionMethod: method,
          compressedSize: compSize,
          uncompressedSize: uncompSize,
          localHeaderOffset: localOffset,
          crc32: crc,
          externalAttrs: externalAttrs,
          versionMadeBy: versionMadeBy
        ))
      cursor = headerEnd
    }

    return entries
  }

  private static func u16(_ d: Data, _ o: Int) -> UInt16 {
    let b0 = UInt16(d[d.startIndex + o])
    let b1 = UInt16(d[d.startIndex + o + 1])
    return b0 | (b1 << 8)
  }

  private static func u32(_ d: Data, _ o: Int) -> UInt32 {
    let b0 = UInt32(d[d.startIndex + o])
    let b1 = UInt32(d[d.startIndex + o + 1])
    let b2 = UInt32(d[d.startIndex + o + 2])
    let b3 = UInt32(d[d.startIndex + o + 3])
    return b0 | (b1 << 8) | (b2 << 16) | (b3 << 24)
  }

  private static func u64(_ d: Data, _ o: Int) -> UInt64 {
    UInt64(u32(d, o)) | (UInt64(u32(d, o + 4)) << 32)
  }
}
