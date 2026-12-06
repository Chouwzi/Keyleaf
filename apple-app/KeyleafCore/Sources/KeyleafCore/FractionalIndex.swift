import Foundation

/// Base-62 fractional indexing (`0-9A-Za-z`, `MID_CHAR = "V"`) with 100% cross-platform
/// parity against Keyleaf TypeScript, Kotlin, and Rust implementations.
///
/// Per ADR-003, local clients NEVER perform full-lecture rebalancing — full-lecture
/// sort-key rebalancing is strictly server-authoritative.
public enum FractionalIndex: Sendable {
    public static let alphabet: String = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz"
    public static let midChar: Character = "V"
    public static let softMaxKeyLength: Int = 128

    private static let alphabetBytes: [UInt8] = Array(alphabet.utf8)
    private static let base: Int = 62
    private static let midByte: UInt8 = 0x56 // ASCII 'V'
    private static let zeroByte: UInt8 = 0x30 // ASCII '0'

    @inline(__always)
    private static func charIndex(_ byte: UInt8) -> Int? {
        switch byte {
        case 0x30...0x39: // '0'...'9'
            return Int(byte - 0x30)
        case 0x41...0x5A: // 'A'...'Z'
            return Int(byte - 0x41) + 10
        case 0x61...0x7A: // 'a'...'z'
            return Int(byte - 0x61) + 36
        default:
            return nil
        }
    }

    @inline(__always)
    private static func indexByte(_ index: Int) -> UInt8 {
        alphabetBytes[index]
    }

    /// Returns the canonical midpoint key (`"V"`) for the first block in an empty lecture.
    public static func initialKey() -> String {
        String(midChar)
    }

    /// Returns `true` iff `key` is non-empty, `<= softMaxKeyLength` (128) ASCII bytes,
    /// contains only base-62 ASCII characters, and does not end with `'0'`.
    public static func isValidKey(_ key: String) -> Bool {
        let bytes = Array(key.utf8)
        guard bytes.count <= softMaxKeyLength, let last = bytes.last, last != zeroByte else {
            return false
        }
        for b in bytes {
            if charIndex(b) == nil {
                return false
            }
        }
        return true
    }

    /// Computes a base-62 key strictly ordered between `prev` and `next` using
    /// the default soft max length (`128`).
    public static func keyBetween(_ prev: String?, _ next: String?) -> String? {
        keyBetween(prev, next, maxKeyLength: softMaxKeyLength)
    }

    /// Computes a base-62 key strictly ordered between `prev` and `next` bounded by
    /// `maxKeyLength`. Returns `nil` if bounds are invalid or no key fits.
    public static func keyBetween(
        _ prev: String?,
        _ next: String?,
        maxKeyLength: Int
    ) -> String? {
        guard maxKeyLength > 0 else {
            return nil
        }

        let prevBytes: [UInt8]?
        if let l = prev {
            let bytes = Array(l.utf8)
            for b in bytes where charIndex(b) == nil {
                return nil
            }
            prevBytes = bytes
        } else {
            prevBytes = nil
        }

        let nextBytes: [UInt8]?
        if let r = next {
            let bytes = Array(r.utf8)
            for b in bytes where charIndex(b) == nil {
                return nil
            }
            nextBytes = bytes
        } else {
            nextBytes = nil
        }

        switch (prevBytes, nextBytes) {
        case (nil, nil):
            return initialKey()

        case let (.some(lBytes), .some(rBytes)):
            // Lexicographical unsigned byte order matches ASCII / UTF-8 base-62 ordering.
            if !lexicographicallyLess(lBytes, rBytes) {
                return nil
            }
            let limit = min(rBytes.count, maxKeyLength)
            for i in 0..<limit {
                let lIdx: Int
                if i < lBytes.count {
                    guard let idx = charIndex(lBytes[i]) else { return nil }
                    lIdx = idx
                } else {
                    lIdx = 0
                }
                guard let rIdx = charIndex(rBytes[i]) else { return nil }
                if lIdx == rIdx {
                    continue
                }
                if rIdx - lIdx > 1 {
                    let mid = (lIdx + rIdx) / 2
                    var candidate = Array(rBytes[0..<i])
                    candidate.append(indexByte(mid))
                    guard candidate.count <= maxKeyLength else { return nil }
                    return String(decoding: candidate, as: UTF8.self)
                }

                var prefix = Array(rBytes[0..<i])
                prefix.append(indexByte(lIdx))
                let remainingBudget = max(0, maxKeyLength - prefix.count)
                let suffixBytes: [UInt8]
                if i + 1 < lBytes.count {
                    let tail = String(decoding: lBytes[(i + 1)...], as: UTF8.self)
                    guard let computed = keyBetween(tail, nil, maxKeyLength: remainingBudget) else {
                        return nil
                    }
                    suffixBytes = Array(computed.utf8)
                } else {
                    guard remainingBudget > 0 else { return nil }
                    suffixBytes = [midByte]
                }
                let candidate = prefix + suffixBytes
                guard candidate.count <= maxKeyLength else { return nil }
                return String(decoding: candidate, as: UTF8.self)
            }
            return nil

        case let (.some(lBytes), nil):
            if lBytes.isEmpty {
                return initialKey()
            }
            guard let lastByte = lBytes.last, let lastIdx = charIndex(lastByte) else {
                return nil
            }
            var candidate: [UInt8]
            if lastIdx < base - 1 {
                candidate = Array(lBytes.dropLast())
                candidate.append(indexByte(lastIdx + 1))
            } else {
                candidate = lBytes
                candidate.append(midByte)
            }
            guard candidate.count <= maxKeyLength else { return nil }
            return String(decoding: candidate, as: UTF8.self)

        case let (nil, .some(rBytes)):
            let limit = min(rBytes.count, maxKeyLength)
            for i in 0..<limit {
                guard let rIdx = charIndex(rBytes[i]) else { return nil }
                if rIdx > 1 {
                    var candidate = Array(rBytes[0..<i])
                    candidate.append(indexByte(rIdx / 2))
                    guard candidate.count <= maxKeyLength else { return nil }
                    return String(decoding: candidate, as: UTF8.self)
                }
                if rIdx == 1 {
                    var candidate = Array(rBytes[0..<i])
                    candidate.append(zeroByte)
                    candidate.append(midByte)
                    guard candidate.count <= maxKeyLength else { return nil }
                    return String(decoding: candidate, as: UTF8.self)
                }
            }
            return nil
        }
    }

    private static func lexicographicallyLess(_ lhs: [UInt8], _ rhs: [UInt8]) -> Bool {
        let count = min(lhs.count, rhs.count)
        for i in 0..<count {
            if lhs[i] != rhs[i] {
                return lhs[i] < rhs[i]
            }
        }
        return lhs.count < rhs.count
    }
}
