import Foundation

/// Base-62 fractional indexing (Greenspan / Figma algorithm, ARCHITECTURE.md §7.4), byte-for-byte
/// compatible with MiniPod's `fractional-index.ts` so queue positions written on Android / PC
/// sort identically on iOS.
public enum FractionalIndex {
  public static let digits = Array("0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz")
  public static let rebalanceLength = 64
  static let smallestInteger = "A00000000000000000000000000"
  static let integerZero = "a0"

  private static func digitIndex(_ c: Character) -> Int? { digits.firstIndex(of: c) }

  private static func index(_ c: Character) throws -> Int {
    guard let i = digitIndex(c) else {
      throw MiniPodError(.invalidArgument, "Invalid fractional-index digit \"\(c)\"")
    }
    return i
  }

  static func integerLength(_ head: Character) throws -> Int {
    guard let ascii = head.asciiValue else {
      throw MiniPodError(.invalidArgument, "Invalid fractional-index key head: \"\(head)\"")
    }
    if ascii >= 97 && ascii <= 122 { return Int(ascii) - 97 + 2 }
    if ascii >= 65 && ascii <= 90 { return 90 - Int(ascii) + 2 }
    throw MiniPodError(.invalidArgument, "Invalid fractional-index key head: \"\(head)\"")
  }

  static func integerPart(_ key: String) throws -> String {
    guard let head = key.first else {
      throw MiniPodError(.invalidArgument, "Empty fractional-index key")
    }
    let len = try integerLength(head)
    guard len <= key.count else {
      throw MiniPodError(.invalidArgument, "Invalid fractional-index key: \"\(key)\"")
    }
    return String(key.prefix(len))
  }

  public static func validate(_ key: String) throws {
    if key == smallestInteger {
      throw MiniPodError(.invalidArgument, "Smallest integer \"\(key)\" cannot be decremented")
    }
    let i = try integerPart(key)
    let f = key.dropFirst(i.count)
    if f.last == "0" {
      throw MiniPodError(.invalidArgument, "Fractional-index key \"\(key)\" has trailing zero")
    }
    for c in key.dropFirst() where digitIndex(c) == nil {
      throw MiniPodError(.invalidArgument, "Invalid character in fractional-index key \"\(key)\"")
    }
  }

  private static func validateInteger(_ x: String) throws {
    guard let head = x.first, x.count == (try integerLength(head)) else {
      throw MiniPodError(.invalidArgument, "Invalid integer part: \"\(x)\"")
    }
  }

  static func incrementInteger(_ x: String) throws -> String? {
    try validateInteger(x)
    guard let head = x.first, let ascii = head.asciiValue else {
      throw MiniPodError(.invalidArgument, "Invalid integer part: \"\(x)\"")
    }
    var digs = Array(x.dropFirst())
    var carry = true
    var i = digs.count - 1
    while carry && i >= 0 {
      let d = try index(digs[i]) + 1
      if d == digits.count {
        digs[i] = digits[0]
      } else {
        digs[i] = digits[d]
        carry = false
      }
      i -= 1
    }
    if carry {
      if head == "Z" { return integerZero }
      if head == "z" { return nil }
      let h = Character(UnicodeScalar(ascii + 1))
      if h > "a" {
        digs.append(digits[0])
      } else {
        digs.removeLast()
      }
      return String(h) + String(digs)
    }
    return String(head) + String(digs)
  }

  static func decrementInteger(_ x: String) throws -> String? {
    try validateInteger(x)
    guard let head = x.first, let ascii = head.asciiValue else {
      throw MiniPodError(.invalidArgument, "Invalid integer part: \"\(x)\"")
    }
    var digs = Array(x.dropFirst())
    var borrow = true
    var i = digs.count - 1
    while borrow && i >= 0 {
      let d = try index(digs[i]) - 1
      if d == -1 {
        digs[i] = digits[digits.count - 1]
      } else {
        digs[i] = digits[d]
        borrow = false
      }
      i -= 1
    }
    if borrow {
      if head == "a" { return "Z" + String(digits[digits.count - 1]) }
      if head == "A" { return nil }
      let h = Character(UnicodeScalar(ascii - 1))
      if h < "Z" {
        digs.append(digits[digits.count - 1])
      } else {
        digs.removeLast()
      }
      return String(h) + String(digs)
    }
    return String(head) + String(digs)
  }

  static func midpoint(_ a: String, _ b: String?) throws -> String {
    if let b, a >= b {
      throw MiniPodError(.invalidArgument, "Fractional midpoint requires a < b")
    }
    if a.last == "0" || b?.last == "0" {
      throw MiniPodError(.invalidArgument, "Fractional part must not have trailing zero")
    }
    let aa = Array(a)
    if let b {
      let bb = Array(b)
      var n = 0
      while n < bb.count && (n < aa.count ? aa[n] : "0") == bb[n] { n += 1 }
      if n > 0 {
        return String(bb.prefix(n))
          + (try midpoint(String(aa.dropFirst(min(n, aa.count))), String(bb.dropFirst(n))))
      }
    }
    let digitA = try (aa.isEmpty ? 0 : index(aa[0]))
    let digitB = try b?.first.map { try index($0) } ?? digits.count
    if digitB - digitA > 1 {
      let mid = Int((0.5 * Double(digitA + digitB)).rounded(.toNearestOrAwayFromZero))
      return String(digits[mid])
    }
    if let b, b.count > 1 { return String(b.prefix(1)) }
    return String(digits[digitA]) + (try midpoint(String(aa.dropFirst()), nil))
  }

  /// A key strictly between `a` and `b` (`nil` = unbounded); both `nil` -> `"a0"`.
  public static func keyBetween(_ a: String?, _ b: String?) throws -> String {
    if let a { try validate(a) }
    if let b { try validate(b) }
    if let a, let b, a >= b {
      throw MiniPodError(.invalidArgument, "keyBetween requires a < b, got \"\(a)\" >= \"\(b)\"")
    }
    guard let a else {
      guard let b else { return integerZero }
      let ib = try integerPart(b)
      let fb = String(b.dropFirst(ib.count))
      if ib == smallestInteger { return ib + (try midpoint("", fb)) }
      if ib < b { return ib }
      guard let res = try decrementInteger(ib) else {
        throw MiniPodError(.invalidArgument, "Fractional index range underflow")
      }
      return res
    }
    guard let b else {
      let ia = try integerPart(a)
      let fa = String(a.dropFirst(ia.count))
      if let i = try incrementInteger(ia) { return i }
      return ia + (try midpoint(fa, nil))
    }
    let ia = try integerPart(a)
    let fa = String(a.dropFirst(ia.count))
    let ib = try integerPart(b)
    let fb = String(b.dropFirst(ib.count))
    if ia == ib { return ia + (try midpoint(fa, fb)) }
    guard let i = try incrementInteger(ia) else {
      throw MiniPodError(.invalidArgument, "Fractional index range overflow")
    }
    if i < b { return i }
    return ia + (try midpoint(fa, nil))
  }

  /// `n` strictly increasing keys between `a` and `b`.
  public static func nKeysBetween(_ a: String?, _ b: String?, _ n: Int) throws -> [String] {
    if n <= 0 { return [] }
    if n == 1 { return [try keyBetween(a, b)] }
    if b == nil {
      var cur = try keyBetween(a, b)
      var out = [cur]
      for _ in 1..<n {
        cur = try keyBetween(cur, b)
        out.append(cur)
      }
      return out
    }
    if a == nil {
      var cur = try keyBetween(a, b)
      var out = [cur]
      for _ in 1..<n {
        cur = try keyBetween(a, cur)
        out.append(cur)
      }
      return out.reversed()
    }
    let mid = n / 2
    let c = try keyBetween(a, b)
    return try nKeysBetween(a, c, mid) + [c] + nKeysBetween(c, b, n - mid - 1)
  }

  public static func needsRebalance(_ pos: String) -> Bool { pos.count > rebalanceLength }
}
