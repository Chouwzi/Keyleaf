import Foundation

// Pure RFC 3533 / RFC 7845 Ogg/Opus parser, CRC-32, and bitrate-interpolated HTTP Range
// bisection seeker (80 ms pre-roll clamped >= 0 ms, <= 12 iterations, zero .ogg.idx sidecar).

public enum OggConstants: Sendable {
    public static let capturePattern: [UInt8] = [0x4F, 0x67, 0x67, 0x53] // "OggS"
    public static let flagContinuation: UInt8 = 0x01
    public static let flagBOS: UInt8 = 0x02
    public static let flagEOS: UInt8 = 0x04
    public static let opusGranuleRateHz: UInt64 = 48_000
    public static let seekPreRollMs: UInt64 = 80
    public static let maxBisectionIterations: Int = 12
    public static let maxOpusTagsBytes: Int = 256 * 1024
    public static let rangeWindowBytes: Int = 65_536
    public static let maxForwardScanBytes: UInt64 = 256 * 1024
    public static let maxTailScanBytes: UInt64 = 512 * 1024
    public static let maxHeaderBytes: Int = 27 + 255
}

public enum OggError: Error, Sendable, Equatable, CustomStringConvertible {
    case invalidStream(String)
    case dataSourceError(String)

    public var description: String {
        switch self {
        case .invalidStream(let msg): return "Invalid Ogg/Opus stream: \(msg)"
        case .dataSourceError(let msg): return "Ogg range data source error: \(msg)"
        }
    }
}

// ============================================================================
// Direct (Non-Reflected) RFC 3533 Ogg CRC-32
// ============================================================================

public enum OggCRC32: Sendable {
    private static let table: [UInt32] = {
        let poly: UInt32 = 0x04C1_1DB7
        var t = [UInt32](repeating: 0, count: 256)
        for i in 0..<256 {
            var reg = UInt32(i) << 24
            for _ in 0..<8 {
                if (reg & 0x8000_0000) != 0 {
                    reg = (reg << 1) ^ poly
                } else {
                    reg <<= 1
                }
            }
            t[i] = reg
        }
        return t
    }()

    public static func compute(_ bytes: [UInt8]) -> UInt32 {
        compute(bytes[...])
    }

    public static func compute(_ bytes: ArraySlice<UInt8>) -> UInt32 {
        var crc: UInt32 = 0
        for b in bytes {
            let idx = Int(UInt8(truncatingIfNeeded: crc >> 24) ^ b)
            crc = (crc << 8) ^ table[idx]
        }
        return crc
    }

    internal static func computeWithZeroedChecksum(_ pageBytes: ArraySlice<UInt8>) -> UInt32 {
        var crc: UInt32 = 0
        var offset = 0
        for b in pageBytes {
            let effective: UInt8 = (offset >= 22 && offset < 26) ? 0 : b
            let idx = Int(UInt8(truncatingIfNeeded: crc >> 24) ^ effective)
            crc = (crc << 8) ^ table[idx]
            offset += 1
        }
        return crc
    }
}

// ============================================================================
// Little-Endian Integer Helpers
// ============================================================================

@inline(__always)
private func readUInt16LE(_ bytes: ArraySlice<UInt8>, at relativeOffset: Int) -> UInt16 {
    let i = bytes.startIndex + relativeOffset
    return UInt16(bytes[i]) | (UInt16(bytes[i + 1]) << 8)
}

@inline(__always)
private func readInt16LE(_ bytes: ArraySlice<UInt8>, at relativeOffset: Int) -> Int16 {
    Int16(bitPattern: readUInt16LE(bytes, at: relativeOffset))
}

@inline(__always)
private func readUInt32LE(_ bytes: ArraySlice<UInt8>, at relativeOffset: Int) -> UInt32 {
    let i = bytes.startIndex + relativeOffset
    return UInt32(bytes[i])
        | (UInt32(bytes[i + 1]) << 8)
        | (UInt32(bytes[i + 2]) << 16)
        | (UInt32(bytes[i + 3]) << 24)
}

@inline(__always)
private func readInt64LE(_ bytes: ArraySlice<UInt8>, at relativeOffset: Int) -> Int64 {
    let i = bytes.startIndex + relativeOffset
    var val: UInt64 = 0
    for shift in 0..<8 {
        val |= UInt64(bytes[i + shift]) << (shift * 8)
    }
    return Int64(bitPattern: val)
}

private func appendUInt16LE(_ value: UInt16, to out: inout [UInt8]) {
    out.append(UInt8(truncatingIfNeeded: value))
    out.append(UInt8(truncatingIfNeeded: value >> 8))
}

private func appendUInt32LE(_ value: UInt32, to out: inout [UInt8]) {
    out.append(UInt8(truncatingIfNeeded: value))
    out.append(UInt8(truncatingIfNeeded: value >> 8))
    out.append(UInt8(truncatingIfNeeded: value >> 16))
    out.append(UInt8(truncatingIfNeeded: value >> 24))
}

private func appendInt64LE(_ value: Int64, to out: inout [UInt8]) {
    let raw = UInt64(bitPattern: value)
    for shift in 0..<8 {
        out.append(UInt8(truncatingIfNeeded: raw >> (shift * 8)))
    }
}

// ============================================================================
// RFC 3533 Ogg Page & RFC 7845 OpusHead / OpusTags
// ============================================================================

public struct OggPageHeader: Sendable, Equatable {
    public let version: UInt8
    public let headerType: UInt8
    public let granulePosition: Int64
    public let serialNumber: UInt32
    public let pageSequenceNumber: UInt32
    public let crcChecksum: UInt32
    public let segmentTable: [UInt8]
    public let payloadLength: Int
    public let totalPageLength: Int

    public var isContinuation: Bool { (headerType & OggConstants.flagContinuation) != 0 }
    public var isBOS: Bool { (headerType & OggConstants.flagBOS) != 0 }
    public var isEOS: Bool { (headerType & OggConstants.flagEOS) != 0 }

    public static func parse(_ bytes: ArraySlice<UInt8>) throws -> OggPageHeader {
        guard bytes.count >= 27 else {
            throw OggError.invalidStream("truncated Ogg page header")
        }
        let s = bytes.startIndex
        guard bytes[s] == OggConstants.capturePattern[0],
              bytes[s + 1] == OggConstants.capturePattern[1],
              bytes[s + 2] == OggConstants.capturePattern[2],
              bytes[s + 3] == OggConstants.capturePattern[3] else {
            throw OggError.invalidStream("missing OggS capture pattern")
        }
        let version = bytes[s + 4]
        guard version == 0 else {
            throw OggError.invalidStream("unsupported Ogg stream structure version \(version)")
        }
        let headerType = bytes[s + 5]
        let granulePosition = readInt64LE(bytes, at: 6)
        let serialNumber = readUInt32LE(bytes, at: 14)
        let pageSequenceNumber = readUInt32LE(bytes, at: 18)
        let crcChecksum = readUInt32LE(bytes, at: 22)
        let pageSegments = Int(bytes[s + 26])

        let headerLen = 27 + pageSegments
        guard bytes.count >= headerLen else {
            throw OggError.invalidStream("truncated Ogg segment table")
        }
        let segmentTable = Array(bytes[(s + 27)..<(s + headerLen)])
        var payloadLength = 0
        for seg in segmentTable {
            payloadLength += Int(seg)
        }
        let totalPageLength = headerLen + payloadLength

        return OggPageHeader(
            version: version,
            headerType: headerType,
            granulePosition: granulePosition,
            serialNumber: serialNumber,
            pageSequenceNumber: pageSequenceNumber,
            crcChecksum: crcChecksum,
            segmentTable: segmentTable,
            payloadLength: payloadLength,
            totalPageLength: totalPageLength
        )
    }
}

public struct OggPage: Sendable, Equatable {
    public let offset: UInt64
    public let header: OggPageHeader
    public let payload: [UInt8]

    public static func parseVerified(_ bytes: ArraySlice<UInt8>, offset: UInt64) throws -> OggPage {
        let header = try OggPageHeader.parse(bytes)
        guard bytes.count >= header.totalPageLength else {
            throw OggError.invalidStream("truncated Ogg page payload at offset \(offset)")
        }
        let s = bytes.startIndex
        let pageSlice = bytes[s..<(s + header.totalPageLength)]
        let actualCRC = OggCRC32.computeWithZeroedChecksum(pageSlice)
        guard actualCRC == header.crcChecksum else {
            throw OggError.invalidStream(
                "Ogg CRC-32 mismatch on page \(header.pageSequenceNumber) at offset \(offset)"
            )
        }
        let headerLen = 27 + header.segmentTable.count
        let payload = Array(pageSlice[(s + headerLen)..<(s + header.totalPageLength)])
        return OggPage(offset: offset, header: header, payload: payload)
    }

    public static func readAll(_ data: Data) throws -> [OggPage] {
        let bytes = Array(data)
        var pages: [OggPage] = []
        var offset = 0
        while offset < bytes.count {
            let page = try parseVerified(bytes[offset...], offset: UInt64(offset))
            offset += page.header.totalPageLength
            pages.append(page)
        }
        return pages
    }
}

public struct OpusHead: Sendable, Equatable {
    public let version: UInt8
    public let channels: UInt8
    public let preSkip: UInt16
    public let inputSampleRateHz: UInt32
    public let outputGain: Int16
    public let mappingFamily: UInt8

    private static let magic: [UInt8] = Array("OpusHead".utf8)

    public init(
        version: UInt8 = 1,
        channels: UInt8 = 1,
        preSkip: UInt16 = 312,
        inputSampleRateHz: UInt32 = 16_000,
        outputGain: Int16 = 0,
        mappingFamily: UInt8 = 0
    ) {
        self.version = version
        self.channels = channels
        self.preSkip = preSkip
        self.inputSampleRateHz = inputSampleRateHz
        self.outputGain = outputGain
        self.mappingFamily = mappingFamily
    }

    public static func parse(_ packet: [UInt8]) throws -> OpusHead {
        guard packet.count >= 19, Array(packet[0..<8]) == magic else {
            throw OggError.invalidStream("missing or truncated OpusHead packet")
        }
        let version = packet[8]
        guard version == 1 else {
            throw OggError.invalidStream("unsupported OpusHead version \(version)")
        }
        let channels = packet[9]
        guard channels >= 1 else {
            throw OggError.invalidStream("OpusHead channel count must be >= 1")
        }
        let slice = packet[...]
        let preSkip = readUInt16LE(slice, at: 10)
        let inputSampleRateHz = readUInt32LE(slice, at: 12)
        let outputGain = readInt16LE(slice, at: 16)
        let mappingFamily = packet[18]
        return OpusHead(
            version: version,
            channels: channels,
            preSkip: preSkip,
            inputSampleRateHz: inputSampleRateHz,
            outputGain: outputGain,
            mappingFamily: mappingFamily
        )
    }

    public func encode() -> [UInt8] {
        var out = [UInt8]()
        out.reserveCapacity(19)
        out.append(contentsOf: Self.magic)
        out.append(version)
        out.append(channels)
        appendUInt16LE(preSkip, to: &out)
        appendUInt32LE(inputSampleRateHz, to: &out)
        appendUInt16LE(UInt16(bitPattern: outputGain), to: &out)
        out.append(mappingFamily)
        return out
    }
}

public struct OpusTags: Sendable, Equatable {
    public let vendor: String
    public let comments: [String]

    private static let magic: [UInt8] = Array("OpusTags".utf8)

    public init(vendor: String, comments: [String]) {
        self.vendor = vendor
        self.comments = comments
    }

    public static func parse(_ packet: [UInt8]) throws -> OpusTags {
        guard packet.count >= 16, Array(packet[0..<8]) == magic else {
            throw OggError.invalidStream("missing or truncated OpusTags packet")
        }
        let slice = packet[...]
        let vendorLenU32 = readUInt32LE(slice, at: 8)
        guard let vendorLen = Int(exactly: vendorLenU32) else {
            throw OggError.invalidStream("OpusTags vendor overflow")
        }
        let (vendorEnd, overflow1) = 12.addingReportingOverflow(vendorLen)
        guard !overflow1, packet.count >= vendorEnd + 4 else {
            throw OggError.invalidStream("truncated OpusTags vendor or comment count")
        }
        guard let vendor = String(bytes: packet[12..<vendorEnd], encoding: .utf8) else {
            throw OggError.invalidStream("non-UTF-8 OpusTags vendor")
        }
        let commentCountU32 = readUInt32LE(slice, at: vendorEnd)
        let commentCount = Int(commentCountU32)
        var cursor = vendorEnd + 4
        let maxPossibleComments = (packet.count - cursor) / 4
        guard commentCount <= maxPossibleComments else {
            throw OggError.invalidStream("OpusTags comment count exceeds packet length")
        }
        var comments: [String] = []
        comments.reserveCapacity(min(commentCount, 64))
        for _ in 0..<commentCount {
            guard packet.count >= cursor + 4 else {
                throw OggError.invalidStream("truncated OpusTags comment length")
            }
            let lenU32 = readUInt32LE(slice, at: cursor)
            cursor += 4
            guard let len = Int(exactly: lenU32) else {
                throw OggError.invalidStream("OpusTags comment overflow")
            }
            let (end, overflow2) = cursor.addingReportingOverflow(len)
            guard !overflow2, packet.count >= end else {
                throw OggError.invalidStream("truncated OpusTags comment body")
            }
            guard let comment = String(bytes: packet[cursor..<end], encoding: .utf8) else {
                throw OggError.invalidStream("non-UTF-8 OpusTags comment")
            }
            comments.append(comment)
            cursor = end
        }
        return OpusTags(vendor: vendor, comments: comments)
    }

    public func encode() -> [UInt8] {
        let vendorBytes = Array(vendor.utf8)
        var out = [UInt8]()
        out.reserveCapacity(16 + vendorBytes.count)
        out.append(contentsOf: Self.magic)
        appendUInt32LE(UInt32(vendorBytes.count), to: &out)
        out.append(contentsOf: vendorBytes)
        appendUInt32LE(UInt32(comments.count), to: &out)
        for comment in comments {
            let bytes = Array(comment.utf8)
            appendUInt32LE(UInt32(bytes.count), to: &out)
            out.append(contentsOf: bytes)
        }
        return out
    }
}

/// Encodes a single RFC 3533 Ogg page with valid lacing table and CRC-32.
public func encodeOggPage(
    serialNumber: UInt32,
    pageSequenceNumber: UInt32,
    granulePosition: Int64,
    headerType: UInt8,
    packets: [[UInt8]]
) throws -> [UInt8] {
    var lacing: [UInt8] = []
    var payload: [UInt8] = []
    for packet in packets {
        var remaining = packet.count
        while remaining >= 255 {
            lacing.append(255)
            remaining -= 255
        }
        lacing.append(UInt8(remaining))
        payload.append(contentsOf: packet)
    }
    guard lacing.count <= 255 else {
        throw OggError.invalidStream("Ogg page exceeds 255 segments")
    }
    return encodeRawOggPage(
        serialNumber: serialNumber,
        pageSequenceNumber: pageSequenceNumber,
        granulePosition: granulePosition,
        headerType: headerType,
        lacing: lacing,
        payload: payload
    )
}

/// Encodes a raw Ogg page with an explicit lacing table (useful for multi-page continued packets).
public func encodeRawOggPage(
    serialNumber: UInt32,
    pageSequenceNumber: UInt32,
    granulePosition: Int64,
    headerType: UInt8,
    lacing: [UInt8],
    payload: [UInt8]
) -> [UInt8] {
    var page = [UInt8]()
    page.reserveCapacity(27 + lacing.count + payload.count)
    page.append(contentsOf: OggConstants.capturePattern)
    page.append(0) // version
    page.append(headerType)
    appendInt64LE(granulePosition, to: &page)
    appendUInt32LE(serialNumber, to: &page)
    appendUInt32LE(pageSequenceNumber, to: &page)
    appendUInt32LE(0, to: &page) // CRC placeholder
    page.append(UInt8(lacing.count))
    page.append(contentsOf: lacing)
    page.append(contentsOf: payload)

    let crc = OggCRC32.compute(page)
    page[22] = UInt8(truncatingIfNeeded: crc)
    page[23] = UInt8(truncatingIfNeeded: crc >> 8)
    page[24] = UInt8(truncatingIfNeeded: crc >> 16)
    page[25] = UInt8(truncatingIfNeeded: crc >> 24)
    return page
}

// ============================================================================
// HTTP Range Data Source Abstraction (Deterministic Mock + URLSession)
// ============================================================================

public protocol OggRangeDataSource: Sendable {
    func contentLength() async throws -> UInt64
    func fetchRange(start: UInt64, endInclusive: UInt64) async throws -> Data
}

/// Deterministic in-memory `OggRangeDataSource` with request counter for unit tests.
public final class InMemoryOggRangeDataSource: OggRangeDataSource, @unchecked Sendable {
    private let bytes: Data
    private let lock = NSLock()
    private var _requestCount: Int = 0
    private var _requestedRanges: [(UInt64, UInt64)] = []

    public init(data: Data) {
        self.bytes = data
    }

    public init(bytes: [UInt8]) {
        self.bytes = Data(bytes)
    }

    public var requestCount: Int {
        lock.withLock { _requestCount }
    }

    public var requestedRanges: [(UInt64, UInt64)] {
        lock.withLock { _requestedRanges }
    }

    public func resetCounters() {
        lock.withLock {
            _requestCount = 0
            _requestedRanges.removeAll()
        }
    }

    public func contentLength() async throws -> UInt64 {
        UInt64(bytes.count)
    }

    public func fetchRange(start: UInt64, endInclusive: UInt64) async throws -> Data {
        lock.withLock {
            _requestCount += 1
            _requestedRanges.append((start, endInclusive))
        }
        guard !bytes.isEmpty, start <= endInclusive, start < UInt64(bytes.count) else {
            return Data()
        }
        let clampedEnd = min(endInclusive, UInt64(bytes.count - 1))
        let lower = Int(start)
        let upperExclusive = Int(clampedEnd) + 1
        return bytes.subdata(in: lower..<upperExclusive)
    }
}

/// Production HTTP `Range` data source backed by `URLSession` (for Cloudflare R2 / HTTPS streams).
/// Enforces `https://` for remote hosts (permitting cleartext `http://` strictly on loopback)
/// and caps unranged `200 OK` fallback responses to prevent memory exhaustion on iOS.
public final class URLSessionOggRangeDataSource: OggRangeDataSource, Sendable {
    public static let defaultMaxUnrangedFallbackBytes: Int = 1_048_576 // 1 MiB
    public static let maxSingleRangeResponseBytes: Int = 1_048_576 // 1 MiB

    public let url: URL
    public let maxUnrangedFallbackBytes: Int
    private let session: URLSession
    private let headers: [String: String]

    public init(
        url: URL,
        session: URLSession = .shared,
        headers: [String: String] = [:],
        maxUnrangedFallbackBytes: Int = defaultMaxUnrangedFallbackBytes
    ) {
        self.url = url
        self.session = session
        self.headers = headers
        self.maxUnrangedFallbackBytes = max(1, maxUnrangedFallbackBytes)
    }

    public static func validateURL(_ url: URL) throws {
        guard let scheme = url.scheme?.lowercased() else {
            throw OggError.dataSourceError("Ogg range URL is missing a scheme")
        }
        guard let host = url.host?.lowercased(), !host.isEmpty else {
            throw OggError.dataSourceError("Ogg range URL must include a host")
        }
        if scheme == "https" {
            return
        }
        if scheme == "http" {
            let isLoopbackHost = host == "127.0.0.1"
                || host == "localhost"
                || host == "::1"
                || host == "[::1]"
            guard isLoopbackHost else {
                throw OggError.dataSourceError(
                    "cleartext http:// is restricted to loopback hosts; use https:// for remote Ogg streams"
                )
            }
            return
        }
        throw OggError.dataSourceError("Ogg range URL must use https or loopback http scheme")
    }

    private func ensureSupportedURL() throws {
        try Self.validateURL(url)
    }

    public func contentLength() async throws -> UInt64 {
        try ensureSupportedURL()
        var headReq = URLRequest(url: url)
        headReq.httpMethod = "HEAD"
        for (k, v) in headers { headReq.setValue(v, forHTTPHeaderField: k) }

        if let (_, resp) = try? await session.data(for: headReq),
           let http = resp as? HTTPURLResponse {
            if let finalURL = http.url {
                try Self.validateURL(finalURL)
            }
            if (200..<300).contains(http.statusCode), http.expectedContentLength > 0 {
                return UInt64(http.expectedContentLength)
            }
        }

        // Fallback: bytes=0-0 probe using streaming headers so an unranged 200 OK never buffers unbounded memory
        var probeReq = URLRequest(url: url)
        probeReq.httpMethod = "GET"
        probeReq.setValue("bytes=0-0", forHTTPHeaderField: "Range")
        for (k, v) in headers { probeReq.setValue(v, forHTTPHeaderField: k) }

        let (asyncBytes, resp) = try await session.bytes(for: probeReq)
        guard let http = resp as? HTTPURLResponse else {
            throw OggError.dataSourceError("non-HTTP response probing content length")
        }
        if let finalURL = http.url {
            try Self.validateURL(finalURL)
        }
        if http.statusCode == 206,
           let contentRange = http.value(forHTTPHeaderField: "Content-Range"),
           let slashIdx = contentRange.lastIndex(of: "/"),
           let total = UInt64(contentRange[contentRange.index(after: slashIdx)...].trimmingCharacters(in: .whitespaces)) {
            return total
        }
        if http.statusCode == 200 {
            if http.expectedContentLength > Int64(maxUnrangedFallbackBytes) {
                throw OggError.dataSourceError(
                    "origin returned 200 OK exceeding \(maxUnrangedFallbackBytes) byte fallback cap; HTTP Range (206) required"
                )
            }
            if http.expectedContentLength > 0 {
                return UInt64(http.expectedContentLength)
            }
            var count = 0
            for try await _ in asyncBytes {
                count += 1
                if count > maxUnrangedFallbackBytes {
                    throw OggError.dataSourceError(
                        "origin returned 200 OK body exceeding \(maxUnrangedFallbackBytes) byte fallback cap; HTTP Range (206) required"
                    )
                }
            }
            return UInt64(count)
        }
        throw OggError.dataSourceError("HTTP \(http.statusCode) probing Ogg content length")
    }

    public func fetchRange(start: UInt64, endInclusive: UInt64) async throws -> Data {
        try ensureSupportedURL()
        guard start <= endInclusive else { return Data() }
        let (rawRequestedLen, reqOverflow) = (endInclusive - start).addingReportingOverflow(1)
        let requestedLen = reqOverflow ? UInt64.max : rawRequestedLen
        let maxRead206 = Int(min(requestedLen, UInt64(Self.maxSingleRangeResponseBytes)))

        var req = URLRequest(url: url)
        req.httpMethod = "GET"
        req.setValue("bytes=\(start)-\(endInclusive)", forHTTPHeaderField: "Range")
        for (k, v) in headers { req.setValue(v, forHTTPHeaderField: k) }

        let (asyncBytes, resp) = try await session.bytes(for: req)
        guard let http = resp as? HTTPURLResponse else {
            throw OggError.dataSourceError("non-HTTP response fetching byte range")
        }
        if let finalURL = http.url {
            try Self.validateURL(finalURL)
        }
        if http.statusCode == 206 {
            var collected = [UInt8]()
            collected.reserveCapacity(min(maxRead206, 65_536))
            for try await byte in asyncBytes {
                collected.append(byte)
                if collected.count >= maxRead206 {
                    break
                }
            }
            return Data(collected)
        }
        if http.statusCode == 200 {
            if http.expectedContentLength > Int64(maxUnrangedFallbackBytes) {
                throw OggError.dataSourceError(
                    "origin returned 200 OK exceeding \(maxUnrangedFallbackBytes) byte fallback cap; HTTP Range (206) required"
                )
            }
            var collected = [UInt8]()
            if http.expectedContentLength > 0 {
                collected.reserveCapacity(min(Int(http.expectedContentLength), maxUnrangedFallbackBytes))
            }
            for try await byte in asyncBytes {
                if collected.count >= maxUnrangedFallbackBytes {
                    throw OggError.dataSourceError(
                        "origin returned 200 OK body exceeding \(maxUnrangedFallbackBytes) byte fallback cap; HTTP Range (206) required"
                    )
                }
                collected.append(byte)
            }
            guard start < UInt64(collected.count) else { return Data() }
            let clampedEnd = min(endInclusive, UInt64(collected.count - 1))
            return Data(collected[Int(start)...Int(clampedEnd)])
        }
        throw OggError.dataSourceError("HTTP \(http.statusCode) fetching Range bytes=\(start)-\(endInclusive)")
    }
}

// ============================================================================
// Bitrate-Interpolated HTTP Range Bisection Seeker (80 ms Pre-Roll, Zero Sidecar)
// ============================================================================

public struct OggSeekResult: Sendable, Equatable {
    public let byteOffset: UInt64
    public let pageGranulePosition: UInt64
    public let effectiveSeekMs: UInt64
    public let preRollTargetMs: UInt64
    public let clampedTargetMs: UInt64
    public let durationMs: UInt64
    public let truncatedWithoutEOS: Bool
    public let iterations: Int
    public let rangeRequestCount: Int

    public init(
        byteOffset: UInt64,
        pageGranulePosition: UInt64,
        effectiveSeekMs: UInt64,
        preRollTargetMs: UInt64,
        clampedTargetMs: UInt64,
        durationMs: UInt64,
        truncatedWithoutEOS: Bool,
        iterations: Int,
        rangeRequestCount: Int
    ) {
        self.byteOffset = byteOffset
        self.pageGranulePosition = pageGranulePosition
        self.effectiveSeekMs = effectiveSeekMs
        self.preRollTargetMs = preRollTargetMs
        self.clampedTargetMs = clampedTargetMs
        self.durationMs = durationMs
        self.truncatedWithoutEOS = truncatedWithoutEOS
        self.iterations = iterations
        self.rangeRequestCount = rangeRequestCount
    }
}

private struct PageMarker: Sendable {
    let offset: UInt64
    let totalLength: UInt64
    let granule: UInt64
    let isEOS: Bool
}

/// Per-seek local byte-window cache so overlapping header/tail/snap probes
/// never issue redundant HTTP `Range` requests.
private actor SeekRangeSession {
    let dataSource: any OggRangeDataSource
    let fileLength: UInt64
    private var chunks: [(start: UInt64, bytes: [UInt8])] = []
    private(set) var rangeRequestCount: Int = 0

    init(dataSource: any OggRangeDataSource, fileLength: UInt64) {
        self.dataSource = dataSource
        self.fileLength = fileLength
    }

    func read(offset: UInt64, length: Int) async throws -> [UInt8] {
        guard length > 0, offset < fileLength else { return [] }
        let clampedLen = Int(min(UInt64(length), fileLength - offset))
        let endExclusive = offset + UInt64(clampedLen)

        if let cached = sliceFromCache(offset: offset, endExclusive: endExclusive) {
            return cached
        }

        // Fetch at least `clampedLen` (expanding up to 64 KiB for locality when reading small headers)
        let fetchLen = max(
            clampedLen,
            min(
                OggConstants.rangeWindowBytes,
                Int(min(UInt64(OggConstants.rangeWindowBytes), fileLength - offset))
            )
        )
        let fetchEndInclusive = min(fileLength - 1, offset + UInt64(fetchLen) - 1)
        let fetched = try await dataSource.fetchRange(start: offset, endInclusive: fetchEndInclusive)
        rangeRequestCount += 1
        let fetchedBytes = Array(fetched)
        if !fetchedBytes.isEmpty {
            chunks.append((start: offset, bytes: fetchedBytes))
        }
        let actualCount = min(clampedLen, fetchedBytes.count)
        return Array(fetchedBytes[0..<actualCount])
    }

    /// Reads an exact window `[offset, offset + length)` using cached data when already fetched.
    func readWindow(offset: UInt64, length: Int) async throws -> [UInt8] {
        guard length > 0, offset < fileLength else { return [] }
        let clampedLen = Int(min(UInt64(length), fileLength - offset))
        let endExclusive = offset + UInt64(clampedLen)

        if let cached = sliceFromCache(offset: offset, endExclusive: endExclusive) {
            return cached
        }

        let fetchEndInclusive = offset + UInt64(clampedLen) - 1
        let fetched = try await dataSource.fetchRange(start: offset, endInclusive: fetchEndInclusive)
        rangeRequestCount += 1
        let fetchedBytes = Array(fetched)
        if !fetchedBytes.isEmpty {
            chunks.append((start: offset, bytes: fetchedBytes))
        }
        let actualCount = min(clampedLen, fetchedBytes.count)
        return Array(fetchedBytes[0..<actualCount])
    }

    private func sliceFromCache(offset: UInt64, endExclusive: UInt64) -> [UInt8]? {
        for chunk in chunks {
            let chunkEnd = chunk.start + UInt64(chunk.bytes.count)
            if offset >= chunk.start && endExclusive <= chunkEnd {
                let relStart = Int(offset - chunk.start)
                let relEnd = Int(endExclusive - chunk.start)
                return Array(chunk.bytes[relStart..<relEnd])
            }
        }
        return nil
    }
}

public enum OggRangeBisection: Sendable {
    public static func granuleToMs(_ granule: UInt64, preSkip: UInt16) -> UInt64 {
        let skip = UInt64(preSkip)
        let pcm48k = granule >= skip ? (granule - skip) : 0
        // Exact 128-bit (pcm48k * 1000) / 48_000 without overflow (1000 < 48_000 => high < divisor always)
        let product = pcm48k.multipliedFullWidth(by: 1_000)
        return OggConstants.opusGranuleRateHz.dividingFullWidth(product).quotient
    }

    public static func msToGranule(_ ms: UInt64, preSkip: UInt16) -> UInt64 {
        let secs = ms / 1_000
        let remMs = ms % 1_000
        let (secSamples, ov1) = secs.multipliedReportingOverflow(by: OggConstants.opusGranuleRateHz)
        if ov1 { return UInt64.max }
        let remSamples = (remMs * OggConstants.opusGranuleRateHz) / 1_000
        let (totalAudio, ov2) = secSamples.addingReportingOverflow(remSamples)
        if ov2 { return UInt64.max }
        let (withSkip, ov3) = totalAudio.addingReportingOverflow(UInt64(preSkip))
        return ov3 ? UInt64.max : withSkip
    }

    /// Performs bitrate-interpolated HTTP Range bisection over an RFC 7845 Ogg/Opus stream:
    /// - Applies **80 ms seek pre-roll** clamped `>= 0 ms`
    /// - Clamps out-of-range seeks (`> durationMs`) cleanly
    /// - Handles bounded multi-page `OpusTags` (`<= 256 KiB`)
    /// - Handles 64 KiB window straddles and crash-truncated streams lacking EOS safely
    /// - Converges in `<= 12` iterations with zero `.ogg.idx` sidecar
    public static func seek(
        dataSource: any OggRangeDataSource,
        requestedPositionMs: UInt64
    ) async throws -> OggSeekResult {
        let fileLen = try await dataSource.contentLength()
        guard fileLen >= 27 else {
            throw OggError.invalidStream("Ogg/Opus stream shorter than 27 bytes")
        }

        let session = SeekRangeSession(dataSource: dataSource, fileLength: fileLen)

        // Pre-warm initial 64 KiB header chunk (covers OpusHead + OpusTags + first audio page in 1 request)
        _ = try await session.readWindow(offset: 0, length: OggConstants.rangeWindowBytes)

        // 1. Parse BOS page (OpusHead)
        let bosPage = try await readExactPageAt(session: session, offset: 0)
        guard bosPage.header.isBOS else {
            throw OggError.invalidStream("first Ogg page does not carry BOS flag")
        }
        let opusHead = try OpusHead.parse(bosPage.payload)
        let serial = bosPage.header.serialNumber
        let tagsOffset = UInt64(bosPage.header.totalPageLength)

        // 2. Parse OpusTags header (bounded multi-page continuation <= 256 KiB)
        let tagsPage = try await readExactPageAt(session: session, offset: tagsOffset)
        guard tagsPage.header.serialNumber == serial else {
            throw OggError.invalidStream("OpusTags page serial mismatch")
        }
        var tagsPayload = tagsPage.payload
        var audioStartOffset = tagsOffset &+ UInt64(tagsPage.header.totalPageLength)
        var tagsContinues = tagsPage.header.segmentTable.last == 255

        while tagsContinues {
            let contPage = try await readExactPageAt(session: session, offset: audioStartOffset)
            guard contPage.header.serialNumber == serial, contPage.header.isContinuation else {
                throw OggError.invalidStream("invalid OpusTags continuation page")
            }
            let (newLen, ov) = tagsPayload.count.addingReportingOverflow(contPage.payload.count)
            guard !ov, newLen <= OggConstants.maxOpusTagsBytes else {
                throw OggError.invalidStream("OpusTags exceeds 256 KiB limit")
            }
            tagsPayload.append(contentsOf: contPage.payload)
            audioStartOffset = audioStartOffset &+ UInt64(contPage.header.totalPageLength)
            tagsContinues = contPage.header.segmentTable.last == 255
        }
        _ = try OpusTags.parse(tagsPayload)

        // 3. Locate first and last complete CRC-verified audio pages
        guard let firstAudio = try await findNextValidAudioPage(
            session: session,
            startOffset: audioStartOffset,
            stopOffset: fileLen,
            serial: serial
        ) else {
            throw OggError.invalidStream("stream contains no complete audio pages")
        }

        let lastAudio = try await findLastValidAudioPage(
            session: session,
            minOffset: firstAudio.offset,
            serial: serial
        ) ?? firstAudio

        let truncatedWithoutEOS = !lastAudio.isEOS
        let durationMs = granuleToMs(lastAudio.granule, preSkip: opusHead.preSkip)
        let clampedTargetMs = min(requestedPositionMs, durationMs)
        let preRollTargetMs = clampedTargetMs >= OggConstants.seekPreRollMs
            ? (clampedTargetMs - OggConstants.seekPreRollMs)
            : 0
        let targetGranule = msToGranule(preRollTargetMs, preSkip: opusHead.preSkip)

        if preRollTargetMs == 0
            || targetGranule <= firstAudio.granule
            || firstAudio.offset >= lastAudio.offset {
            return OggSeekResult(
                byteOffset: firstAudio.offset,
                pageGranulePosition: firstAudio.granule,
                effectiveSeekMs: granuleToMs(firstAudio.granule, preSkip: opusHead.preSkip),
                preRollTargetMs: preRollTargetMs,
                clampedTargetMs: clampedTargetMs,
                durationMs: durationMs,
                truncatedWithoutEOS: truncatedWithoutEOS,
                iterations: 0,
                rangeRequestCount: await session.rangeRequestCount
            )
        }

        var loByte = firstAudio.offset
        var loGranule = firstAudio.granule
        var hiByte = lastAudio.offset
        var hiGranule = lastAudio.granule
        var bestPrior = firstAudio
        var iterations = 0
        var lastMovedHi: Bool? = nil
        var sameSideStreak = 0

        for iter in 1...OggConstants.maxBisectionIterations {
            if hiByte <= loByte || hiGranule <= loGranule {
                break
            }
            iterations = iter

            let byteSpan = hiByte - loByte
            if byteSpan <= UInt64(OggConstants.rangeWindowBytes) {
                let snapStop = hiGranule <= targetGranule
                    ? min(fileLen, hiByte &+ 1)
                    : hiByte
                bestPrior = try await linearSnapPriorPage(
                    session: session,
                    bestPrior: bestPrior,
                    stopOffset: snapStop,
                    serial: serial,
                    targetGranule: targetGranule
                )
                break
            }

            let granuleSpan = hiGranule - loGranule
            let targetDelta = min(
                targetGranule >= loGranule ? (targetGranule - loGranule) : 0,
                granuleSpan
            )
            // Exact 128-bit interpolation: targetDelta <= granuleSpan => high < divisor always
            let prod = byteSpan.multipliedFullWidth(by: targetDelta)
            let interpDelta = granuleSpan.dividingFullWidth(prod).quotient
            let interp = loByte + interpDelta
            let mid = loByte + (byteSpan / 2)

            // Fall back to midpoint bisection whenever interpolation stalls on one side
            // (e.g., piecewise-constant VBR bitrate knee) or after 6 iterations.
            let useMid = iter > 6 || sameSideStreak >= 2
            let rawProbe = useMid ? mid : interp
            let probe = min(max(rawProbe, loByte + 1), hiByte - 1)

            if let page = try await findNextValidAudioPage(
                session: session,
                startOffset: probe,
                stopOffset: hiByte,
                serial: serial
            ) {
                if page.granule <= targetGranule {
                    if page.granule >= bestPrior.granule && page.offset >= bestPrior.offset {
                        bestPrior = page
                    }
                    if page.granule == targetGranule {
                        break
                    }
                    let nextLo = max(page.offset &+ page.totalLength, loByte + 1)
                    loByte = min(nextLo, hiByte)
                    loGranule = page.granule
                    if lastMovedHi == false {
                        sameSideStreak += 1
                    } else {
                        lastMovedHi = false
                        sameSideStreak = 1
                    }
                } else {
                    hiByte = page.offset
                    hiGranule = page.granule
                    if lastMovedHi == true {
                        sameSideStreak += 1
                    } else {
                        lastMovedHi = true
                        sameSideStreak = 1
                    }
                }
            } else {
                hiByte = probe
                if lastMovedHi == true {
                    sameSideStreak += 1
                } else {
                    lastMovedHi = true
                    sameSideStreak = 1
                }
            }
        }

        return OggSeekResult(
            byteOffset: bestPrior.offset,
            pageGranulePosition: bestPrior.granule,
            effectiveSeekMs: granuleToMs(bestPrior.granule, preSkip: opusHead.preSkip),
            preRollTargetMs: preRollTargetMs,
            clampedTargetMs: clampedTargetMs,
            durationMs: durationMs,
            truncatedWithoutEOS: truncatedWithoutEOS,
            iterations: iterations,
            rangeRequestCount: await session.rangeRequestCount
        )
    }

    private static func readExactPageAt(
        session: SeekRangeSession,
        offset: UInt64
    ) async throws -> OggPage {
        guard session.fileLength >= offset, session.fileLength - offset >= 27 else {
            throw OggError.invalidStream("unexpected EOF reading Ogg page header")
        }
        let initialLen = Int(min(UInt64(OggConstants.maxHeaderBytes), session.fileLength - offset))
        let headerProbe = try await session.read(offset: offset, length: initialLen)
        let header = try OggPageHeader.parse(headerProbe[...])
        guard session.fileLength - offset >= UInt64(header.totalPageLength) else {
            throw OggError.invalidStream("unexpected EOF reading Ogg page payload")
        }
        let fullPage = try await session.read(offset: offset, length: header.totalPageLength)
        return try OggPage.parseVerified(fullPage[...], offset: offset)
    }

    private static func findNextValidAudioPage(
        session: SeekRangeSession,
        startOffset: UInt64,
        stopOffset: UInt64,
        serial: UInt32
    ) async throws -> PageMarker? {
        let fileLen = session.fileLength
        let maxForwardEnd = startOffset > UInt64.max - OggConstants.maxForwardScanBytes
            ? UInt64.max
            : startOffset + OggConstants.maxForwardScanBytes
        let boundedStop = min(min(stopOffset, fileLen), maxForwardEnd)
        var cursor = startOffset

        outer: while cursor < boundedStop && fileLen - cursor >= 27 {
            let maxRead = Int(min(UInt64(OggConstants.rangeWindowBytes), fileLen - cursor))
            let buf = try await session.readWindow(offset: cursor, length: maxRead)
            if buf.count < 4 {
                break
            }
            let scanEnd = buf.count - 3
            var i = 0
            while i < scanEnd {
                let absPos = cursor + UInt64(i)
                if absPos >= boundedStop {
                    return nil
                }
                if buf[i] == OggConstants.capturePattern[0],
                   buf[i + 1] == OggConstants.capturePattern[1],
                   buf[i + 2] == OggConstants.capturePattern[2],
                   buf[i + 3] == OggConstants.capturePattern[3] {
                    let verified: OggPage?
                    if buf.count - i < OggConstants.maxHeaderBytes {
                        if let page = try? await readExactPageAt(session: session, offset: absPos),
                           page.header.serialNumber == serial {
                            verified = page
                        } else {
                            verified = nil
                        }
                    } else if let header = try? OggPageHeader.parse(buf[i...]),
                              header.serialNumber == serial,
                              fileLen >= absPos,
                              fileLen - absPos >= UInt64(header.totalPageLength) {
                        if i + header.totalPageLength <= buf.count {
                            verified = try? OggPage.parseVerified(buf[i..<(i + header.totalPageLength)], offset: absPos)
                        } else {
                            verified = try? await readExactPageAt(session: session, offset: absPos)
                        }
                    } else {
                        verified = nil
                    }

                    if let page = verified {
                        if page.header.granulePosition >= 0 {
                            return PageMarker(
                                offset: absPos,
                                totalLength: UInt64(page.header.totalPageLength),
                                granule: UInt64(page.header.granulePosition),
                                isEOS: page.header.isEOS
                            )
                        }
                        // Valid continuation page with granule == -1: skip full page cleanly
                        let pageLen = page.header.totalPageLength
                        if i + pageLen <= buf.count {
                            i += pageLen
                            continue
                        }
                        cursor = absPos + UInt64(pageLen)
                        continue outer
                    }
                }
                i += 1
            }

            if buf.count < OggConstants.rangeWindowBytes {
                break
            }
            // Advance with 3-byte overlap so an "OggS" magic straddling the 64 KiB boundary is never missed
            cursor += UInt64(buf.count - 3)
        }
        return nil
    }

    private static func findLastValidAudioPage(
        session: SeekRangeSession,
        minOffset: UInt64,
        serial: UInt32
    ) async throws -> PageMarker? {
        let fileLen = session.fileLength
        let tailFloor = fileLen > OggConstants.maxTailScanBytes
            ? (fileLen - OggConstants.maxTailScanBytes)
            : 0
        let floorOffset = max(minOffset, tailFloor)
        var windowSize = UInt64(OggConstants.rangeWindowBytes)
        var windowEnd = fileLen

        while windowEnd > floorOffset {
            let windowStart = max(
                windowEnd > windowSize ? (windowEnd - windowSize) : 0,
                floorOffset
            )
            let readLen = Int(min(fileLen - windowStart, windowSize + UInt64(OggConstants.rangeWindowBytes)))
            let buf = try await session.readWindow(offset: windowStart, length: readLen)
            let searchLimit = Int(windowEnd - windowStart)
            if buf.count >= 4 && searchLimit >= 4 {
                let maxIndex = min(searchLimit, buf.count) - 4
                for i in stride(from: maxIndex, through: 0, by: -1) {
                    if buf[i] == OggConstants.capturePattern[0],
                       buf[i + 1] == OggConstants.capturePattern[1],
                       buf[i + 2] == OggConstants.capturePattern[2],
                       buf[i + 3] == OggConstants.capturePattern[3] {
                        let absPos = windowStart + UInt64(i)
                        if fileLen - absPos < 27 {
                            continue
                        }
                        let verified: OggPage?
                        if buf.count - i < OggConstants.maxHeaderBytes {
                            if let page = try? await readExactPageAt(session: session, offset: absPos),
                               page.header.serialNumber == serial,
                               page.header.granulePosition >= 0 {
                                verified = page
                            } else {
                                verified = nil
                            }
                        } else if let header = try? OggPageHeader.parse(buf[i...]),
                                  header.serialNumber == serial,
                                  header.granulePosition >= 0,
                                  fileLen - absPos >= UInt64(header.totalPageLength) {
                            if i + header.totalPageLength <= buf.count {
                                verified = try? OggPage.parseVerified(buf[i..<(i + header.totalPageLength)], offset: absPos)
                            } else {
                                verified = try? await readExactPageAt(session: session, offset: absPos)
                            }
                        } else {
                            verified = nil
                        }

                        if let page = verified {
                            return PageMarker(
                                offset: absPos,
                                totalLength: UInt64(page.header.totalPageLength),
                                granule: UInt64(page.header.granulePosition),
                                isEOS: page.header.isEOS
                            )
                        }
                    }
                }
            }
            if windowStart == floorOffset {
                break
            }
            windowEnd = min(fileLen, windowStart + 3)
            windowSize = min(windowSize * 2, OggConstants.maxTailScanBytes)
        }
        return nil
    }

    private static func linearSnapPriorPage(
        session: SeekRangeSession,
        bestPrior initial: PageMarker,
        stopOffset: UInt64,
        serial: UInt32,
        targetGranule: UInt64
    ) async throws -> PageMarker {
        var bestPrior = initial
        let startCursor = bestPrior.offset &+ bestPrior.totalLength
        let fileLen = session.fileLength
        let cappedStop = min(stopOffset, fileLen)
        guard startCursor < cappedStop else { return bestPrior }

        // Extend the read window by 3 trailing bytes (clamped to fileLen) so any valid Ogg page
        // starting strictly before `cappedStop` (including at `cappedStop - 1..-3` or `hiByte`
        // when `snapStop = hiByte + 1`) still has all 4 "OggS" magic bytes visible in `buf`.
        let readEnd = min(fileLen, cappedStop > UInt64.max - 3 ? UInt64.max : cappedStop + 3)
        let spanLen = Int(min(UInt64(OggConstants.rangeWindowBytes * 2) + 3, readEnd - startCursor))
        let buf = try await session.readWindow(offset: startCursor, length: spanLen)
        guard buf.count >= 4 else { return bestPrior }

        let scanLimit = buf.count - 3
        var i = 0
        var pagesVisited = 0
        while i < scanLimit && pagesVisited < 4_096 {
            let absPos = startCursor + UInt64(i)
            if absPos >= cappedStop {
                break
            }
            if buf[i] == OggConstants.capturePattern[0],
               buf[i + 1] == OggConstants.capturePattern[1],
               buf[i + 2] == OggConstants.capturePattern[2],
               buf[i + 3] == OggConstants.capturePattern[3] {
                let verified: OggPage?
                if let header = try? OggPageHeader.parse(buf[i...]),
                   header.serialNumber == serial,
                   fileLen >= absPos,
                   fileLen - absPos >= UInt64(header.totalPageLength) {
                    if i + header.totalPageLength <= buf.count {
                        verified = try? OggPage.parseVerified(buf[i..<(i + header.totalPageLength)], offset: absPos)
                    } else {
                        verified = try? await readExactPageAt(session: session, offset: absPos)
                    }
                } else if buf.count - i < OggConstants.maxHeaderBytes {
                    if let page = try? await readExactPageAt(session: session, offset: absPos),
                       page.header.serialNumber == serial {
                        verified = page
                    } else {
                        verified = nil
                    }
                } else {
                    verified = nil
                }

                if let page = verified {
                    pagesVisited += 1
                    if page.header.granulePosition >= 0 {
                        let g = UInt64(page.header.granulePosition)
                        if g <= targetGranule {
                            bestPrior = PageMarker(
                                offset: absPos,
                                totalLength: UInt64(page.header.totalPageLength),
                                granule: g,
                                isEOS: page.header.isEOS
                            )
                        } else {
                            break
                        }
                    }
                    let step = max(1, page.header.totalPageLength)
                    if step > buf.count - i {
                        break
                    }
                    i += step
                    continue
                }
            }
            i += 1
        }
        return bestPrior
    }
}
