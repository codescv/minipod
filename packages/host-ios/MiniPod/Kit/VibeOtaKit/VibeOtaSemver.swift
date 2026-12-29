import Foundation

/// Strict SemVer validator and comparator matching Android `VibeOtaSemver`.
public enum VibeOtaSemver {
  private static let maxVersionLength = 64

  public static func isValid(_ version: String?) -> Bool {
    guard let version, !version.isEmpty, version.count <= maxVersionLength else { return false }
    return parseStrict(version) != nil
  }

  /// Compares two SemVer strings (accepting optional leading `v`). Release versions sort higher
  /// than prerelease versions of the same `major.minor.patch`.
  public static func compare(_ rawA: String, _ rawB: String) -> Int {
    let a = parseLenient(rawA)
    let b = parseLenient(rawB)
    if a.major != b.major { return a.major < b.major ? -1 : 1 }
    if a.minor != b.minor { return a.minor < b.minor ? -1 : 1 }
    if a.patch != b.patch { return a.patch < b.patch ? -1 : 1 }
    if a.pre.isEmpty && b.pre.isEmpty { return 0 }
    if a.pre.isEmpty { return 1 }
    if b.pre.isEmpty { return -1 }

    let len = min(a.pre.count, b.pre.count)
    for i in 0..<len {
      let pa = a.pre[i]
      let pb = b.pre[i]
      if pa == pb { continue }
      let numA = isDigits(pa)
      let numB = isDigits(pb)
      if numA && numB {
        let cmp = compareNumericStrings(pa, pb)
        if cmp != 0 { return cmp }
      } else if numA {
        return -1
      } else if numB {
        return 1
      } else {
        return pa < pb ? -1 : 1
      }
    }
    if a.pre.count == b.pre.count { return 0 }
    return a.pre.count < b.pre.count ? -1 : 1
  }

  private struct Parsed {
    let major: Int64
    let minor: Int64
    let patch: Int64
    let pre: [String]
  }

  private static func parseLenient(_ raw: String) -> Parsed {
    var s = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    if s.hasPrefix("v") || s.hasPrefix("V") {
      s = String(s.dropFirst()).trimmingCharacters(in: .whitespacesAndNewlines)
    }
    return parseStrict(s) ?? Parsed(major: 0, minor: 0, patch: 0, pre: [])
  }

  private static func parseStrict(_ s: String) -> Parsed? {
    guard !s.isEmpty, s.count <= maxVersionLength else { return nil }
    let corePart: Substring
    let prePart: Substring?
    if let dash = s.firstIndex(of: "-") {
      corePart = s[..<dash]
      prePart = s[s.index(after: dash)...]
    } else {
      corePart = s[...]
      prePart = nil
    }

    let nums = corePart.split(separator: ".", omittingEmptySubsequences: false)
    guard nums.count == 3 else { return nil }
    for n in nums {
      guard !n.isEmpty, n.count <= 9, isDigits(String(n)) else { return nil }
    }
    guard let major = Int64(nums[0]), let minor = Int64(nums[1]), let patch = Int64(nums[2]) else {
      return nil
    }

    var pre: [String] = []
    if let prePart {
      guard !prePart.isEmpty else { return nil }
      let parts = prePart.split(separator: ".", omittingEmptySubsequences: false)
      for part in parts {
        guard !part.isEmpty else { return nil }
        for scalar in part.unicodeScalars {
          let v = scalar.value
          let ok =
            (v >= 0x30 && v <= 0x39)  // 0-9
            || (v >= 0x41 && v <= 0x5A)  // A-Z
            || (v >= 0x61 && v <= 0x7A)  // a-z
            || v == 0x2D  // -
          if !ok { return nil }
        }
        pre.append(String(part))
      }
    }
    return Parsed(major: major, minor: minor, patch: patch, pre: pre)
  }

  private static func isDigits(_ s: String) -> Bool {
    guard !s.isEmpty else { return false }
    return s.unicodeScalars.allSatisfy { $0.value >= 0x30 && $0.value <= 0x39 }
  }

  private static func compareNumericStrings(_ a: String, _ b: String) -> Int {
    let na = stripLeadingZeros(a)
    let nb = stripLeadingZeros(b)
    if na.count != nb.count { return na.count < nb.count ? -1 : 1 }
    if na == nb { return 0 }
    return na < nb ? -1 : 1
  }

  private static func stripLeadingZeros(_ s: String) -> String {
    var idx = s.startIndex
    let last = s.index(before: s.endIndex)
    while idx < last && s[idx] == "0" {
      idx = s.index(after: idx)
    }
    return String(s[idx...])
  }
}
