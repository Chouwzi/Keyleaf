import Foundation

// Canonical 4-frame HostLink v2 wire types and strict validator matching:
// - contracts/seam/{host-link,notebook,capture,playback,vault}.schema.json
// - contracts/golden-vectors/host-link-v2.json

public enum HostLinkConstants: Sendable {
    public static let maxCustomSummaryPromptChars: Int = 600
    public static let minMicSensitivity: Int = 0
    public static let maxMicSensitivity: Int = 100
}

public enum HostLinkError: Error, Sendable, Equatable, CustomStringConvertible {
    case jsonDecoding(String)
    case jsonEncoding(String)
    case validation(String)
    case unknownFrame(String)
    case unknownDomainOp(domain: String, op: String)

    public var description: String {
        switch self {
        case .jsonDecoding(let msg):
            return "JSON decode error: \(msg)"
        case .jsonEncoding(let msg):
            return "JSON encode error: \(msg)"
        case .validation(let msg):
            return "Validation error: \(msg)"
        case .unknownFrame(let frame):
            return "Unknown HostLink frame kind: \(frame)"
        case .unknownDomainOp(let domain, let op):
            return "Unsupported or mismatched domain/op pair: domain=\(domain), op=\(op)"
        }
    }
}

// ============================================================================
// Internal Strict Coding & Validation Helpers
// ============================================================================

private struct AnyCodingKey: CodingKey {
    let stringValue: String
    let intValue: Int?

    init?(stringValue: String) {
        self.stringValue = stringValue
        self.intValue = nil
    }

    init?(intValue: Int) {
        self.stringValue = String(intValue)
        self.intValue = intValue
    }
}

private func rejectUnknownKeys(
    in decoder: any Decoder,
    allowed: Set<String>,
    context: String
) throws {
    let raw = try decoder.container(keyedBy: AnyCodingKey.self)
    for key in raw.allKeys {
        if !allowed.contains(key.stringValue) {
            throw HostLinkError.validation("unknown field '\(key.stringValue)' in \(context)")
        }
    }
}

private func ensureNonBlank(_ field: String, _ value: String) throws {
    if value.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
        throw HostLinkError.validation("\(field) must be a non-empty string")
    }
}

private func ensureFinite(_ field: String, _ value: Double) throws {
    if !value.isFinite {
        throw HostLinkError.validation("\(field) must be a finite number")
    }
}

private func ensurePositiveFinite(_ field: String, _ value: Double) throws {
    if !value.isFinite || value <= 0.0 {
        throw HostLinkError.validation("\(field) must be a finite number greater than 0")
    }
}

private func ensureUnitInterval(_ field: String, _ value: Double) throws {
    if !value.isFinite || value < 0.0 || value > 1.0 {
        throw HostLinkError.validation("\(field) must be between 0.0 and 1.0 inclusive")
    }
}

/// Decodes a JSON-Schema `"type": "number", "minimum": 0` into `UInt64`,
/// accepting both JSON integers (`18250`) and finite non-negative floats (`18250.75`),
/// while strictly rejecting negative numbers, NaN/Inf, booleans, null, and non-numeric types.
private func decodeNonNegativeMs<K: CodingKey>(
    from container: KeyedDecodingContainer<K>,
    forKey key: K
) throws -> UInt64 {
    guard container.contains(key) else {
        throw HostLinkError.validation("missing required field '\(key.stringValue)'")
    }
    if try container.decodeNil(forKey: key) {
        throw HostLinkError.validation("field '\(key.stringValue)' must not be null")
    }
    if let exact = try? container.decode(UInt64.self, forKey: key) {
        return exact
    }
    let dbl = try container.decode(Double.self, forKey: key)
    guard dbl.isFinite, dbl >= 0.0, dbl < Double(UInt64.max) else {
        throw HostLinkError.validation("field '\(key.stringValue)' must be a finite non-negative number")
    }
    return UInt64(dbl.rounded(.towardZero))
}

/// Decodes a JSON-Schema `"type": "number"` timestamp into `Int64`, accepting integers and finite floats.
private func decodeNumberInt64<K: CodingKey>(
    from container: KeyedDecodingContainer<K>,
    forKey key: K
) throws -> Int64 {
    guard container.contains(key) else {
        throw HostLinkError.validation("missing required field '\(key.stringValue)'")
    }
    if try container.decodeNil(forKey: key) {
        throw HostLinkError.validation("field '\(key.stringValue)' must not be null")
    }
    if let exact = try? container.decode(Int64.self, forKey: key) {
        return exact
    }
    let dbl = try container.decode(Double.self, forKey: key)
    guard dbl.isFinite, dbl >= Double(Int64.min), dbl < Double(Int64.max) else {
        throw HostLinkError.validation("field '\(key.stringValue)' must be a finite number")
    }
    return Int64(dbl.rounded(.towardZero))
}

/// Decodes a required-nullable `"type": ["number", "null"]` field.
private func decodeRequiredNullableInt64<K: CodingKey>(
    from container: KeyedDecodingContainer<K>,
    forKey key: K
) throws -> Int64? {
    guard container.contains(key) else {
        throw HostLinkError.validation("missing required field '\(key.stringValue)'")
    }
    if try container.decodeNil(forKey: key) {
        return nil
    }
    return try decodeNumberInt64(from: container, forKey: key)
}

/// Decodes a required-nullable field (`"type": [T, "null"]` in `required`).
private func decodeRequiredNullable<T: Decodable, K: CodingKey>(
    _ type: T.Type,
    from container: KeyedDecodingContainer<K>,
    forKey key: K
) throws -> T? {
    guard container.contains(key) else {
        throw HostLinkError.validation("missing required field '\(key.stringValue)'")
    }
    if try container.decodeNil(forKey: key) {
        return nil
    }
    return try container.decode(type, forKey: key)
}

/// Decodes an optional non-null field, strictly rejecting explicit `null`.
private func decodeOptionalNonNull<T: Decodable, K: CodingKey>(
    _ type: T.Type,
    from container: KeyedDecodingContainer<K>,
    forKey key: K
) throws -> T? {
    guard container.contains(key) else {
        return nil
    }
    if try container.decodeNil(forKey: key) {
        throw HostLinkError.validation("field '\(key.stringValue)' must not be null")
    }
    return try container.decode(type, forKey: key)
}

/// Decodes an optional non-null `"type": "number", "minimum": 0` field.
private func decodeOptionalNonNegativeMs<K: CodingKey>(
    from container: KeyedDecodingContainer<K>,
    forKey key: K
) throws -> UInt64? {
    guard container.contains(key) else {
        return nil
    }
    return try decodeNonNegativeMs(from: container, forKey: key)
}

/// Tri-state optional-nullable value mirroring JSON Schema optional `["T", "null"]` fields:
/// - `.omitted`: key absent from JSON
/// - `.null`: key explicitly `null`
/// - `.value(T)`: key explicitly present with value `T`
public enum NullablePatch<T: Sendable & Equatable>: Sendable, Equatable {
    case omitted
    case null
    case value(T)

    public var flattenedValue: T? {
        switch self {
        case .omitted, .null:
            return nil
        case .value(let v):
            return v
        }
    }

    public var isOmitted: Bool {
        if case .omitted = self { return true }
        return false
    }
}

private func decodeNullablePatch<T: Decodable & Sendable & Equatable, K: CodingKey>(
    _ type: T.Type,
    from container: KeyedDecodingContainer<K>,
    forKey key: K
) throws -> NullablePatch<T> {
    guard container.contains(key) else {
        return .omitted
    }
    if try container.decodeNil(forKey: key) {
        return .null
    }
    return .value(try container.decode(type, forKey: key))
}

private func decodeNullablePatchNonNegativeMs<K: CodingKey>(
    from container: KeyedDecodingContainer<K>,
    forKey key: K
) throws -> NullablePatch<UInt64> {
    guard container.contains(key) else {
        return .omitted
    }
    if try container.decodeNil(forKey: key) {
        return .null
    }
    return .value(try decodeNonNegativeMs(from: container, forKey: key))
}

private func encodeNullablePatch<T: Encodable & Sendable & Equatable, K: CodingKey>(
    _ patch: NullablePatch<T>,
    to container: inout KeyedEncodingContainer<K>,
    forKey key: K
) throws {
    switch patch {
    case .omitted:
        break
    case .null:
        try container.encodeNil(forKey: key)
    case .value(let value):
        try container.encode(value, forKey: key)
    }
}

// ============================================================================
// Sendable JSON Value (for arbitrary IntentReply.data & golden-vector tests)
// ============================================================================

public enum JSONValue: Sendable, Equatable, Codable {
    case null
    case bool(Bool)
    case integer(Int64)
    case number(Double)
    case string(String)
    case array([JSONValue])
    case object([String: JSONValue])

    public init(from decoder: any Decoder) throws {
        let single = try decoder.singleValueContainer()
        if single.decodeNil() {
            self = .null
            return
        }
        if let b = try? single.decode(Bool.self) {
            self = .bool(b)
            return
        }
        if let i = try? single.decode(Int64.self) {
            self = .integer(i)
            return
        }
        if let d = try? single.decode(Double.self) {
            guard d.isFinite else {
                throw HostLinkError.validation("JSON number must be finite")
            }
            self = .number(d)
            return
        }
        if let s = try? single.decode(String.self) {
            self = .string(s)
            return
        }
        if let arr = try? single.decode([JSONValue].self) {
            self = .array(arr)
            return
        }
        if let obj = try? single.decode([String: JSONValue].self) {
            self = .object(obj)
            return
        }
        throw HostLinkError.jsonDecoding("unsupported JSON value")
    }

    public func encode(to encoder: any Encoder) throws {
        var single = encoder.singleValueContainer()
        switch self {
        case .null:
            try single.encodeNil()
        case .bool(let b):
            try single.encode(b)
        case .integer(let i):
            try single.encode(i)
        case .number(let d):
            guard d.isFinite else {
                throw HostLinkError.validation("JSON number must be finite")
            }
            try single.encode(d)
        case .string(let s):
            try single.encode(s)
        case .array(let arr):
            try single.encode(arr)
        case .object(let obj):
            try single.encode(obj)
        }
    }

    public subscript(key: String) -> JSONValue? {
        if case .object(let dict) = self {
            return dict[key]
        }
        return nil
    }

    public var stringValue: String? {
        if case .string(let s) = self { return s }
        return nil
    }

    public var boolValue: Bool? {
        if case .bool(let b) = self { return b }
        return nil
    }

    public var int64Value: Int64? {
        switch self {
        case .integer(let i): return i
        case .number(let d) where d.isFinite && d.rounded(.towardZero) == d:
            return Int64(exactly: d)
        default:
            return nil
        }
    }

    public var doubleValue: Double? {
        switch self {
        case .integer(let i): return Double(i)
        case .number(let d): return d
        default: return nil
        }
    }

    public var arrayValue: [JSONValue]? {
        if case .array(let a) = self { return a }
        return nil
    }

    public var objectValue: [String: JSONValue]? {
        if case .object(let o) = self { return o }
        return nil
    }
}

// ============================================================================
// Core Enums
// ============================================================================

public enum HostDomain: String, Sendable, Equatable, Hashable, Codable, CaseIterable {
    case notebook
    case capture
    case playback
    case vault
}

public enum HostErrorCode: String, Sendable, Equatable, Hashable, Codable, CaseIterable {
    case unsupportedCapability = "UNSUPPORTED_CAPABILITY"
    case validationError = "VALIDATION_ERROR"
    case conflict = "CONFLICT"
    case vaultCorrupted = "VAULT_CORRUPTED"
    case permissionDenied = "PERMISSION_DENIED"
    case notFound = "NOT_FOUND"
    case networkError = "NETWORK_ERROR"
    case internalError = "INTERNAL_ERROR"
}

public struct HostError: Sendable, Equatable, Codable {
    public let code: HostErrorCode
    public let userMessage: String

    private enum CodingKeys: String, CodingKey, CaseIterable {
        case code
        case userMessage
        static var allKeyNames: Set<String> { Set(allCases.map(\.rawValue)) }
    }

    public init(code: HostErrorCode, userMessage: String) {
        self.code = code
        self.userMessage = userMessage
    }

    public init(from decoder: any Decoder) throws {
        try rejectUnknownKeys(in: decoder, allowed: CodingKeys.allKeyNames, context: "HostError")
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.code = try c.decode(HostErrorCode.self, forKey: .code)
        self.userMessage = try c.decode(String.self, forKey: .userMessage)
        try validate()
    }

    public func validate() throws {
        try ensureNonBlank("error.userMessage", userMessage)
    }
}

public enum StatePatchKind: String, Sendable, Equatable, Hashable, Codable {
    case reset
    case delta
}

// ============================================================================
// Notebook Domain Types
// ============================================================================

public enum LectureStatus: String, Sendable, Equatable, Hashable, Codable {
    case recording = "RECORDING"
    case paused = "PAUSED"
    case completed = "COMPLETED"
}

public enum BlockType: String, Sendable, Equatable, Hashable, Codable {
    case h1
    case h2
    case h3
    case paragraph
    case bullet
    case numbered
    case callout
    case code
    case math
    case divider
    case audioBookmark = "audio_bookmark"
}

public enum BlockStatus: String, Sendable, Equatable, Hashable, Codable {
    case draft
    case stable
    case retracted
    case userLocked = "user_locked"
}

public enum CalloutKind: String, Sendable, Equatable, Hashable, Codable {
    case definition
    case warning
    case examTip = "exam_tip"
    case note
}

public enum ExportMode: String, Sendable, Equatable, Hashable, Codable {
    case clipboard
    case file
}

public enum RefinementPhase: String, Sendable, Equatable, Hashable, Codable {
    case idle
    case refiningWindow = "refining_window"
    case finishingAudio = "finishing_audio"
    case deepReview = "deep_review"
    case completed
}

public enum QaRole: String, Sendable, Equatable, Hashable, Codable {
    case user
    case assistant
}

public struct Course: Sendable, Equatable, Codable {
    public let id: String
    public let title: String
    public let colorHex: String
    public let glossaryHint: String
    public let createdAt: Int64
    public let updatedAt: Int64

    private enum CodingKeys: String, CodingKey, CaseIterable {
        case id, title, colorHex, glossaryHint, createdAt, updatedAt
        static var allKeyNames: Set<String> { Set(allCases.map(\.rawValue)) }
    }

    public init(
        id: String,
        title: String,
        colorHex: String,
        glossaryHint: String,
        createdAt: Int64,
        updatedAt: Int64
    ) {
        self.id = id
        self.title = title
        self.colorHex = colorHex
        self.glossaryHint = glossaryHint
        self.createdAt = createdAt
        self.updatedAt = updatedAt
    }

    public init(from decoder: any Decoder) throws {
        try rejectUnknownKeys(in: decoder, allowed: CodingKeys.allKeyNames, context: "Course")
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.id = try c.decode(String.self, forKey: .id)
        self.title = try c.decode(String.self, forKey: .title)
        self.colorHex = try c.decode(String.self, forKey: .colorHex)
        self.glossaryHint = try c.decode(String.self, forKey: .glossaryHint)
        self.createdAt = try decodeNumberInt64(from: c, forKey: .createdAt)
        self.updatedAt = try decodeNumberInt64(from: c, forKey: .updatedAt)
        try validate()
    }

    public func validate() throws {
        try ensureNonBlank("course.id", id)
        try ensureNonBlank("course.title", title)
        try ensureNonBlank("course.colorHex", colorHex)
    }
}

public struct Lecture: Sendable, Equatable, Codable {
    public let id: String
    public let courseId: String
    public let title: String
    public let startedAt: Int64
    public let endedAt: Int64?
    public let durationMs: UInt64
    public let audioPath: String
    public let status: LectureStatus

    private enum CodingKeys: String, CodingKey, CaseIterable {
        case id, courseId, title, startedAt, endedAt, durationMs, audioPath, status
        static var allKeyNames: Set<String> { Set(allCases.map(\.rawValue)) }
    }

    public init(
        id: String,
        courseId: String,
        title: String,
        startedAt: Int64,
        endedAt: Int64?,
        durationMs: UInt64,
        audioPath: String,
        status: LectureStatus
    ) {
        self.id = id
        self.courseId = courseId
        self.title = title
        self.startedAt = startedAt
        self.endedAt = endedAt
        self.durationMs = durationMs
        self.audioPath = audioPath
        self.status = status
    }

    public init(from decoder: any Decoder) throws {
        try rejectUnknownKeys(in: decoder, allowed: CodingKeys.allKeyNames, context: "Lecture")
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.id = try c.decode(String.self, forKey: .id)
        self.courseId = try c.decode(String.self, forKey: .courseId)
        self.title = try c.decode(String.self, forKey: .title)
        self.startedAt = try decodeNumberInt64(from: c, forKey: .startedAt)
        self.endedAt = try decodeRequiredNullableInt64(from: c, forKey: .endedAt)
        self.durationMs = try decodeNonNegativeMs(from: c, forKey: .durationMs)
        self.audioPath = try c.decode(String.self, forKey: .audioPath)
        self.status = try c.decode(LectureStatus.self, forKey: .status)
        try validate()
    }

    public func encode(to encoder: any Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(id, forKey: .id)
        try c.encode(courseId, forKey: .courseId)
        try c.encode(title, forKey: .title)
        try c.encode(startedAt, forKey: .startedAt)
        try c.encode(endedAt, forKey: .endedAt)
        try c.encode(durationMs, forKey: .durationMs)
        try c.encode(audioPath, forKey: .audioPath)
        try c.encode(status, forKey: .status)
    }

    public func validate() throws {
        try ensureNonBlank("lecture.id", id)
        try ensureNonBlank("lecture.courseId", courseId)
        try ensureNonBlank("lecture.title", title)
    }
}

public struct NoteBlock: Sendable, Equatable, Codable {
    public let id: String
    public let lectureId: String
    public let sortKey: String
    public let type: BlockType
    public let contentMd: String
    public let codeLang: String?
    public let calloutKind: CalloutKind?
    public let audioStartMs: UInt64
    public let audioEndMs: UInt64
    public let status: BlockStatus
    public let supersededBy: String?
    public let revision: UInt64
    public let updatedAt: Int64

    private enum CodingKeys: String, CodingKey, CaseIterable {
        case id, lectureId, sortKey, type, contentMd, codeLang, calloutKind
        case audioStartMs, audioEndMs, status, supersededBy, revision, updatedAt
        static var allKeyNames: Set<String> { Set(allCases.map(\.rawValue)) }
    }

    public init(
        id: String,
        lectureId: String,
        sortKey: String,
        type: BlockType,
        contentMd: String,
        codeLang: String?,
        calloutKind: CalloutKind?,
        audioStartMs: UInt64,
        audioEndMs: UInt64,
        status: BlockStatus,
        supersededBy: String?,
        revision: UInt64,
        updatedAt: Int64
    ) {
        self.id = id
        self.lectureId = lectureId
        self.sortKey = sortKey
        self.type = type
        self.contentMd = contentMd
        self.codeLang = codeLang
        self.calloutKind = calloutKind
        self.audioStartMs = audioStartMs
        self.audioEndMs = audioEndMs
        self.status = status
        self.supersededBy = supersededBy
        self.revision = revision
        self.updatedAt = updatedAt
    }

    public init(from decoder: any Decoder) throws {
        try rejectUnknownKeys(in: decoder, allowed: CodingKeys.allKeyNames, context: "NoteBlock")
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.id = try c.decode(String.self, forKey: .id)
        self.lectureId = try c.decode(String.self, forKey: .lectureId)
        self.sortKey = try c.decode(String.self, forKey: .sortKey)
        self.type = try c.decode(BlockType.self, forKey: .type)
        self.contentMd = try c.decode(String.self, forKey: .contentMd)
        self.codeLang = try decodeRequiredNullable(String.self, from: c, forKey: .codeLang)
        self.calloutKind = try decodeRequiredNullable(CalloutKind.self, from: c, forKey: .calloutKind)
        self.audioStartMs = try decodeNonNegativeMs(from: c, forKey: .audioStartMs)
        self.audioEndMs = try decodeNonNegativeMs(from: c, forKey: .audioEndMs)
        self.status = try c.decode(BlockStatus.self, forKey: .status)
        self.supersededBy = try decodeRequiredNullable(String.self, from: c, forKey: .supersededBy)
        self.revision = try c.decode(UInt64.self, forKey: .revision)
        self.updatedAt = try decodeNumberInt64(from: c, forKey: .updatedAt)
        try validate()
    }

    public func encode(to encoder: any Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(id, forKey: .id)
        try c.encode(lectureId, forKey: .lectureId)
        try c.encode(sortKey, forKey: .sortKey)
        try c.encode(type, forKey: .type)
        try c.encode(contentMd, forKey: .contentMd)
        try c.encode(codeLang, forKey: .codeLang)
        try c.encode(calloutKind, forKey: .calloutKind)
        try c.encode(audioStartMs, forKey: .audioStartMs)
        try c.encode(audioEndMs, forKey: .audioEndMs)
        try c.encode(status, forKey: .status)
        try c.encode(supersededBy, forKey: .supersededBy)
        try c.encode(revision, forKey: .revision)
        try c.encode(updatedAt, forKey: .updatedAt)
    }

    public func validate() throws {
        try ensureNonBlank("noteBlock.id", id)
        try ensureNonBlank("noteBlock.lectureId", lectureId)
        try ensureNonBlank("noteBlock.sortKey", sortKey)
        if revision < 1 {
            throw HostLinkError.validation("noteBlock.revision must be >= 1")
        }
    }
}

public struct SearchHit: Sendable, Equatable, Codable {
    public let blockId: String
    public let lectureId: String
    public let courseId: String
    public let lectureTitle: String
    public let courseTitle: String
    public let blockType: BlockType
    public let snippet: String
    public let audioStartMs: UInt64
    public let rank: Double

    private enum CodingKeys: String, CodingKey, CaseIterable {
        case blockId, lectureId, courseId, lectureTitle, courseTitle
        case blockType, snippet, audioStartMs, rank
        static var allKeyNames: Set<String> { Set(allCases.map(\.rawValue)) }
    }

    public init(
        blockId: String,
        lectureId: String,
        courseId: String,
        lectureTitle: String,
        courseTitle: String,
        blockType: BlockType,
        snippet: String,
        audioStartMs: UInt64,
        rank: Double
    ) {
        self.blockId = blockId
        self.lectureId = lectureId
        self.courseId = courseId
        self.lectureTitle = lectureTitle
        self.courseTitle = courseTitle
        self.blockType = blockType
        self.snippet = snippet
        self.audioStartMs = audioStartMs
        self.rank = rank
    }

    public init(from decoder: any Decoder) throws {
        try rejectUnknownKeys(in: decoder, allowed: CodingKeys.allKeyNames, context: "SearchHit")
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.blockId = try c.decode(String.self, forKey: .blockId)
        self.lectureId = try c.decode(String.self, forKey: .lectureId)
        self.courseId = try c.decode(String.self, forKey: .courseId)
        self.lectureTitle = try c.decode(String.self, forKey: .lectureTitle)
        self.courseTitle = try c.decode(String.self, forKey: .courseTitle)
        self.blockType = try c.decode(BlockType.self, forKey: .blockType)
        self.snippet = try c.decode(String.self, forKey: .snippet)
        self.audioStartMs = try decodeNonNegativeMs(from: c, forKey: .audioStartMs)
        self.rank = try c.decode(Double.self, forKey: .rank)
        try validate()
    }

    public func validate() throws {
        try ensureNonBlank("searchHit.blockId", blockId)
        try ensureNonBlank("searchHit.lectureId", lectureId)
        try ensureNonBlank("searchHit.courseId", courseId)
        try ensureFinite("searchHit.rank", rank)
    }
}

public enum BlockDelta: Sendable, Equatable, Codable {
    case insert(block: NoteBlock, afterBlockId: NullablePatch<String> = .omitted)
    case update(block: NoteBlock)
    case retract(
        blockId: String,
        reason: NullablePatch<String> = .omitted,
        supersededBy: NullablePatch<String> = .omitted
    )
    case replace(
        retractedBlockId: String,
        reason: NullablePatch<String> = .omitted,
        replacement: NoteBlock
    )

    private enum CodingKeys: String, CodingKey {
        case type, block, afterBlockId, blockId, reason, supersededBy, retractedBlockId, replacement
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let deltaType = try c.decode(String.self, forKey: .type)
        switch deltaType {
        case "insert":
            try rejectUnknownKeys(in: decoder, allowed: ["type", "block", "afterBlockId"], context: "BlockDelta.insert")
            let block = try c.decode(NoteBlock.self, forKey: .block)
            let afterBlockId = try decodeNullablePatch(String.self, from: c, forKey: .afterBlockId)
            self = .insert(block: block, afterBlockId: afterBlockId)
        case "update":
            try rejectUnknownKeys(in: decoder, allowed: ["type", "block"], context: "BlockDelta.update")
            let block = try c.decode(NoteBlock.self, forKey: .block)
            self = .update(block: block)
        case "retract":
            try rejectUnknownKeys(
                in: decoder,
                allowed: ["type", "blockId", "reason", "supersededBy"],
                context: "BlockDelta.retract"
            )
            let blockId = try c.decode(String.self, forKey: .blockId)
            let reason = try decodeNullablePatch(String.self, from: c, forKey: .reason)
            let supersededBy = try decodeNullablePatch(String.self, from: c, forKey: .supersededBy)
            self = .retract(blockId: blockId, reason: reason, supersededBy: supersededBy)
        case "replace":
            try rejectUnknownKeys(
                in: decoder,
                allowed: ["type", "retractedBlockId", "reason", "replacement"],
                context: "BlockDelta.replace"
            )
            let retractedBlockId = try c.decode(String.self, forKey: .retractedBlockId)
            let reason = try decodeNullablePatch(String.self, from: c, forKey: .reason)
            let replacement = try c.decode(NoteBlock.self, forKey: .replacement)
            self = .replace(retractedBlockId: retractedBlockId, reason: reason, replacement: replacement)
        default:
            throw HostLinkError.validation("unknown BlockDelta type '\(deltaType)'")
        }
        try validate()
    }

    public func encode(to encoder: any Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        switch self {
        case let .insert(block, afterBlockId):
            try c.encode("insert", forKey: .type)
            try c.encode(block, forKey: .block)
            try encodeNullablePatch(afterBlockId, to: &c, forKey: .afterBlockId)
        case let .update(block):
            try c.encode("update", forKey: .type)
            try c.encode(block, forKey: .block)
        case let .retract(blockId, reason, supersededBy):
            try c.encode("retract", forKey: .type)
            try c.encode(blockId, forKey: .blockId)
            try encodeNullablePatch(reason, to: &c, forKey: .reason)
            try encodeNullablePatch(supersededBy, to: &c, forKey: .supersededBy)
        case let .replace(retractedBlockId, reason, replacement):
            try c.encode("replace", forKey: .type)
            try c.encode(retractedBlockId, forKey: .retractedBlockId)
            try encodeNullablePatch(reason, to: &c, forKey: .reason)
            try c.encode(replacement, forKey: .replacement)
        }
    }

    public func validate() throws {
        switch self {
        case let .insert(block, _), let .update(block):
            try block.validate()
        case let .retract(blockId, _, _):
            try ensureNonBlank("blockDelta.blockId", blockId)
        case let .replace(retractedBlockId, _, replacement):
            try ensureNonBlank("blockDelta.retractedBlockId", retractedBlockId)
            try replacement.validate()
        }
    }
}

public struct QaCitation: Sendable, Equatable, Codable {
    public let label: String
    public let blockId: NullablePatch<String>
    public let audioStartMs: NullablePatch<UInt64>

    private enum CodingKeys: String, CodingKey, CaseIterable {
        case label, blockId, audioStartMs
        static var allKeyNames: Set<String> { Set(allCases.map(\.rawValue)) }
    }

    public init(
        label: String,
        blockId: NullablePatch<String> = .omitted,
        audioStartMs: NullablePatch<UInt64> = .omitted
    ) {
        self.label = label
        self.blockId = blockId
        self.audioStartMs = audioStartMs
    }

    public init(from decoder: any Decoder) throws {
        try rejectUnknownKeys(in: decoder, allowed: CodingKeys.allKeyNames, context: "QaCitation")
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.label = try c.decode(String.self, forKey: .label)
        self.blockId = try decodeNullablePatch(String.self, from: c, forKey: .blockId)
        self.audioStartMs = try decodeNullablePatchNonNegativeMs(from: c, forKey: .audioStartMs)
        try validate()
    }

    public func encode(to encoder: any Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(label, forKey: .label)
        try encodeNullablePatch(blockId, to: &c, forKey: .blockId)
        try encodeNullablePatch(audioStartMs, to: &c, forKey: .audioStartMs)
    }

    public func validate() throws {
        try ensureNonBlank("qaCitation.label", label)
    }
}

public struct QaAppliedEditSummary: Sendable, Equatable, Codable {
    public let actionId: String
    public let summary: String
    public let changedCount: UInt32
    public let undone: Bool?

    private enum CodingKeys: String, CodingKey, CaseIterable {
        case actionId, summary, changedCount, undone
        static var allKeyNames: Set<String> { Set(allCases.map(\.rawValue)) }
    }

    public init(actionId: String, summary: String, changedCount: UInt32, undone: Bool? = nil) {
        self.actionId = actionId
        self.summary = summary
        self.changedCount = changedCount
        self.undone = undone
    }

    public init(from decoder: any Decoder) throws {
        try rejectUnknownKeys(in: decoder, allowed: CodingKeys.allKeyNames, context: "QaAppliedEditSummary")
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.actionId = try c.decode(String.self, forKey: .actionId)
        self.summary = try c.decode(String.self, forKey: .summary)
        self.changedCount = try c.decode(UInt32.self, forKey: .changedCount)
        self.undone = try decodeOptionalNonNull(Bool.self, from: c, forKey: .undone)
        try validate()
    }

    public func encode(to encoder: any Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(actionId, forKey: .actionId)
        try c.encode(summary, forKey: .summary)
        try c.encode(changedCount, forKey: .changedCount)
        if let undone {
            try c.encode(undone, forKey: .undone)
        }
    }

    public func validate() throws {
        try ensureNonBlank("qaAppliedEdit.actionId", actionId)
        try ensureNonBlank("qaAppliedEdit.summary", summary)
    }
}

public struct QaTurn: Sendable, Equatable, Codable {
    public let id: String
    public let lectureId: String
    public let role: QaRole
    public let contentMd: String
    public let createdAt: Int64
    public let citations: [QaCitation]?
    public let appliedEdit: NullablePatch<QaAppliedEditSummary>

    private enum CodingKeys: String, CodingKey, CaseIterable {
        case id, lectureId, role, contentMd, createdAt, citations, appliedEdit
        static var allKeyNames: Set<String> { Set(allCases.map(\.rawValue)) }
    }

    public init(
        id: String,
        lectureId: String,
        role: QaRole,
        contentMd: String,
        createdAt: Int64,
        citations: [QaCitation]? = nil,
        appliedEdit: NullablePatch<QaAppliedEditSummary> = .omitted
    ) {
        self.id = id
        self.lectureId = lectureId
        self.role = role
        self.contentMd = contentMd
        self.createdAt = createdAt
        self.citations = citations
        self.appliedEdit = appliedEdit
    }

    public init(from decoder: any Decoder) throws {
        try rejectUnknownKeys(in: decoder, allowed: CodingKeys.allKeyNames, context: "QaTurn")
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.id = try c.decode(String.self, forKey: .id)
        self.lectureId = try c.decode(String.self, forKey: .lectureId)
        self.role = try c.decode(QaRole.self, forKey: .role)
        self.contentMd = try c.decode(String.self, forKey: .contentMd)
        self.createdAt = try decodeNumberInt64(from: c, forKey: .createdAt)
        self.citations = try decodeOptionalNonNull([QaCitation].self, from: c, forKey: .citations)
        self.appliedEdit = try decodeNullablePatch(QaAppliedEditSummary.self, from: c, forKey: .appliedEdit)
        try validate()
    }

    public func encode(to encoder: any Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(id, forKey: .id)
        try c.encode(lectureId, forKey: .lectureId)
        try c.encode(role, forKey: .role)
        try c.encode(contentMd, forKey: .contentMd)
        try c.encode(createdAt, forKey: .createdAt)
        if let citations {
            try c.encode(citations, forKey: .citations)
        }
        try encodeNullablePatch(appliedEdit, to: &c, forKey: .appliedEdit)
    }

    public func validate() throws {
        try ensureNonBlank("qaTurn.id", id)
        try ensureNonBlank("qaTurn.lectureId", lectureId)
        if let citations {
            for citation in citations {
                try citation.validate()
            }
        }
        if case .value(let edit) = appliedEdit {
            try edit.validate()
        }
    }
}

public struct RefinementStatus: Sendable, Equatable, Codable {
    public let lectureId: String?
    public let phase: RefinementPhase
    public let label: String
    public let progress: Double

    private enum CodingKeys: String, CodingKey, CaseIterable {
        case lectureId, phase, label, progress
        static var allKeyNames: Set<String> { Set(allCases.map(\.rawValue)) }
    }

    public init(lectureId: String?, phase: RefinementPhase, label: String, progress: Double) {
        self.lectureId = lectureId
        self.phase = phase
        self.label = label
        self.progress = progress
    }

    public static func idle(lectureId: String?) -> RefinementStatus {
        RefinementStatus(lectureId: lectureId, phase: .idle, label: "", progress: 0.0)
    }

    public init(from decoder: any Decoder) throws {
        try rejectUnknownKeys(in: decoder, allowed: CodingKeys.allKeyNames, context: "RefinementStatus")
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.lectureId = try decodeRequiredNullable(String.self, from: c, forKey: .lectureId)
        self.phase = try c.decode(RefinementPhase.self, forKey: .phase)
        self.label = try c.decode(String.self, forKey: .label)
        self.progress = try c.decode(Double.self, forKey: .progress)
        try validate()
    }

    public func encode(to encoder: any Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(lectureId, forKey: .lectureId)
        try c.encode(phase, forKey: .phase)
        try c.encode(label, forKey: .label)
        try c.encode(progress, forKey: .progress)
    }

    public func validate() throws {
        try ensureUnitInterval("refinement.progress", progress)
    }
}

public enum RunAssistantPayload: Sendable, Equatable, Codable {
    case ask(lectureId: String, question: String)
    case undoQa(lectureId: String, actionId: String)
    case clearQa(lectureId: String)
    case polish(lectureId: String)
    case rebuild(lectureId: String)

    private enum CodingKeys: String, CodingKey {
        case action, lectureId, question, actionId
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let action = try c.decode(String.self, forKey: .action)
        switch action {
        case "ask":
            try rejectUnknownKeys(in: decoder, allowed: ["action", "lectureId", "question"], context: "RunAssistantPayload.ask")
            self = .ask(
                lectureId: try c.decode(String.self, forKey: .lectureId),
                question: try c.decode(String.self, forKey: .question)
            )
        case "undoQa":
            try rejectUnknownKeys(in: decoder, allowed: ["action", "lectureId", "actionId"], context: "RunAssistantPayload.undoQa")
            self = .undoQa(
                lectureId: try c.decode(String.self, forKey: .lectureId),
                actionId: try c.decode(String.self, forKey: .actionId)
            )
        case "clearQa":
            try rejectUnknownKeys(in: decoder, allowed: ["action", "lectureId"], context: "RunAssistantPayload.clearQa")
            self = .clearQa(lectureId: try c.decode(String.self, forKey: .lectureId))
        case "polish":
            try rejectUnknownKeys(in: decoder, allowed: ["action", "lectureId"], context: "RunAssistantPayload.polish")
            self = .polish(lectureId: try c.decode(String.self, forKey: .lectureId))
        case "rebuild":
            try rejectUnknownKeys(in: decoder, allowed: ["action", "lectureId"], context: "RunAssistantPayload.rebuild")
            self = .rebuild(lectureId: try c.decode(String.self, forKey: .lectureId))
        default:
            throw HostLinkError.validation("unknown runAssistant action '\(action)'")
        }
        try validate()
    }

    public func encode(to encoder: any Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        switch self {
        case let .ask(lectureId, question):
            try c.encode("ask", forKey: .action)
            try c.encode(lectureId, forKey: .lectureId)
            try c.encode(question, forKey: .question)
        case let .undoQa(lectureId, actionId):
            try c.encode("undoQa", forKey: .action)
            try c.encode(lectureId, forKey: .lectureId)
            try c.encode(actionId, forKey: .actionId)
        case let .clearQa(lectureId):
            try c.encode("clearQa", forKey: .action)
            try c.encode(lectureId, forKey: .lectureId)
        case let .polish(lectureId):
            try c.encode("polish", forKey: .action)
            try c.encode(lectureId, forKey: .lectureId)
        case let .rebuild(lectureId):
            try c.encode("rebuild", forKey: .action)
            try c.encode(lectureId, forKey: .lectureId)
        }
    }

    public func validate() throws {
        switch self {
        case let .ask(lectureId, question):
            try ensureNonBlank("runAssistant.lectureId", lectureId)
            try ensureNonBlank("runAssistant.question", question)
        case let .undoQa(lectureId, actionId):
            try ensureNonBlank("runAssistant.lectureId", lectureId)
            try ensureNonBlank("runAssistant.actionId", actionId)
        case let .clearQa(lectureId), let .polish(lectureId), let .rebuild(lectureId):
            try ensureNonBlank("runAssistant.lectureId", lectureId)
        }
    }
}

public struct DocumentProjection: Sendable, Equatable, Codable {
    public let courses: [Course]
    public let activeCourseId: String?
    public let lectures: [Lecture]
    public let activeLectureId: String?
    public let blocks: [NoteBlock]
    public let revision: UInt64
    public let qaTurns: [QaTurn]
    public let refinement: RefinementStatus
    public let searchQuery: String?
    public let searchHits: [SearchHit]?

    private enum CodingKeys: String, CodingKey, CaseIterable {
        case courses, activeCourseId, lectures, activeLectureId, blocks
        case revision, qaTurns, refinement, searchQuery, searchHits
        static var allKeyNames: Set<String> { Set(allCases.map(\.rawValue)) }
    }

    public init(
        courses: [Course],
        activeCourseId: String?,
        lectures: [Lecture],
        activeLectureId: String?,
        blocks: [NoteBlock],
        revision: UInt64,
        qaTurns: [QaTurn],
        refinement: RefinementStatus,
        searchQuery: String? = nil,
        searchHits: [SearchHit]? = nil
    ) {
        self.courses = courses
        self.activeCourseId = activeCourseId
        self.lectures = lectures
        self.activeLectureId = activeLectureId
        self.blocks = blocks
        self.revision = revision
        self.qaTurns = qaTurns
        self.refinement = refinement
        self.searchQuery = searchQuery
        self.searchHits = searchHits
    }

    public init(from decoder: any Decoder) throws {
        try rejectUnknownKeys(in: decoder, allowed: CodingKeys.allKeyNames, context: "DocumentProjection")
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.courses = try c.decode([Course].self, forKey: .courses)
        self.activeCourseId = try decodeRequiredNullable(String.self, from: c, forKey: .activeCourseId)
        self.lectures = try c.decode([Lecture].self, forKey: .lectures)
        self.activeLectureId = try decodeRequiredNullable(String.self, from: c, forKey: .activeLectureId)
        self.blocks = try c.decode([NoteBlock].self, forKey: .blocks)
        self.revision = try c.decode(UInt64.self, forKey: .revision)
        self.qaTurns = try c.decode([QaTurn].self, forKey: .qaTurns)
        self.refinement = try c.decode(RefinementStatus.self, forKey: .refinement)
        self.searchQuery = try decodeOptionalNonNull(String.self, from: c, forKey: .searchQuery)
        self.searchHits = try decodeOptionalNonNull([SearchHit].self, from: c, forKey: .searchHits)
        try validate()
    }

    public func encode(to encoder: any Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(courses, forKey: .courses)
        try c.encode(activeCourseId, forKey: .activeCourseId)
        try c.encode(lectures, forKey: .lectures)
        try c.encode(activeLectureId, forKey: .activeLectureId)
        try c.encode(blocks, forKey: .blocks)
        try c.encode(revision, forKey: .revision)
        try c.encode(qaTurns, forKey: .qaTurns)
        try c.encode(refinement, forKey: .refinement)
        if let searchQuery {
            try c.encode(searchQuery, forKey: .searchQuery)
        }
        if let searchHits {
            try c.encode(searchHits, forKey: .searchHits)
        }
    }

    public func validate() throws {
        for course in courses { try course.validate() }
        for lecture in lectures { try lecture.validate() }
        for block in blocks { try block.validate() }
        for turn in qaTurns { try turn.validate() }
        try refinement.validate()
        if let searchHits {
            for hit in searchHits { try hit.validate() }
        }
    }
}

public struct NotebookDeltaPatch: Sendable, Equatable, Codable {
    public let lectureId: String?
    public let revision: UInt64?
    public let mutations: [BlockDelta]?
    public let courses: [Course]?
    public let activeCourseId: NullablePatch<String>
    public let lectures: [Lecture]?
    public let activeLectureId: NullablePatch<String>
    public let qaTurns: [QaTurn]?
    public let refinement: RefinementStatus?
    public let searchQuery: String?
    public let searchHits: [SearchHit]?

    private enum CodingKeys: String, CodingKey, CaseIterable {
        case lectureId, revision, mutations, courses, activeCourseId
        case lectures, activeLectureId, qaTurns, refinement, searchQuery, searchHits
        static var allKeyNames: Set<String> { Set(allCases.map(\.rawValue)) }
    }

    public init(
        lectureId: String? = nil,
        revision: UInt64? = nil,
        mutations: [BlockDelta]? = nil,
        courses: [Course]? = nil,
        activeCourseId: NullablePatch<String> = .omitted,
        lectures: [Lecture]? = nil,
        activeLectureId: NullablePatch<String> = .omitted,
        qaTurns: [QaTurn]? = nil,
        refinement: RefinementStatus? = nil,
        searchQuery: String? = nil,
        searchHits: [SearchHit]? = nil
    ) {
        self.lectureId = lectureId
        self.revision = revision
        self.mutations = mutations
        self.courses = courses
        self.activeCourseId = activeCourseId
        self.lectures = lectures
        self.activeLectureId = activeLectureId
        self.qaTurns = qaTurns
        self.refinement = refinement
        self.searchQuery = searchQuery
        self.searchHits = searchHits
    }

    public init(from decoder: any Decoder) throws {
        try rejectUnknownKeys(in: decoder, allowed: CodingKeys.allKeyNames, context: "NotebookDeltaPatch")
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.lectureId = try decodeOptionalNonNull(String.self, from: c, forKey: .lectureId)
        self.revision = try decodeOptionalNonNull(UInt64.self, from: c, forKey: .revision)
        self.mutations = try decodeOptionalNonNull([BlockDelta].self, from: c, forKey: .mutations)
        self.courses = try decodeOptionalNonNull([Course].self, from: c, forKey: .courses)
        self.activeCourseId = try decodeNullablePatch(String.self, from: c, forKey: .activeCourseId)
        self.lectures = try decodeOptionalNonNull([Lecture].self, from: c, forKey: .lectures)
        self.activeLectureId = try decodeNullablePatch(String.self, from: c, forKey: .activeLectureId)
        self.qaTurns = try decodeOptionalNonNull([QaTurn].self, from: c, forKey: .qaTurns)
        self.refinement = try decodeOptionalNonNull(RefinementStatus.self, from: c, forKey: .refinement)
        self.searchQuery = try decodeOptionalNonNull(String.self, from: c, forKey: .searchQuery)
        self.searchHits = try decodeOptionalNonNull([SearchHit].self, from: c, forKey: .searchHits)
        try validate()
    }

    public func encode(to encoder: any Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        if let lectureId { try c.encode(lectureId, forKey: .lectureId) }
        if let revision { try c.encode(revision, forKey: .revision) }
        if let mutations { try c.encode(mutations, forKey: .mutations) }
        if let courses { try c.encode(courses, forKey: .courses) }
        try encodeNullablePatch(activeCourseId, to: &c, forKey: .activeCourseId)
        if let lectures { try c.encode(lectures, forKey: .lectures) }
        try encodeNullablePatch(activeLectureId, to: &c, forKey: .activeLectureId)
        if let qaTurns { try c.encode(qaTurns, forKey: .qaTurns) }
        if let refinement { try c.encode(refinement, forKey: .refinement) }
        if let searchQuery { try c.encode(searchQuery, forKey: .searchQuery) }
        if let searchHits { try c.encode(searchHits, forKey: .searchHits) }
    }

    public func validate() throws {
        if let lectureId { try ensureNonBlank("notebookDelta.lectureId", lectureId) }
        if let mutations { for m in mutations { try m.validate() } }
        if let courses { for course in courses { try course.validate() } }
        if let lectures { for lecture in lectures { try lecture.validate() } }
        if let qaTurns { for turn in qaTurns { try turn.validate() } }
        if let refinement { try refinement.validate() }
        if let searchHits { for hit in searchHits { try hit.validate() } }
    }
}

// ============================================================================
// Capture Domain Types
// ============================================================================

public enum CaptureState: String, Sendable, Equatable, Hashable, Codable {
    case idle = "IDLE"
    case recording = "RECORDING"
    case paused = "PAUSED"
    case finalizing = "FINALIZING"
}

public enum PermissionKind: String, Sendable, Equatable, Hashable, Codable {
    case microphone
    case notifications
    case battery
    case all
}

public struct PermissionStatus: Sendable, Equatable, Codable {
    public var microphoneGranted: Bool
    public var notificationsGranted: Bool
    public var batteryUnrestricted: Bool

    private enum CodingKeys: String, CodingKey, CaseIterable {
        case microphoneGranted, notificationsGranted, batteryUnrestricted
        static var allKeyNames: Set<String> { Set(allCases.map(\.rawValue)) }
    }

    public init(
        microphoneGranted: Bool = true,
        notificationsGranted: Bool = true,
        batteryUnrestricted: Bool = true
    ) {
        self.microphoneGranted = microphoneGranted
        self.notificationsGranted = notificationsGranted
        self.batteryUnrestricted = batteryUnrestricted
    }

    public init(from decoder: any Decoder) throws {
        try rejectUnknownKeys(in: decoder, allowed: CodingKeys.allKeyNames, context: "PermissionStatus")
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.microphoneGranted = try c.decode(Bool.self, forKey: .microphoneGranted)
        self.notificationsGranted = try c.decode(Bool.self, forKey: .notificationsGranted)
        self.batteryUnrestricted = try c.decode(Bool.self, forKey: .batteryUnrestricted)
    }
}

public enum CaptureSourceKind: String, Sendable, Equatable, Hashable, Codable {
    case mic
    case meeting
    case system
    case app
}

public struct CaptureSourceOption: Sendable, Equatable, Codable {
    public let id: String
    public let label: String
    public let kind: CaptureSourceKind

    private enum CodingKeys: String, CodingKey, CaseIterable {
        case id, label, kind
        static var allKeyNames: Set<String> { Set(allCases.map(\.rawValue)) }
    }

    public init(id: String, label: String, kind: CaptureSourceKind) {
        self.id = id
        self.label = label
        self.kind = kind
    }

    public init(from decoder: any Decoder) throws {
        try rejectUnknownKeys(in: decoder, allowed: CodingKeys.allKeyNames, context: "CaptureSourceOption")
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.id = try c.decode(String.self, forKey: .id)
        self.label = try c.decode(String.self, forKey: .label)
        self.kind = try c.decode(CaptureSourceKind.self, forKey: .kind)
        try validate()
    }

    public func validate() throws {
        try ensureNonBlank("captureSource.id", id)
        try ensureNonBlank("captureSource.label", label)
    }
}

public struct AbnormalTerminationInfo: Sendable, Equatable, Codable {
    public let occurredAtMs: UInt64
    public let lectureId: NullablePatch<String>
    public let reason: String
    public let oemGuidanceAvailable: Bool

    private enum CodingKeys: String, CodingKey, CaseIterable {
        case occurredAtMs, lectureId, reason, oemGuidanceAvailable
        static var allKeyNames: Set<String> { Set(allCases.map(\.rawValue)) }
    }

    public init(
        occurredAtMs: UInt64,
        lectureId: NullablePatch<String> = .omitted,
        reason: String,
        oemGuidanceAvailable: Bool
    ) {
        self.occurredAtMs = occurredAtMs
        self.lectureId = lectureId
        self.reason = reason
        self.oemGuidanceAvailable = oemGuidanceAvailable
    }

    public init(from decoder: any Decoder) throws {
        try rejectUnknownKeys(in: decoder, allowed: CodingKeys.allKeyNames, context: "AbnormalTerminationInfo")
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.occurredAtMs = try decodeNonNegativeMs(from: c, forKey: .occurredAtMs)
        self.lectureId = try decodeNullablePatch(String.self, from: c, forKey: .lectureId)
        self.reason = try c.decode(String.self, forKey: .reason)
        self.oemGuidanceAvailable = try c.decode(Bool.self, forKey: .oemGuidanceAvailable)
        try validate()
    }

    public func encode(to encoder: any Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(occurredAtMs, forKey: .occurredAtMs)
        try encodeNullablePatch(lectureId, to: &c, forKey: .lectureId)
        try c.encode(reason, forKey: .reason)
        try c.encode(oemGuidanceAvailable, forKey: .oemGuidanceAvailable)
    }

    public func validate() throws {
        try ensureNonBlank("abnormalTermination.reason", reason)
    }
}

public struct CaptureProjection: Sendable, Equatable, Codable {
    public let lectureId: String?
    public let captureState: CaptureState
    public let activeSourceId: String
    public let captureSources: [CaptureSourceOption]
    public let pendingChunks: UInt32
    public let isSilenced: Bool
    public let permissions: PermissionStatus
    public let lastAbnormalTermination: NullablePatch<AbnormalTerminationInfo>

    private enum CodingKeys: String, CodingKey, CaseIterable {
        case lectureId, captureState, activeSourceId, captureSources
        case pendingChunks, isSilenced, permissions, lastAbnormalTermination
        static var allKeyNames: Set<String> { Set(allCases.map(\.rawValue)) }
    }

    public init(
        lectureId: String?,
        captureState: CaptureState,
        activeSourceId: String,
        captureSources: [CaptureSourceOption],
        pendingChunks: UInt32,
        isSilenced: Bool,
        permissions: PermissionStatus,
        lastAbnormalTermination: NullablePatch<AbnormalTerminationInfo> = .omitted
    ) {
        self.lectureId = lectureId
        self.captureState = captureState
        self.activeSourceId = activeSourceId
        self.captureSources = captureSources
        self.pendingChunks = pendingChunks
        self.isSilenced = isSilenced
        self.permissions = permissions
        self.lastAbnormalTermination = lastAbnormalTermination
    }

    public init(from decoder: any Decoder) throws {
        try rejectUnknownKeys(in: decoder, allowed: CodingKeys.allKeyNames, context: "CaptureProjection")
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.lectureId = try decodeRequiredNullable(String.self, from: c, forKey: .lectureId)
        self.captureState = try c.decode(CaptureState.self, forKey: .captureState)
        self.activeSourceId = try c.decode(String.self, forKey: .activeSourceId)
        self.captureSources = try c.decode([CaptureSourceOption].self, forKey: .captureSources)
        self.pendingChunks = try c.decode(UInt32.self, forKey: .pendingChunks)
        self.isSilenced = try c.decode(Bool.self, forKey: .isSilenced)
        self.permissions = try c.decode(PermissionStatus.self, forKey: .permissions)
        self.lastAbnormalTermination = try decodeNullablePatch(
            AbnormalTerminationInfo.self,
            from: c,
            forKey: .lastAbnormalTermination
        )
        try validate()
    }

    public func encode(to encoder: any Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(lectureId, forKey: .lectureId)
        try c.encode(captureState, forKey: .captureState)
        try c.encode(activeSourceId, forKey: .activeSourceId)
        try c.encode(captureSources, forKey: .captureSources)
        try c.encode(pendingChunks, forKey: .pendingChunks)
        try c.encode(isSilenced, forKey: .isSilenced)
        try c.encode(permissions, forKey: .permissions)
        try encodeNullablePatch(lastAbnormalTermination, to: &c, forKey: .lastAbnormalTermination)
    }

    public func validate() throws {
        try ensureNonBlank("captureProjection.activeSourceId", activeSourceId)
        for source in captureSources { try source.validate() }
        if case .value(let info) = lastAbnormalTermination {
            try info.validate()
        }
    }
}

public struct CaptureDeltaPatch: Sendable, Equatable, Codable {
    public let lectureId: NullablePatch<String>
    public let captureState: CaptureState?
    public let activeSourceId: String?
    public let captureSources: [CaptureSourceOption]?
    public let pendingChunks: UInt32?
    public let isSilenced: Bool?
    public let permissions: PermissionStatus?
    public let lastAbnormalTermination: NullablePatch<AbnormalTerminationInfo>

    private enum CodingKeys: String, CodingKey, CaseIterable {
        case lectureId, captureState, activeSourceId, captureSources
        case pendingChunks, isSilenced, permissions, lastAbnormalTermination
        static var allKeyNames: Set<String> { Set(allCases.map(\.rawValue)) }
    }

    public init(
        lectureId: NullablePatch<String> = .omitted,
        captureState: CaptureState? = nil,
        activeSourceId: String? = nil,
        captureSources: [CaptureSourceOption]? = nil,
        pendingChunks: UInt32? = nil,
        isSilenced: Bool? = nil,
        permissions: PermissionStatus? = nil,
        lastAbnormalTermination: NullablePatch<AbnormalTerminationInfo> = .omitted
    ) {
        self.lectureId = lectureId
        self.captureState = captureState
        self.activeSourceId = activeSourceId
        self.captureSources = captureSources
        self.pendingChunks = pendingChunks
        self.isSilenced = isSilenced
        self.permissions = permissions
        self.lastAbnormalTermination = lastAbnormalTermination
    }

    public init(from decoder: any Decoder) throws {
        try rejectUnknownKeys(in: decoder, allowed: CodingKeys.allKeyNames, context: "CaptureDeltaPatch")
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.lectureId = try decodeNullablePatch(String.self, from: c, forKey: .lectureId)
        self.captureState = try decodeOptionalNonNull(CaptureState.self, from: c, forKey: .captureState)
        self.activeSourceId = try decodeOptionalNonNull(String.self, from: c, forKey: .activeSourceId)
        self.captureSources = try decodeOptionalNonNull([CaptureSourceOption].self, from: c, forKey: .captureSources)
        self.pendingChunks = try decodeOptionalNonNull(UInt32.self, from: c, forKey: .pendingChunks)
        self.isSilenced = try decodeOptionalNonNull(Bool.self, from: c, forKey: .isSilenced)
        self.permissions = try decodeOptionalNonNull(PermissionStatus.self, from: c, forKey: .permissions)
        self.lastAbnormalTermination = try decodeNullablePatch(
            AbnormalTerminationInfo.self,
            from: c,
            forKey: .lastAbnormalTermination
        )
        try validate()
    }

    public func encode(to encoder: any Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try encodeNullablePatch(lectureId, to: &c, forKey: .lectureId)
        if let captureState { try c.encode(captureState, forKey: .captureState) }
        if let activeSourceId { try c.encode(activeSourceId, forKey: .activeSourceId) }
        if let captureSources { try c.encode(captureSources, forKey: .captureSources) }
        if let pendingChunks { try c.encode(pendingChunks, forKey: .pendingChunks) }
        if let isSilenced { try c.encode(isSilenced, forKey: .isSilenced) }
        if let permissions { try c.encode(permissions, forKey: .permissions) }
        try encodeNullablePatch(lastAbnormalTermination, to: &c, forKey: .lastAbnormalTermination)
    }

    public func validate() throws {
        if let activeSourceId { try ensureNonBlank("captureDelta.activeSourceId", activeSourceId) }
        if let captureSources { for s in captureSources { try s.validate() } }
        if case .value(let info) = lastAbnormalTermination { try info.validate() }
    }
}

public struct CaptureTelemetryPayload: Sendable, Equatable, Codable {
    public let lectureId: String?
    public let captureState: CaptureState
    public let elapsedMs: UInt64
    public let rmsDb: Double
    public let pendingChunks: UInt32
    public let isSilenced: Bool
    public let isSpeechActive: Bool?

    private enum CodingKeys: String, CodingKey, CaseIterable {
        case lectureId, captureState, elapsedMs, rmsDb, pendingChunks, isSilenced, isSpeechActive
        static var allKeyNames: Set<String> { Set(allCases.map(\.rawValue)) }
    }

    public init(
        lectureId: String?,
        captureState: CaptureState,
        elapsedMs: UInt64,
        rmsDb: Double,
        pendingChunks: UInt32,
        isSilenced: Bool,
        isSpeechActive: Bool? = nil
    ) {
        self.lectureId = lectureId
        self.captureState = captureState
        self.elapsedMs = elapsedMs
        self.rmsDb = rmsDb
        self.pendingChunks = pendingChunks
        self.isSilenced = isSilenced
        self.isSpeechActive = isSpeechActive
    }

    public init(from decoder: any Decoder) throws {
        try rejectUnknownKeys(in: decoder, allowed: CodingKeys.allKeyNames, context: "CaptureTelemetryPayload")
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.lectureId = try decodeRequiredNullable(String.self, from: c, forKey: .lectureId)
        self.captureState = try c.decode(CaptureState.self, forKey: .captureState)
        self.elapsedMs = try decodeNonNegativeMs(from: c, forKey: .elapsedMs)
        self.rmsDb = try c.decode(Double.self, forKey: .rmsDb)
        self.pendingChunks = try c.decode(UInt32.self, forKey: .pendingChunks)
        self.isSilenced = try c.decode(Bool.self, forKey: .isSilenced)
        self.isSpeechActive = try decodeOptionalNonNull(Bool.self, from: c, forKey: .isSpeechActive)
        try validate()
    }

    public func encode(to encoder: any Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(lectureId, forKey: .lectureId)
        try c.encode(captureState, forKey: .captureState)
        try c.encode(elapsedMs, forKey: .elapsedMs)
        try c.encode(rmsDb, forKey: .rmsDb)
        try c.encode(pendingChunks, forKey: .pendingChunks)
        try c.encode(isSilenced, forKey: .isSilenced)
        if let isSpeechActive {
            try c.encode(isSpeechActive, forKey: .isSpeechActive)
        }
    }

    public func validate() throws {
        try ensureFinite("captureTelemetry.rmsDb", rmsDb)
    }
}

public enum CaptionSource: String, Sendable, Equatable, Hashable, Codable {
    case liveAudio = "live_audio"
    case meetCaption = "meet_caption"
}

public struct CaptionTelemetryPayload: Sendable, Equatable, Codable {
    public let lectureId: String?
    public let lineId: NullablePatch<String>
    public let speaker: NullablePatch<String>
    public let text: String
    public let timestampMs: UInt64
    public let source: CaptionSource

    private enum CodingKeys: String, CodingKey, CaseIterable {
        case lectureId, lineId, speaker, text, timestampMs, source
        static var allKeyNames: Set<String> { Set(allCases.map(\.rawValue)) }
    }

    public init(
        lectureId: String?,
        lineId: NullablePatch<String> = .omitted,
        speaker: NullablePatch<String> = .omitted,
        text: String,
        timestampMs: UInt64,
        source: CaptionSource
    ) {
        self.lectureId = lectureId
        self.lineId = lineId
        self.speaker = speaker
        self.text = text
        self.timestampMs = timestampMs
        self.source = source
    }

    public init(from decoder: any Decoder) throws {
        try rejectUnknownKeys(in: decoder, allowed: CodingKeys.allKeyNames, context: "CaptionTelemetryPayload")
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.lectureId = try decodeRequiredNullable(String.self, from: c, forKey: .lectureId)
        self.lineId = try decodeNullablePatch(String.self, from: c, forKey: .lineId)
        self.speaker = try decodeNullablePatch(String.self, from: c, forKey: .speaker)
        self.text = try c.decode(String.self, forKey: .text)
        self.timestampMs = try decodeNonNegativeMs(from: c, forKey: .timestampMs)
        self.source = try c.decode(CaptionSource.self, forKey: .source)
    }

    public func encode(to encoder: any Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(lectureId, forKey: .lectureId)
        try encodeNullablePatch(lineId, to: &c, forKey: .lineId)
        try encodeNullablePatch(speaker, to: &c, forKey: .speaker)
        try c.encode(text, forKey: .text)
        try c.encode(timestampMs, forKey: .timestampMs)
        try c.encode(source, forKey: .source)
    }

    public func validate() throws {}
}

// ============================================================================
// Playback Domain Types
// ============================================================================

public struct PlaybackProjection: Sendable, Equatable, Codable {
    public let lectureId: String?
    public let durationMs: UInt64
    public let isPlaying: Bool
    public let speed: Double
    public let available: Bool

    private enum CodingKeys: String, CodingKey, CaseIterable {
        case lectureId, durationMs, isPlaying, speed, available
        static var allKeyNames: Set<String> { Set(allCases.map(\.rawValue)) }
    }

    public init(
        lectureId: String?,
        durationMs: UInt64,
        isPlaying: Bool,
        speed: Double,
        available: Bool
    ) {
        self.lectureId = lectureId
        self.durationMs = durationMs
        self.isPlaying = isPlaying
        self.speed = speed
        self.available = available
    }

    public init(from decoder: any Decoder) throws {
        try rejectUnknownKeys(in: decoder, allowed: CodingKeys.allKeyNames, context: "PlaybackProjection")
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.lectureId = try decodeRequiredNullable(String.self, from: c, forKey: .lectureId)
        self.durationMs = try decodeNonNegativeMs(from: c, forKey: .durationMs)
        self.isPlaying = try c.decode(Bool.self, forKey: .isPlaying)
        self.speed = try c.decode(Double.self, forKey: .speed)
        self.available = try c.decode(Bool.self, forKey: .available)
        try validate()
    }

    public func encode(to encoder: any Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(lectureId, forKey: .lectureId)
        try c.encode(durationMs, forKey: .durationMs)
        try c.encode(isPlaying, forKey: .isPlaying)
        try c.encode(speed, forKey: .speed)
        try c.encode(available, forKey: .available)
    }

    public func validate() throws {
        try ensurePositiveFinite("playbackProjection.speed", speed)
    }
}

public struct PlaybackDeltaPatch: Sendable, Equatable, Codable {
    public let lectureId: NullablePatch<String>
    public let durationMs: UInt64?
    public let isPlaying: Bool?
    public let speed: Double?
    public let available: Bool?

    private enum CodingKeys: String, CodingKey, CaseIterable {
        case lectureId, durationMs, isPlaying, speed, available
        static var allKeyNames: Set<String> { Set(allCases.map(\.rawValue)) }
    }

    public init(
        lectureId: NullablePatch<String> = .omitted,
        durationMs: UInt64? = nil,
        isPlaying: Bool? = nil,
        speed: Double? = nil,
        available: Bool? = nil
    ) {
        self.lectureId = lectureId
        self.durationMs = durationMs
        self.isPlaying = isPlaying
        self.speed = speed
        self.available = available
    }

    public init(from decoder: any Decoder) throws {
        try rejectUnknownKeys(in: decoder, allowed: CodingKeys.allKeyNames, context: "PlaybackDeltaPatch")
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.lectureId = try decodeNullablePatch(String.self, from: c, forKey: .lectureId)
        self.durationMs = try decodeOptionalNonNegativeMs(from: c, forKey: .durationMs)
        self.isPlaying = try decodeOptionalNonNull(Bool.self, from: c, forKey: .isPlaying)
        self.speed = try decodeOptionalNonNull(Double.self, from: c, forKey: .speed)
        self.available = try decodeOptionalNonNull(Bool.self, from: c, forKey: .available)
        try validate()
    }

    public func encode(to encoder: any Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try encodeNullablePatch(lectureId, to: &c, forKey: .lectureId)
        if let durationMs { try c.encode(durationMs, forKey: .durationMs) }
        if let isPlaying { try c.encode(isPlaying, forKey: .isPlaying) }
        if let speed { try c.encode(speed, forKey: .speed) }
        if let available { try c.encode(available, forKey: .available) }
    }

    public func validate() throws {
        if let speed { try ensurePositiveFinite("playbackDelta.speed", speed) }
    }
}

public struct PlaybackTelemetryPayload: Sendable, Equatable, Codable {
    public let lectureId: String?
    public let positionMs: UInt64
    public let durationMs: UInt64
    public let isPlaying: Bool
    public let speed: Double

    private enum CodingKeys: String, CodingKey, CaseIterable {
        case lectureId, positionMs, durationMs, isPlaying, speed
        static var allKeyNames: Set<String> { Set(allCases.map(\.rawValue)) }
    }

    public init(
        lectureId: String?,
        positionMs: UInt64,
        durationMs: UInt64,
        isPlaying: Bool,
        speed: Double
    ) {
        self.lectureId = lectureId
        self.positionMs = positionMs
        self.durationMs = durationMs
        self.isPlaying = isPlaying
        self.speed = speed
    }

    public init(from decoder: any Decoder) throws {
        try rejectUnknownKeys(in: decoder, allowed: CodingKeys.allKeyNames, context: "PlaybackTelemetryPayload")
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.lectureId = try decodeRequiredNullable(String.self, from: c, forKey: .lectureId)
        self.positionMs = try decodeNonNegativeMs(from: c, forKey: .positionMs)
        self.durationMs = try decodeNonNegativeMs(from: c, forKey: .durationMs)
        self.isPlaying = try c.decode(Bool.self, forKey: .isPlaying)
        self.speed = try c.decode(Double.self, forKey: .speed)
        try validate()
    }

    public func encode(to encoder: any Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(lectureId, forKey: .lectureId)
        try c.encode(positionMs, forKey: .positionMs)
        try c.encode(durationMs, forKey: .durationMs)
        try c.encode(isPlaying, forKey: .isPlaying)
        try c.encode(speed, forKey: .speed)
    }

    public func validate() throws {
        try ensurePositiveFinite("playbackTelemetry.speed", speed)
    }
}

// ============================================================================
// Vault & Preferences Domain Types
// ============================================================================

public enum AppTheme: String, Sendable, Equatable, Hashable, Codable {
    case light
    case dark
}

public enum VaultStatus: String, Sendable, Equatable, Hashable, Codable {
    case ok
    case corrupted
}

public enum NoteSummaryStyle: String, Sendable, Equatable, Hashable, Codable {
    case auto
    case study
    case meeting
    case concise
    case custom
}

public enum FinalReviewDepth: String, Sendable, Equatable, Hashable, Codable {
    case thorough
    case standard
    case off
}

public enum CapturePace: String, Sendable, Equatable, Hashable, Codable {
    case balanced
    case fast
}

public struct StudioPreferences: Sendable, Equatable, Codable {
    public let summaryStyle: NoteSummaryStyle
    public let customSummaryPrompt: String
    public let finalReviewDepth: FinalReviewDepth
    public let capturePace: CapturePace
    public let micSensitivity: Int
    public let noiseSuppression: Bool
    public let autoRecordMeetings: Bool
    public let saveLocalAudioBackup: Bool

    public static let defaultValue = StudioPreferences(
        summaryStyle: .auto,
        customSummaryPrompt: "",
        finalReviewDepth: .thorough,
        capturePace: .balanced,
        micSensitivity: 75,
        noiseSuppression: true,
        autoRecordMeetings: true,
        saveLocalAudioBackup: false
    )

    private enum CodingKeys: String, CodingKey, CaseIterable {
        case summaryStyle, customSummaryPrompt, finalReviewDepth, capturePace
        case micSensitivity, noiseSuppression, autoRecordMeetings, saveLocalAudioBackup
        static var allKeyNames: Set<String> { Set(allCases.map(\.rawValue)) }
    }

    public init(
        summaryStyle: NoteSummaryStyle = .auto,
        customSummaryPrompt: String = "",
        finalReviewDepth: FinalReviewDepth = .thorough,
        capturePace: CapturePace = .balanced,
        micSensitivity: Int = 75,
        noiseSuppression: Bool = true,
        autoRecordMeetings: Bool = true,
        saveLocalAudioBackup: Bool = false
    ) {
        self.summaryStyle = summaryStyle
        self.customSummaryPrompt = customSummaryPrompt
        self.finalReviewDepth = finalReviewDepth
        self.capturePace = capturePace
        self.micSensitivity = micSensitivity
        self.noiseSuppression = noiseSuppression
        self.autoRecordMeetings = autoRecordMeetings
        self.saveLocalAudioBackup = saveLocalAudioBackup
    }

    public init(from decoder: any Decoder) throws {
        try rejectUnknownKeys(in: decoder, allowed: CodingKeys.allKeyNames, context: "StudioPreferences")
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.summaryStyle = try c.decode(NoteSummaryStyle.self, forKey: .summaryStyle)
        self.customSummaryPrompt = try c.decode(String.self, forKey: .customSummaryPrompt)
        self.finalReviewDepth = try c.decode(FinalReviewDepth.self, forKey: .finalReviewDepth)
        self.capturePace = try c.decode(CapturePace.self, forKey: .capturePace)
        self.micSensitivity = try c.decode(Int.self, forKey: .micSensitivity)
        self.noiseSuppression = try c.decode(Bool.self, forKey: .noiseSuppression)
        self.autoRecordMeetings = try c.decode(Bool.self, forKey: .autoRecordMeetings)
        self.saveLocalAudioBackup = try c.decode(Bool.self, forKey: .saveLocalAudioBackup)
        try validate()
    }

    public func validate() throws {
        if micSensitivity < HostLinkConstants.minMicSensitivity || micSensitivity > HostLinkConstants.maxMicSensitivity {
            throw HostLinkError.validation(
                "studioPreferences.micSensitivity must be within \(HostLinkConstants.minMicSensitivity)...\(HostLinkConstants.maxMicSensitivity), got \(micSensitivity)"
            )
        }
        if customSummaryPrompt.unicodeScalars.count > HostLinkConstants.maxCustomSummaryPromptChars {
            throw HostLinkError.validation(
                "studioPreferences.customSummaryPrompt must be <= \(HostLinkConstants.maxCustomSummaryPromptChars) chars"
            )
        }
    }

    public func applying(_ patch: StudioPreferencesPatch) throws -> StudioPreferences {
        try patch.validate()
        let next = StudioPreferences(
            summaryStyle: patch.summaryStyle ?? summaryStyle,
            customSummaryPrompt: patch.customSummaryPrompt ?? customSummaryPrompt,
            finalReviewDepth: patch.finalReviewDepth ?? finalReviewDepth,
            capturePace: patch.capturePace ?? capturePace,
            micSensitivity: patch.micSensitivity ?? micSensitivity,
            noiseSuppression: patch.noiseSuppression ?? noiseSuppression,
            autoRecordMeetings: patch.autoRecordMeetings ?? autoRecordMeetings,
            saveLocalAudioBackup: patch.saveLocalAudioBackup ?? saveLocalAudioBackup
        )
        try next.validate()
        return next
    }
}

public struct StudioPreferencesPatch: Sendable, Equatable, Codable {
    public let summaryStyle: NoteSummaryStyle?
    public let customSummaryPrompt: String?
    public let finalReviewDepth: FinalReviewDepth?
    public let capturePace: CapturePace?
    public let micSensitivity: Int?
    public let noiseSuppression: Bool?
    public let autoRecordMeetings: Bool?
    public let saveLocalAudioBackup: Bool?

    private enum CodingKeys: String, CodingKey, CaseIterable {
        case summaryStyle, customSummaryPrompt, finalReviewDepth, capturePace
        case micSensitivity, noiseSuppression, autoRecordMeetings, saveLocalAudioBackup
        static var allKeyNames: Set<String> { Set(allCases.map(\.rawValue)) }
    }

    public init(
        summaryStyle: NoteSummaryStyle? = nil,
        customSummaryPrompt: String? = nil,
        finalReviewDepth: FinalReviewDepth? = nil,
        capturePace: CapturePace? = nil,
        micSensitivity: Int? = nil,
        noiseSuppression: Bool? = nil,
        autoRecordMeetings: Bool? = nil,
        saveLocalAudioBackup: Bool? = nil
    ) {
        self.summaryStyle = summaryStyle
        self.customSummaryPrompt = customSummaryPrompt
        self.finalReviewDepth = finalReviewDepth
        self.capturePace = capturePace
        self.micSensitivity = micSensitivity
        self.noiseSuppression = noiseSuppression
        self.autoRecordMeetings = autoRecordMeetings
        self.saveLocalAudioBackup = saveLocalAudioBackup
    }

    public init(from decoder: any Decoder) throws {
        try rejectUnknownKeys(in: decoder, allowed: CodingKeys.allKeyNames, context: "StudioPreferencesPatch")
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.summaryStyle = try decodeOptionalNonNull(NoteSummaryStyle.self, from: c, forKey: .summaryStyle)
        self.customSummaryPrompt = try decodeOptionalNonNull(String.self, from: c, forKey: .customSummaryPrompt)
        self.finalReviewDepth = try decodeOptionalNonNull(FinalReviewDepth.self, from: c, forKey: .finalReviewDepth)
        self.capturePace = try decodeOptionalNonNull(CapturePace.self, from: c, forKey: .capturePace)
        self.micSensitivity = try decodeOptionalNonNull(Int.self, from: c, forKey: .micSensitivity)
        self.noiseSuppression = try decodeOptionalNonNull(Bool.self, from: c, forKey: .noiseSuppression)
        self.autoRecordMeetings = try decodeOptionalNonNull(Bool.self, from: c, forKey: .autoRecordMeetings)
        self.saveLocalAudioBackup = try decodeOptionalNonNull(Bool.self, from: c, forKey: .saveLocalAudioBackup)
        try validate()
    }

    public func encode(to encoder: any Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        if let summaryStyle { try c.encode(summaryStyle, forKey: .summaryStyle) }
        if let customSummaryPrompt { try c.encode(customSummaryPrompt, forKey: .customSummaryPrompt) }
        if let finalReviewDepth { try c.encode(finalReviewDepth, forKey: .finalReviewDepth) }
        if let capturePace { try c.encode(capturePace, forKey: .capturePace) }
        if let micSensitivity { try c.encode(micSensitivity, forKey: .micSensitivity) }
        if let noiseSuppression { try c.encode(noiseSuppression, forKey: .noiseSuppression) }
        if let autoRecordMeetings { try c.encode(autoRecordMeetings, forKey: .autoRecordMeetings) }
        if let saveLocalAudioBackup { try c.encode(saveLocalAudioBackup, forKey: .saveLocalAudioBackup) }
    }

    public func validate() throws {
        if let micSensitivity,
           micSensitivity < HostLinkConstants.minMicSensitivity || micSensitivity > HostLinkConstants.maxMicSensitivity {
            throw HostLinkError.validation(
                "studioPreferencesPatch.micSensitivity must be within \(HostLinkConstants.minMicSensitivity)...\(HostLinkConstants.maxMicSensitivity), got \(micSensitivity)"
            )
        }
        if let customSummaryPrompt,
           customSummaryPrompt.unicodeScalars.count > HostLinkConstants.maxCustomSummaryPromptChars {
            throw HostLinkError.validation(
                "studioPreferencesPatch.customSummaryPrompt must be <= \(HostLinkConstants.maxCustomSummaryPromptChars) chars"
            )
        }
    }
}

public struct EndpointConfig: Sendable, Equatable, Codable {
    public static let defaultModel = "gemini-flash-lite-latest"

    public let baseUrl: String
    public let liveModel: String
    public let consolidatorModel: String
    public let cfAccessClientId: String
    public let thinkingEffortMode: String
    public let customThinkingEffort: String

    public static let empty = EndpointConfig(
        baseUrl: "",
        liveModel: "",
        consolidatorModel: "",
        cfAccessClientId: ""
    )

    public static let defaultValue = EndpointConfig(
        baseUrl: "",
        liveModel: defaultModel,
        consolidatorModel: defaultModel,
        cfAccessClientId: ""
    )

    private enum CodingKeys: String, CodingKey, CaseIterable {
        case baseUrl, liveModel, consolidatorModel, cfAccessClientId, thinkingEffortMode, customThinkingEffort
        static var allKeyNames: Set<String> { Set(allCases.map(\.rawValue)) }
    }

    public init(
        baseUrl: String = "",
        liveModel: String = "",
        consolidatorModel: String = "",
        cfAccessClientId: String = "",
        thinkingEffortMode: String = "model-default",
        customThinkingEffort: String = ""
    ) {
        self.baseUrl = baseUrl
        self.liveModel = liveModel
        self.consolidatorModel = consolidatorModel
        self.cfAccessClientId = cfAccessClientId
        self.thinkingEffortMode = thinkingEffortMode
        self.customThinkingEffort = customThinkingEffort
    }

    public init(from decoder: any Decoder) throws {
        try rejectUnknownKeys(in: decoder, allowed: CodingKeys.allKeyNames, context: "EndpointConfig")
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.baseUrl = try c.decode(String.self, forKey: .baseUrl)
        self.liveModel = try c.decode(String.self, forKey: .liveModel)
        self.consolidatorModel = try c.decode(String.self, forKey: .consolidatorModel)
        self.cfAccessClientId = try c.decode(String.self, forKey: .cfAccessClientId)
        self.thinkingEffortMode = try decodeOptionalNonNull(String.self, from: c, forKey: .thinkingEffortMode) ?? "model-default"
        self.customThinkingEffort = try decodeOptionalNonNull(String.self, from: c, forKey: .customThinkingEffort) ?? ""
        guard Self.validThinkingModes.contains(thinkingEffortMode), customThinkingEffort.unicodeScalars.count <= 48 else {
            throw DecodingError.dataCorruptedError(forKey: .thinkingEffortMode, in: c, debugDescription: "Invalid thinking effort")
        }
    }

    public func applying(_ patch: EndpointConfigPatch) -> EndpointConfig {
        EndpointConfig(
            baseUrl: patch.baseUrl ?? baseUrl,
            liveModel: patch.liveModel ?? liveModel,
            consolidatorModel: patch.consolidatorModel ?? consolidatorModel,
            cfAccessClientId: patch.cfAccessClientId ?? cfAccessClientId,
            thinkingEffortMode: patch.thinkingEffortMode ?? thinkingEffortMode,
            customThinkingEffort: patch.customThinkingEffort ?? customThinkingEffort
        )
    }

    public static let validThinkingModes: Set<String> = ["model-default", "low", "medium", "high", "custom"]
}

public struct EndpointConfigPatch: Sendable, Equatable, Codable {
    public let baseUrl: String?
    public let liveModel: String?
    public let consolidatorModel: String?
    public let cfAccessClientId: String?
    public let thinkingEffortMode: String?
    public let customThinkingEffort: String?

    private enum CodingKeys: String, CodingKey, CaseIterable {
        case baseUrl, liveModel, consolidatorModel, cfAccessClientId, thinkingEffortMode, customThinkingEffort
        static var allKeyNames: Set<String> { Set(allCases.map(\.rawValue)) }
    }

    public init(
        baseUrl: String? = nil,
        liveModel: String? = nil,
        consolidatorModel: String? = nil,
        cfAccessClientId: String? = nil,
        thinkingEffortMode: String? = nil,
        customThinkingEffort: String? = nil
    ) {
        self.baseUrl = baseUrl
        self.liveModel = liveModel
        self.consolidatorModel = consolidatorModel
        self.cfAccessClientId = cfAccessClientId
        self.thinkingEffortMode = thinkingEffortMode
        self.customThinkingEffort = customThinkingEffort
    }

    public init(from decoder: any Decoder) throws {
        try rejectUnknownKeys(in: decoder, allowed: CodingKeys.allKeyNames, context: "EndpointConfigPatch")
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.baseUrl = try decodeOptionalNonNull(String.self, from: c, forKey: .baseUrl)
        self.liveModel = try decodeOptionalNonNull(String.self, from: c, forKey: .liveModel)
        self.consolidatorModel = try decodeOptionalNonNull(String.self, from: c, forKey: .consolidatorModel)
        self.cfAccessClientId = try decodeOptionalNonNull(String.self, from: c, forKey: .cfAccessClientId)
        self.thinkingEffortMode = try decodeOptionalNonNull(String.self, from: c, forKey: .thinkingEffortMode)
        self.customThinkingEffort = try decodeOptionalNonNull(String.self, from: c, forKey: .customThinkingEffort)
        guard thinkingEffortMode.map({ EndpointConfig.validThinkingModes.contains($0) }) ?? true,
              customThinkingEffort.map({ $0.unicodeScalars.count <= 48 }) ?? true else {
            throw DecodingError.dataCorruptedError(forKey: .thinkingEffortMode, in: c, debugDescription: "Invalid thinking effort")
        }
    }

    public func encode(to encoder: any Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        if let baseUrl { try c.encode(baseUrl, forKey: .baseUrl) }
        if let liveModel { try c.encode(liveModel, forKey: .liveModel) }
        if let consolidatorModel { try c.encode(consolidatorModel, forKey: .consolidatorModel) }
        if let cfAccessClientId { try c.encode(cfAccessClientId, forKey: .cfAccessClientId) }
        if let thinkingEffortMode { try c.encode(thinkingEffortMode, forKey: .thinkingEffortMode) }
        if let customThinkingEffort { try c.encode(customThinkingEffort, forKey: .customThinkingEffort) }
    }
}

/// Tri-state write-only secret patch:
/// - `.preserve` (omitted in JSON): keep vaulted value untouched
/// - `.clear` (`null` in JSON): delete only this secret key
/// - `.overwrite(String)` (non-empty string in JSON): replace stored secret
///
/// Redacts raw secrets in both `description` and `debugDescription`.
public enum SecretPatch: Sendable, Equatable, CustomStringConvertible, CustomDebugStringConvertible {
    case preserve
    case clear
    case overwrite(String)

    public var isPreserve: Bool {
        if case .preserve = self { return true }
        return false
    }

    public func validate(field: String) throws {
        if case .overwrite(let secret) = self {
            try ensureNonBlank(field, secret)
        }
    }

    public var description: String {
        switch self {
        case .preserve:
            return "SecretPatch.preserve"
        case .clear:
            return "SecretPatch.clear"
        case .overwrite:
            return "SecretPatch.overwrite([REDACTED])"
        }
    }

    public var debugDescription: String {
        description
    }
}

public struct WriteOnlySecrets: Sendable, Equatable, Codable, CustomStringConvertible, CustomDebugStringConvertible {
    public let apiKey: SecretPatch
    public let cfAccessClientSecret: SecretPatch

    private enum CodingKeys: String, CodingKey, CaseIterable {
        case apiKey
        case cfAccessClientSecret
        static var allKeyNames: Set<String> { Set(allCases.map(\.rawValue)) }
    }

    public init(
        apiKey: SecretPatch = .preserve,
        cfAccessClientSecret: SecretPatch = .preserve
    ) {
        self.apiKey = apiKey
        self.cfAccessClientSecret = cfAccessClientSecret
    }

    public var hasAnyEdit: Bool {
        !apiKey.isPreserve || !cfAccessClientSecret.isPreserve
    }

    public init(from decoder: any Decoder) throws {
        try rejectUnknownKeys(in: decoder, allowed: CodingKeys.allKeyNames, context: "WriteOnlySecrets")
        let c = try decoder.container(keyedBy: CodingKeys.self)

        func decodeSecret(_ key: CodingKeys) throws -> SecretPatch {
            guard c.contains(key) else { return .preserve }
            if try c.decodeNil(forKey: key) { return .clear }
            let val = try c.decode(String.self, forKey: key)
            try ensureNonBlank("writeOnlySecrets.\(key.rawValue)", val)
            return .overwrite(val)
        }

        self.apiKey = try decodeSecret(.apiKey)
        self.cfAccessClientSecret = try decodeSecret(.cfAccessClientSecret)
        try validate()
    }

    public func encode(to encoder: any Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        switch apiKey {
        case .preserve: break
        case .clear: try c.encodeNil(forKey: .apiKey)
        case .overwrite(let val): try c.encode(val, forKey: .apiKey)
        }
        switch cfAccessClientSecret {
        case .preserve: break
        case .clear: try c.encodeNil(forKey: .cfAccessClientSecret)
        case .overwrite(let val): try c.encode(val, forKey: .cfAccessClientSecret)
        }
    }

    public func validate() throws {
        try apiKey.validate(field: "writeOnlySecrets.apiKey")
        try cfAccessClientSecret.validate(field: "writeOnlySecrets.cfAccessClientSecret")
    }

    public var description: String {
        "WriteOnlySecrets(apiKey: \(apiKey), cfAccessClientSecret: \(cfAccessClientSecret))"
    }

    public var debugDescription: String {
        description
    }
}

public struct HostCapabilities: Sendable, Equatable, Codable {
    public let cloudSync: Bool
    public let byokMode: Bool
    public let assistantAvailable: Bool

    public static let defaultValue = HostCapabilities(
        cloudSync: false,
        byokMode: true,
        assistantAvailable: false
    )

    private enum CodingKeys: String, CodingKey, CaseIterable {
        case cloudSync, byokMode, assistantAvailable
        static var allKeyNames: Set<String> { Set(allCases.map(\.rawValue)) }
    }

    public init(cloudSync: Bool = false, byokMode: Bool = true, assistantAvailable: Bool = false) {
        self.cloudSync = cloudSync
        self.byokMode = byokMode
        self.assistantAvailable = assistantAvailable
    }

    public init(from decoder: any Decoder) throws {
        try rejectUnknownKeys(in: decoder, allowed: CodingKeys.allKeyNames, context: "HostCapabilities")
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.cloudSync = try c.decode(Bool.self, forKey: .cloudSync)
        self.byokMode = try c.decode(Bool.self, forKey: .byokMode)
        self.assistantAvailable = try c.decode(Bool.self, forKey: .assistantAvailable)
    }
}

/// Redacted vault projection emitted to WebView: boolean presence flags only, zero raw secrets.
public struct VaultProjection: Sendable, Equatable, Codable {
    public let theme: AppTheme
    public let endpoint: EndpointConfig
    public let hasApiKey: Bool
    public let hasCfAccess: Bool
    public let vaultStatus: VaultStatus
    public let preferences: StudioPreferences
    public let capabilities: HostCapabilities

    private enum CodingKeys: String, CodingKey, CaseIterable {
        case theme, endpoint, hasApiKey, hasCfAccess, vaultStatus, preferences, capabilities
        static var allKeyNames: Set<String> { Set(allCases.map(\.rawValue)) }
    }

    public init(
        theme: AppTheme,
        endpoint: EndpointConfig,
        hasApiKey: Bool,
        hasCfAccess: Bool,
        vaultStatus: VaultStatus,
        preferences: StudioPreferences,
        capabilities: HostCapabilities
    ) {
        self.theme = theme
        self.endpoint = endpoint
        self.hasApiKey = hasApiKey
        self.hasCfAccess = hasCfAccess
        self.vaultStatus = vaultStatus
        self.preferences = preferences
        self.capabilities = capabilities
    }

    public init(from decoder: any Decoder) throws {
        try rejectUnknownKeys(in: decoder, allowed: CodingKeys.allKeyNames, context: "VaultProjection")
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.theme = try c.decode(AppTheme.self, forKey: .theme)
        self.endpoint = try c.decode(EndpointConfig.self, forKey: .endpoint)
        self.hasApiKey = try c.decode(Bool.self, forKey: .hasApiKey)
        self.hasCfAccess = try c.decode(Bool.self, forKey: .hasCfAccess)
        self.vaultStatus = try c.decode(VaultStatus.self, forKey: .vaultStatus)
        self.preferences = try c.decode(StudioPreferences.self, forKey: .preferences)
        self.capabilities = try c.decode(HostCapabilities.self, forKey: .capabilities)
        try validate()
    }

    public func validate() throws {
        try preferences.validate()
    }
}

public struct VaultDeltaPatch: Sendable, Equatable, Codable {
    public let theme: AppTheme?
    public let endpoint: EndpointConfig?
    public let hasApiKey: Bool?
    public let hasCfAccess: Bool?
    public let vaultStatus: VaultStatus?
    public let preferences: StudioPreferences?
    public let capabilities: HostCapabilities?

    private enum CodingKeys: String, CodingKey, CaseIterable {
        case theme, endpoint, hasApiKey, hasCfAccess, vaultStatus, preferences, capabilities
        static var allKeyNames: Set<String> { Set(allCases.map(\.rawValue)) }
    }

    public init(
        theme: AppTheme? = nil,
        endpoint: EndpointConfig? = nil,
        hasApiKey: Bool? = nil,
        hasCfAccess: Bool? = nil,
        vaultStatus: VaultStatus? = nil,
        preferences: StudioPreferences? = nil,
        capabilities: HostCapabilities? = nil
    ) {
        self.theme = theme
        self.endpoint = endpoint
        self.hasApiKey = hasApiKey
        self.hasCfAccess = hasCfAccess
        self.vaultStatus = vaultStatus
        self.preferences = preferences
        self.capabilities = capabilities
    }

    public init(from decoder: any Decoder) throws {
        try rejectUnknownKeys(in: decoder, allowed: CodingKeys.allKeyNames, context: "VaultDeltaPatch")
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.theme = try decodeOptionalNonNull(AppTheme.self, from: c, forKey: .theme)
        self.endpoint = try decodeOptionalNonNull(EndpointConfig.self, from: c, forKey: .endpoint)
        self.hasApiKey = try decodeOptionalNonNull(Bool.self, from: c, forKey: .hasApiKey)
        self.hasCfAccess = try decodeOptionalNonNull(Bool.self, from: c, forKey: .hasCfAccess)
        self.vaultStatus = try decodeOptionalNonNull(VaultStatus.self, from: c, forKey: .vaultStatus)
        self.preferences = try decodeOptionalNonNull(StudioPreferences.self, from: c, forKey: .preferences)
        self.capabilities = try decodeOptionalNonNull(HostCapabilities.self, from: c, forKey: .capabilities)
        try validate()
    }

    public func encode(to encoder: any Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        if let theme { try c.encode(theme, forKey: .theme) }
        if let endpoint { try c.encode(endpoint, forKey: .endpoint) }
        if let hasApiKey { try c.encode(hasApiKey, forKey: .hasApiKey) }
        if let hasCfAccess { try c.encode(hasCfAccess, forKey: .hasCfAccess) }
        if let vaultStatus { try c.encode(vaultStatus, forKey: .vaultStatus) }
        if let preferences { try c.encode(preferences, forKey: .preferences) }
        if let capabilities { try c.encode(capabilities, forKey: .capabilities) }
    }

    public func validate() throws {
        if let preferences { try preferences.validate() }
    }
}

public struct EndpointHealthResult: Sendable, Equatable, Codable {
    public let ok: Bool
    public let latencyMs: UInt64
    public let model: String
    public let error: NullablePatch<String>

    private enum CodingKeys: String, CodingKey, CaseIterable {
        case ok, latencyMs, model, error
        static var allKeyNames: Set<String> { Set(allCases.map(\.rawValue)) }
    }

    public init(
        ok: Bool,
        latencyMs: UInt64,
        model: String,
        error: NullablePatch<String> = .omitted
    ) {
        self.ok = ok
        self.latencyMs = latencyMs
        self.model = model
        self.error = error
    }

    public init(from decoder: any Decoder) throws {
        try rejectUnknownKeys(in: decoder, allowed: CodingKeys.allKeyNames, context: "EndpointHealthResult")
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.ok = try c.decode(Bool.self, forKey: .ok)
        self.latencyMs = try decodeNonNegativeMs(from: c, forKey: .latencyMs)
        self.model = try c.decode(String.self, forKey: .model)
        self.error = try decodeNullablePatch(String.self, from: c, forKey: .error)
    }

    public func encode(to encoder: any Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(ok, forKey: .ok)
        try c.encode(latencyMs, forKey: .latencyMs)
        try c.encode(model, forKey: .model)
        try encodeNullablePatch(error, to: &c, forKey: .error)
    }
}

// ============================================================================
// Intent Request Payloads
// ============================================================================

public struct NotebookReadyPayload: Sendable, Equatable, Codable {
    public let anchorBlockId: NullablePatch<String>

    private enum CodingKeys: String, CodingKey, CaseIterable {
        case anchorBlockId
        static var allKeyNames: Set<String> { Set(allCases.map(\.rawValue)) }
    }

    public init(anchorBlockId: NullablePatch<String> = .omitted) {
        self.anchorBlockId = anchorBlockId
    }

    public init(from decoder: any Decoder) throws {
        try rejectUnknownKeys(in: decoder, allowed: CodingKeys.allKeyNames, context: "NotebookReadyPayload")
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.anchorBlockId = try decodeNullablePatch(String.self, from: c, forKey: .anchorBlockId)
    }

    public func encode(to encoder: any Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try encodeNullablePatch(anchorBlockId, to: &c, forKey: .anchorBlockId)
    }
}

public struct CourseIdPayload: Sendable, Equatable, Codable {
    public let courseId: String

    private enum CodingKeys: String, CodingKey, CaseIterable {
        case courseId
        static var allKeyNames: Set<String> { Set(allCases.map(\.rawValue)) }
    }

    public init(courseId: String) { self.courseId = courseId }

    public init(from decoder: any Decoder) throws {
        try rejectUnknownKeys(in: decoder, allowed: CodingKeys.allKeyNames, context: "CourseIdPayload")
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.courseId = try c.decode(String.self, forKey: .courseId)
    }
}

public struct SaveCoursePayload: Sendable, Equatable, Codable {
    public let id: NullablePatch<String>
    public let title: String
    public let colorHex: String
    public let glossaryHint: String?

    private enum CodingKeys: String, CodingKey, CaseIterable {
        case id, title, colorHex, glossaryHint
        static var allKeyNames: Set<String> { Set(allCases.map(\.rawValue)) }
    }

    public init(
        id: NullablePatch<String> = .omitted,
        title: String,
        colorHex: String,
        glossaryHint: String? = nil
    ) {
        self.id = id
        self.title = title
        self.colorHex = colorHex
        self.glossaryHint = glossaryHint
    }

    public init(from decoder: any Decoder) throws {
        try rejectUnknownKeys(in: decoder, allowed: CodingKeys.allKeyNames, context: "SaveCoursePayload")
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.id = try decodeNullablePatch(String.self, from: c, forKey: .id)
        self.title = try c.decode(String.self, forKey: .title)
        self.colorHex = try c.decode(String.self, forKey: .colorHex)
        self.glossaryHint = try decodeOptionalNonNull(String.self, from: c, forKey: .glossaryHint)
    }

    public func encode(to encoder: any Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try encodeNullablePatch(id, to: &c, forKey: .id)
        try c.encode(title, forKey: .title)
        try c.encode(colorHex, forKey: .colorHex)
        if let glossaryHint { try c.encode(glossaryHint, forKey: .glossaryHint) }
    }
}

public struct LectureIdPayload: Sendable, Equatable, Codable {
    public let lectureId: String

    private enum CodingKeys: String, CodingKey, CaseIterable {
        case lectureId
        static var allKeyNames: Set<String> { Set(allCases.map(\.rawValue)) }
    }

    public init(lectureId: String) { self.lectureId = lectureId }

    public init(from decoder: any Decoder) throws {
        try rejectUnknownKeys(in: decoder, allowed: CodingKeys.allKeyNames, context: "LectureIdPayload")
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.lectureId = try c.decode(String.self, forKey: .lectureId)
    }
}

public struct RenameLecturePayload: Sendable, Equatable, Codable {
    public let lectureId: String
    public let title: String

    private enum CodingKeys: String, CodingKey, CaseIterable {
        case lectureId
        case title
        static var allKeyNames: Set<String> { Set(allCases.map(\.rawValue)) }
    }

    public init(lectureId: String, title: String) {
        self.lectureId = lectureId
        self.title = title
    }

    public init(from decoder: any Decoder) throws {
        try rejectUnknownKeys(in: decoder, allowed: CodingKeys.allKeyNames, context: "RenameLecturePayload")
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.lectureId = try c.decode(String.self, forKey: .lectureId)
        self.title = try c.decode(String.self, forKey: .title)
    }
}

public struct EditBlockPayload: Sendable, Equatable, Codable {
    public let lectureId: String
    public let blockId: String
    public let type: NullablePatch<BlockType>
    public let contentMd: String
    public let codeLang: NullablePatch<String>

    private enum CodingKeys: String, CodingKey, CaseIterable {
        case lectureId, blockId, type, contentMd, codeLang
        static var allKeyNames: Set<String> { Set(allCases.map(\.rawValue)) }
    }

    public init(
        lectureId: String,
        blockId: String,
        type: NullablePatch<BlockType> = .omitted,
        contentMd: String,
        codeLang: NullablePatch<String> = .omitted
    ) {
        self.lectureId = lectureId
        self.blockId = blockId
        self.type = type
        self.contentMd = contentMd
        self.codeLang = codeLang
    }

    public init(from decoder: any Decoder) throws {
        try rejectUnknownKeys(in: decoder, allowed: CodingKeys.allKeyNames, context: "EditBlockPayload")
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.lectureId = try c.decode(String.self, forKey: .lectureId)
        self.blockId = try c.decode(String.self, forKey: .blockId)
        self.type = try decodeNullablePatch(BlockType.self, from: c, forKey: .type)
        self.contentMd = try c.decode(String.self, forKey: .contentMd)
        self.codeLang = try decodeNullablePatch(String.self, from: c, forKey: .codeLang)
    }

    public func encode(to encoder: any Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(lectureId, forKey: .lectureId)
        try c.encode(blockId, forKey: .blockId)
        try encodeNullablePatch(type, to: &c, forKey: .type)
        try c.encode(contentMd, forKey: .contentMd)
        try encodeNullablePatch(codeLang, to: &c, forKey: .codeLang)
    }
}

public struct CreateBlockPayload: Sendable, Equatable, Codable {
    public let lectureId: String
    public let afterBlockId: NullablePatch<String>
    public let type: BlockType
    public let contentMd: String
    public let codeLang: NullablePatch<String>
    public let calloutKind: NullablePatch<CalloutKind>

    private enum CodingKeys: String, CodingKey, CaseIterable {
        case lectureId, afterBlockId, type, contentMd, codeLang, calloutKind
        static var allKeyNames: Set<String> { Set(allCases.map(\.rawValue)) }
    }

    public init(
        lectureId: String,
        afterBlockId: NullablePatch<String> = .omitted,
        type: BlockType,
        contentMd: String,
        codeLang: NullablePatch<String> = .omitted,
        calloutKind: NullablePatch<CalloutKind> = .omitted
    ) {
        self.lectureId = lectureId
        self.afterBlockId = afterBlockId
        self.type = type
        self.contentMd = contentMd
        self.codeLang = codeLang
        self.calloutKind = calloutKind
    }

    public init(from decoder: any Decoder) throws {
        try rejectUnknownKeys(in: decoder, allowed: CodingKeys.allKeyNames, context: "CreateBlockPayload")
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.lectureId = try c.decode(String.self, forKey: .lectureId)
        self.afterBlockId = try decodeNullablePatch(String.self, from: c, forKey: .afterBlockId)
        self.type = try c.decode(BlockType.self, forKey: .type)
        self.contentMd = try c.decode(String.self, forKey: .contentMd)
        self.codeLang = try decodeNullablePatch(String.self, from: c, forKey: .codeLang)
        self.calloutKind = try decodeNullablePatch(CalloutKind.self, from: c, forKey: .calloutKind)
    }

    public func encode(to encoder: any Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(lectureId, forKey: .lectureId)
        try encodeNullablePatch(afterBlockId, to: &c, forKey: .afterBlockId)
        try c.encode(type, forKey: .type)
        try c.encode(contentMd, forKey: .contentMd)
        try encodeNullablePatch(codeLang, to: &c, forKey: .codeLang)
        try encodeNullablePatch(calloutKind, to: &c, forKey: .calloutKind)
    }
}

public struct DeleteBlockPayload: Sendable, Equatable, Codable {
    public let lectureId: String
    public let blockId: String

    private enum CodingKeys: String, CodingKey, CaseIterable {
        case lectureId, blockId
        static var allKeyNames: Set<String> { Set(allCases.map(\.rawValue)) }
    }

    public init(lectureId: String, blockId: String) {
        self.lectureId = lectureId
        self.blockId = blockId
    }

    public init(from decoder: any Decoder) throws {
        try rejectUnknownKeys(in: decoder, allowed: CodingKeys.allKeyNames, context: "DeleteBlockPayload")
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.lectureId = try c.decode(String.self, forKey: .lectureId)
        self.blockId = try c.decode(String.self, forKey: .blockId)
    }
}

public struct SearchPayload: Sendable, Equatable, Codable {
    public let query: String

    private enum CodingKeys: String, CodingKey, CaseIterable {
        case query
        static var allKeyNames: Set<String> { Set(allCases.map(\.rawValue)) }
    }

    public init(query: String) { self.query = query }

    public init(from decoder: any Decoder) throws {
        try rejectUnknownKeys(in: decoder, allowed: CodingKeys.allKeyNames, context: "SearchPayload")
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.query = try c.decode(String.self, forKey: .query)
    }
}

public struct SearchTasksPayload: Sendable, Equatable, Codable {
    public init() {}

    public init(from decoder: any Decoder) throws {
        try rejectUnknownKeys(in: decoder, allowed: [], context: "SearchTasksPayload")
    }

    public func encode(to encoder: any Encoder) throws {
        _ = encoder.container(keyedBy: AnyCodingKey.self)
    }
}

public struct ExportMarkdownPayload: Sendable, Equatable, Codable {
    public let lectureId: String
    public let mode: ExportMode

    private enum CodingKeys: String, CodingKey, CaseIterable {
        case lectureId, mode
        static var allKeyNames: Set<String> { Set(allCases.map(\.rawValue)) }
    }

    public init(lectureId: String, mode: ExportMode) {
        self.lectureId = lectureId
        self.mode = mode
    }

    public init(from decoder: any Decoder) throws {
        try rejectUnknownKeys(in: decoder, allowed: CodingKeys.allKeyNames, context: "ExportMarkdownPayload")
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.lectureId = try c.decode(String.self, forKey: .lectureId)
        self.mode = try c.decode(ExportMode.self, forKey: .mode)
    }
}

public struct SaveAnchorPayload: Sendable, Equatable, Codable {
    public let lectureId: String
    public let blockId: String?

    private enum CodingKeys: String, CodingKey, CaseIterable {
        case lectureId, blockId
        static var allKeyNames: Set<String> { Set(allCases.map(\.rawValue)) }
    }

    public init(lectureId: String, blockId: String?) {
        self.lectureId = lectureId
        self.blockId = blockId
    }

    public init(from decoder: any Decoder) throws {
        try rejectUnknownKeys(in: decoder, allowed: CodingKeys.allKeyNames, context: "SaveAnchorPayload")
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.lectureId = try c.decode(String.self, forKey: .lectureId)
        self.blockId = try decodeRequiredNullable(String.self, from: c, forKey: .blockId)
    }

    public func encode(to encoder: any Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(lectureId, forKey: .lectureId)
        try c.encode(blockId, forKey: .blockId)
    }
}

public struct CaptureStartPayload: Sendable, Equatable, Codable {
    public let courseId: String
    public let title: NullablePatch<String>
    public let sourceId: NullablePatch<String>

    private enum CodingKeys: String, CodingKey, CaseIterable {
        case courseId, title, sourceId
        static var allKeyNames: Set<String> { Set(allCases.map(\.rawValue)) }
    }

    public init(
        courseId: String,
        title: NullablePatch<String> = .omitted,
        sourceId: NullablePatch<String> = .omitted
    ) {
        self.courseId = courseId
        self.title = title
        self.sourceId = sourceId
    }

    public init(from decoder: any Decoder) throws {
        try rejectUnknownKeys(in: decoder, allowed: CodingKeys.allKeyNames, context: "CaptureStartPayload")
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.courseId = try c.decode(String.self, forKey: .courseId)
        self.title = try decodeNullablePatch(String.self, from: c, forKey: .title)
        self.sourceId = try decodeNullablePatch(String.self, from: c, forKey: .sourceId)
    }

    public func encode(to encoder: any Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(courseId, forKey: .courseId)
        try encodeNullablePatch(title, to: &c, forKey: .title)
        try encodeNullablePatch(sourceId, to: &c, forKey: .sourceId)
    }
}

public struct CaptureSelectSourcePayload: Sendable, Equatable, Codable {
    public let sourceId: String

    private enum CodingKeys: String, CodingKey, CaseIterable {
        case sourceId
        static var allKeyNames: Set<String> { Set(allCases.map(\.rawValue)) }
    }

    public init(sourceId: String) { self.sourceId = sourceId }

    public init(from decoder: any Decoder) throws {
        try rejectUnknownKeys(in: decoder, allowed: CodingKeys.allKeyNames, context: "CaptureSelectSourcePayload")
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.sourceId = try c.decode(String.self, forKey: .sourceId)
    }
}

public struct CaptureRequestPermissionsPayload: Sendable, Equatable, Codable {
    public let kind: PermissionKind

    private enum CodingKeys: String, CodingKey, CaseIterable {
        case kind
        static var allKeyNames: Set<String> { Set(allCases.map(\.rawValue)) }
    }

    public init(kind: PermissionKind) { self.kind = kind }

    public init(from decoder: any Decoder) throws {
        try rejectUnknownKeys(in: decoder, allowed: CodingKeys.allKeyNames, context: "CaptureRequestPermissionsPayload")
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.kind = try c.decode(PermissionKind.self, forKey: .kind)
    }
}

public struct PlaybackSeekPayload: Sendable, Equatable, Codable {
    public let lectureId: String
    public let positionMs: UInt64

    private enum CodingKeys: String, CodingKey, CaseIterable {
        case lectureId, positionMs
        static var allKeyNames: Set<String> { Set(allCases.map(\.rawValue)) }
    }

    public init(lectureId: String, positionMs: UInt64) {
        self.lectureId = lectureId
        self.positionMs = positionMs
    }

    public init(from decoder: any Decoder) throws {
        try rejectUnknownKeys(in: decoder, allowed: CodingKeys.allKeyNames, context: "PlaybackSeekPayload")
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.lectureId = try c.decode(String.self, forKey: .lectureId)
        self.positionMs = try decodeNonNegativeMs(from: c, forKey: .positionMs)
    }
}

public struct PlaybackTogglePlayPausePayload: Sendable, Equatable, Codable {
    public let lectureId: NullablePatch<String>

    private enum CodingKeys: String, CodingKey, CaseIterable {
        case lectureId
        static var allKeyNames: Set<String> { Set(allCases.map(\.rawValue)) }
    }

    public init(lectureId: NullablePatch<String> = .omitted) {
        self.lectureId = lectureId
    }

    public init(from decoder: any Decoder) throws {
        try rejectUnknownKeys(in: decoder, allowed: CodingKeys.allKeyNames, context: "PlaybackTogglePlayPausePayload")
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.lectureId = try decodeNullablePatch(String.self, from: c, forKey: .lectureId)
    }

    public func encode(to encoder: any Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try encodeNullablePatch(lectureId, to: &c, forKey: .lectureId)
    }
}

public struct PlaybackSetSpeedPayload: Sendable, Equatable, Codable {
    public let lectureId: NullablePatch<String>
    public let speed: Double

    private enum CodingKeys: String, CodingKey, CaseIterable {
        case lectureId, speed
        static var allKeyNames: Set<String> { Set(allCases.map(\.rawValue)) }
    }

    public init(lectureId: NullablePatch<String> = .omitted, speed: Double) {
        self.lectureId = lectureId
        self.speed = speed
    }

    public init(from decoder: any Decoder) throws {
        try rejectUnknownKeys(in: decoder, allowed: CodingKeys.allKeyNames, context: "PlaybackSetSpeedPayload")
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.lectureId = try decodeNullablePatch(String.self, from: c, forKey: .lectureId)
        self.speed = try c.decode(Double.self, forKey: .speed)
    }

    public func encode(to encoder: any Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try encodeNullablePatch(lectureId, to: &c, forKey: .lectureId)
        try c.encode(speed, forKey: .speed)
    }
}

public struct VaultSetThemePayload: Sendable, Equatable, Codable {
    public let theme: AppTheme

    private enum CodingKeys: String, CodingKey, CaseIterable {
        case theme
        static var allKeyNames: Set<String> { Set(allCases.map(\.rawValue)) }
    }

    public init(theme: AppTheme) { self.theme = theme }

    public init(from decoder: any Decoder) throws {
        try rejectUnknownKeys(in: decoder, allowed: CodingKeys.allKeyNames, context: "VaultSetThemePayload")
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.theme = try c.decode(AppTheme.self, forKey: .theme)
    }
}

public struct VaultUpdateEndpointPayload: Sendable, Equatable, Codable, CustomStringConvertible, CustomDebugStringConvertible {
    public let config: EndpointConfigPatch
    public let writeOnlySecrets: WriteOnlySecrets?

    private enum CodingKeys: String, CodingKey, CaseIterable {
        case config, writeOnlySecrets
        static var allKeyNames: Set<String> { Set(allCases.map(\.rawValue)) }
    }

    public init(config: EndpointConfigPatch = EndpointConfigPatch(), writeOnlySecrets: WriteOnlySecrets? = nil) {
        self.config = config
        self.writeOnlySecrets = writeOnlySecrets
    }

    public init(from decoder: any Decoder) throws {
        try rejectUnknownKeys(in: decoder, allowed: CodingKeys.allKeyNames, context: "VaultUpdateEndpointPayload")
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.config = try c.decode(EndpointConfigPatch.self, forKey: .config)
        self.writeOnlySecrets = try decodeOptionalNonNull(WriteOnlySecrets.self, from: c, forKey: .writeOnlySecrets)
    }

    public func encode(to encoder: any Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(config, forKey: .config)
        if let writeOnlySecrets {
            try c.encode(writeOnlySecrets, forKey: .writeOnlySecrets)
        }
    }

    public var description: String {
        "VaultUpdateEndpointPayload(config: \(config), writeOnlySecrets: \(writeOnlySecrets.map(String.init(describing:)) ?? "nil"))"
    }

    public var debugDescription: String { description }
}

public struct VaultTestEndpointPayload: Sendable, Equatable, Codable, CustomStringConvertible, CustomDebugStringConvertible {
    public let config: EndpointConfigPatch?
    public let writeOnlySecrets: WriteOnlySecrets?

    private enum CodingKeys: String, CodingKey, CaseIterable {
        case config, writeOnlySecrets
        static var allKeyNames: Set<String> { Set(allCases.map(\.rawValue)) }
    }

    public init(config: EndpointConfigPatch? = nil, writeOnlySecrets: WriteOnlySecrets? = nil) {
        self.config = config
        self.writeOnlySecrets = writeOnlySecrets
    }

    public init(from decoder: any Decoder) throws {
        try rejectUnknownKeys(in: decoder, allowed: CodingKeys.allKeyNames, context: "VaultTestEndpointPayload")
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.config = try decodeOptionalNonNull(EndpointConfigPatch.self, from: c, forKey: .config)
        self.writeOnlySecrets = try decodeOptionalNonNull(WriteOnlySecrets.self, from: c, forKey: .writeOnlySecrets)
    }

    public func encode(to encoder: any Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        if let config { try c.encode(config, forKey: .config) }
        if let writeOnlySecrets { try c.encode(writeOnlySecrets, forKey: .writeOnlySecrets) }
    }

    public var description: String {
        "VaultTestEndpointPayload(config: \(String(describing: config)), writeOnlySecrets: \(writeOnlySecrets.map(String.init(describing:)) ?? "nil"))"
    }

    public var debugDescription: String { description }
}

public struct VaultResetPayload: Sendable, Equatable, Codable {
    public init() {}

    public init(from decoder: any Decoder) throws {
        try rejectUnknownKeys(in: decoder, allowed: [], context: "VaultResetPayload")
    }

    public func encode(to encoder: any Encoder) throws {
        _ = encoder.container(keyedBy: AnyCodingKey.self)
    }
}

// ============================================================================
// IntentOp & The 4 Canonical HostLink Wire Frames
// ============================================================================

public enum IntentOp: Sendable, Equatable, CustomStringConvertible, CustomDebugStringConvertible {
    case notebookReady(NotebookReadyPayload)
    case notebookSelectCourse(CourseIdPayload)
    case notebookSaveCourse(SaveCoursePayload)
    case notebookDeleteCourse(CourseIdPayload)
    case notebookSelectLecture(LectureIdPayload)
    case notebookDeleteLecture(LectureIdPayload)
    case notebookRenameLecture(RenameLecturePayload)
    case notebookEditBlock(EditBlockPayload)
    case notebookCreateBlock(CreateBlockPayload)
    case notebookDeleteBlock(DeleteBlockPayload)
    case notebookSearch(SearchPayload)
    case notebookSearchTasks(SearchTasksPayload)
    case notebookExportMarkdown(ExportMarkdownPayload)
    case notebookSaveAnchor(SaveAnchorPayload)
    case notebookRunAssistant(RunAssistantPayload)

    case captureStart(CaptureStartPayload)
    case capturePause(LectureIdPayload)
    case captureResume(LectureIdPayload)
    case captureStop(LectureIdPayload)
    case captureSelectSource(CaptureSelectSourcePayload)
    case captureRequestPermissions(CaptureRequestPermissionsPayload)

    case playbackSeek(PlaybackSeekPayload)
    case playbackTogglePlayPause(PlaybackTogglePlayPausePayload)
    case playbackSetSpeed(PlaybackSetSpeedPayload)

    case vaultSetTheme(VaultSetThemePayload)
    case vaultUpdatePreferences(StudioPreferencesPatch)
    case vaultUpdateEndpoint(VaultUpdateEndpointPayload)
    case vaultTestEndpoint(VaultTestEndpointPayload)
    case vaultReset(VaultResetPayload)

    public var domain: HostDomain {
        switch self {
        case .notebookReady, .notebookSelectCourse, .notebookSaveCourse, .notebookDeleteCourse,
             .notebookSelectLecture, .notebookDeleteLecture, .notebookRenameLecture, .notebookEditBlock, .notebookCreateBlock,
             .notebookDeleteBlock, .notebookSearch, .notebookSearchTasks, .notebookExportMarkdown, .notebookSaveAnchor,
             .notebookRunAssistant:
            return .notebook
        case .captureStart, .capturePause, .captureResume, .captureStop,
             .captureSelectSource, .captureRequestPermissions:
            return .capture
        case .playbackSeek, .playbackTogglePlayPause, .playbackSetSpeed:
            return .playback
        case .vaultSetTheme, .vaultUpdatePreferences, .vaultUpdateEndpoint, .vaultTestEndpoint, .vaultReset:
            return .vault
        }
    }

    public var opName: String {
        switch self {
        case .notebookReady: return "notebook.ready"
        case .notebookSelectCourse: return "notebook.selectCourse"
        case .notebookSaveCourse: return "notebook.saveCourse"
        case .notebookDeleteCourse: return "notebook.deleteCourse"
        case .notebookSelectLecture: return "notebook.selectLecture"
        case .notebookDeleteLecture: return "notebook.deleteLecture"
        case .notebookRenameLecture: return "notebook.renameLecture"
        case .notebookEditBlock: return "notebook.editBlock"
        case .notebookCreateBlock: return "notebook.createBlock"
        case .notebookDeleteBlock: return "notebook.deleteBlock"
        case .notebookSearch: return "notebook.search"
        case .notebookSearchTasks: return "notebook.searchTasks"
        case .notebookExportMarkdown: return "notebook.exportMarkdown"
        case .notebookSaveAnchor: return "notebook.saveAnchor"
        case .notebookRunAssistant: return "notebook.runAssistant"
        case .captureStart: return "capture.start"
        case .capturePause: return "capture.pause"
        case .captureResume: return "capture.resume"
        case .captureStop: return "capture.stop"
        case .captureSelectSource: return "capture.selectSource"
        case .captureRequestPermissions: return "capture.requestPermissions"
        case .playbackSeek: return "playback.seek"
        case .playbackTogglePlayPause: return "playback.togglePlayPause"
        case .playbackSetSpeed: return "playback.setSpeed"
        case .vaultSetTheme: return "vault.setTheme"
        case .vaultUpdatePreferences: return "vault.updatePreferences"
        case .vaultUpdateEndpoint: return "vault.updateEndpoint"
        case .vaultTestEndpoint: return "vault.testEndpoint"
        case .vaultReset: return "vault.reset"
        }
    }

    public func validate() throws {
        switch self {
        case .notebookReady, .notebookSearch, .notebookSearchTasks, .captureRequestPermissions,
             .playbackTogglePlayPause, .vaultSetTheme, .vaultReset:
            return
        case .notebookSelectCourse(let p), .notebookDeleteCourse(let p):
            try ensureNonBlank("payload.courseId", p.courseId)
        case .notebookSaveCourse(let p):
            try ensureNonBlank("payload.title", p.title)
            try ensureNonBlank("payload.colorHex", p.colorHex)
        case .notebookSelectLecture(let p), .notebookDeleteLecture(let p),
             .capturePause(let p), .captureResume(let p), .captureStop(let p):
            try ensureNonBlank("payload.lectureId", p.lectureId)
        case .notebookRenameLecture(let p):
            try ensureNonBlank("payload.lectureId", p.lectureId)
            try ensureNonBlank("payload.title", p.title)
        case .notebookEditBlock(let p):
            try ensureNonBlank("payload.lectureId", p.lectureId)
            try ensureNonBlank("payload.blockId", p.blockId)
        case .notebookCreateBlock(let p):
            try ensureNonBlank("payload.lectureId", p.lectureId)
        case .notebookDeleteBlock(let p):
            try ensureNonBlank("payload.lectureId", p.lectureId)
            try ensureNonBlank("payload.blockId", p.blockId)
        case .notebookExportMarkdown(let p):
            try ensureNonBlank("payload.lectureId", p.lectureId)
        case .notebookSaveAnchor(let p):
            try ensureNonBlank("payload.lectureId", p.lectureId)
        case .notebookRunAssistant(let p):
            try p.validate()
        case .captureStart(let p):
            try ensureNonBlank("payload.courseId", p.courseId)
        case .captureSelectSource(let p):
            try ensureNonBlank("payload.sourceId", p.sourceId)
        case .playbackSeek(let p):
            try ensureNonBlank("payload.lectureId", p.lectureId)
        case .playbackSetSpeed(let p):
            try ensurePositiveFinite("payload.speed", p.speed)
        case .vaultUpdatePreferences(let p):
            try p.validate()
        case .vaultUpdateEndpoint(let p):
            try p.writeOnlySecrets?.validate()
        case .vaultTestEndpoint(let p):
            try p.writeOnlySecrets?.validate()
        }
    }

    public var description: String {
        switch self {
        case .vaultUpdateEndpoint(let p):
            return "vaultUpdateEndpoint(\(p.description))"
        case .vaultTestEndpoint(let p):
            return "vaultTestEndpoint(\(p.description))"
        default:
            return opName
        }
    }

    public var debugDescription: String { description }
}

public struct IntentRequest: Sendable, Equatable, Codable, CustomStringConvertible, CustomDebugStringConvertible {
    public let intentId: String
    public let op: IntentOp

    public var domain: HostDomain { op.domain }
    public var opName: String { op.opName }

    private enum CodingKeys: String, CodingKey, CaseIterable {
        case frame, intentId, domain, op, payload
        static var allKeyNames: Set<String> { Set(allCases.map(\.rawValue)) }
    }

    public init(intentId: String, op: IntentOp) {
        self.intentId = intentId
        self.op = op
    }

    public init(from decoder: any Decoder) throws {
        try rejectUnknownKeys(in: decoder, allowed: CodingKeys.allKeyNames, context: "IntentRequest")
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let frame = try c.decode(String.self, forKey: .frame)
        guard frame == "intent_req" else {
            throw HostLinkError.validation("expected frame 'intent_req', got '\(frame)'")
        }
        let intentId = try c.decode(String.self, forKey: .intentId)
        let domain = try c.decode(HostDomain.self, forKey: .domain)
        let opName = try c.decode(String.self, forKey: .op)

        let decodedOp: IntentOp
        switch (domain, opName) {
        case (.notebook, "notebook.ready"):
            decodedOp = .notebookReady(try c.decode(NotebookReadyPayload.self, forKey: .payload))
        case (.notebook, "notebook.selectCourse"):
            decodedOp = .notebookSelectCourse(try c.decode(CourseIdPayload.self, forKey: .payload))
        case (.notebook, "notebook.saveCourse"):
            decodedOp = .notebookSaveCourse(try c.decode(SaveCoursePayload.self, forKey: .payload))
        case (.notebook, "notebook.deleteCourse"):
            decodedOp = .notebookDeleteCourse(try c.decode(CourseIdPayload.self, forKey: .payload))
        case (.notebook, "notebook.selectLecture"):
            decodedOp = .notebookSelectLecture(try c.decode(LectureIdPayload.self, forKey: .payload))
        case (.notebook, "notebook.deleteLecture"):
            decodedOp = .notebookDeleteLecture(try c.decode(LectureIdPayload.self, forKey: .payload))
        case (.notebook, "notebook.renameLecture"):
            decodedOp = .notebookRenameLecture(try c.decode(RenameLecturePayload.self, forKey: .payload))
        case (.notebook, "notebook.editBlock"):
            decodedOp = .notebookEditBlock(try c.decode(EditBlockPayload.self, forKey: .payload))
        case (.notebook, "notebook.createBlock"):
            decodedOp = .notebookCreateBlock(try c.decode(CreateBlockPayload.self, forKey: .payload))
        case (.notebook, "notebook.deleteBlock"):
            decodedOp = .notebookDeleteBlock(try c.decode(DeleteBlockPayload.self, forKey: .payload))
        case (.notebook, "notebook.search"):
            decodedOp = .notebookSearch(try c.decode(SearchPayload.self, forKey: .payload))
        case (.notebook, "notebook.searchTasks"):
            decodedOp = .notebookSearchTasks(try c.decode(SearchTasksPayload.self, forKey: .payload))
        case (.notebook, "notebook.exportMarkdown"):
            decodedOp = .notebookExportMarkdown(try c.decode(ExportMarkdownPayload.self, forKey: .payload))
        case (.notebook, "notebook.saveAnchor"):
            decodedOp = .notebookSaveAnchor(try c.decode(SaveAnchorPayload.self, forKey: .payload))
        case (.notebook, "notebook.runAssistant"):
            decodedOp = .notebookRunAssistant(try c.decode(RunAssistantPayload.self, forKey: .payload))
        case (.capture, "capture.start"):
            decodedOp = .captureStart(try c.decode(CaptureStartPayload.self, forKey: .payload))
        case (.capture, "capture.pause"):
            decodedOp = .capturePause(try c.decode(LectureIdPayload.self, forKey: .payload))
        case (.capture, "capture.resume"):
            decodedOp = .captureResume(try c.decode(LectureIdPayload.self, forKey: .payload))
        case (.capture, "capture.stop"):
            decodedOp = .captureStop(try c.decode(LectureIdPayload.self, forKey: .payload))
        case (.capture, "capture.selectSource"):
            decodedOp = .captureSelectSource(try c.decode(CaptureSelectSourcePayload.self, forKey: .payload))
        case (.capture, "capture.requestPermissions"):
            decodedOp = .captureRequestPermissions(try c.decode(CaptureRequestPermissionsPayload.self, forKey: .payload))
        case (.playback, "playback.seek"):
            decodedOp = .playbackSeek(try c.decode(PlaybackSeekPayload.self, forKey: .payload))
        case (.playback, "playback.togglePlayPause"):
            decodedOp = .playbackTogglePlayPause(try c.decode(PlaybackTogglePlayPausePayload.self, forKey: .payload))
        case (.playback, "playback.setSpeed"):
            decodedOp = .playbackSetSpeed(try c.decode(PlaybackSetSpeedPayload.self, forKey: .payload))
        case (.vault, "vault.setTheme"):
            decodedOp = .vaultSetTheme(try c.decode(VaultSetThemePayload.self, forKey: .payload))
        case (.vault, "vault.updatePreferences"):
            decodedOp = .vaultUpdatePreferences(try c.decode(StudioPreferencesPatch.self, forKey: .payload))
        case (.vault, "vault.updateEndpoint"):
            decodedOp = .vaultUpdateEndpoint(try c.decode(VaultUpdateEndpointPayload.self, forKey: .payload))
        case (.vault, "vault.testEndpoint"):
            decodedOp = .vaultTestEndpoint(try c.decode(VaultTestEndpointPayload.self, forKey: .payload))
        case (.vault, "vault.reset"):
            decodedOp = .vaultReset(try c.decode(VaultResetPayload.self, forKey: .payload))
        default:
            throw HostLinkError.unknownDomainOp(domain: domain.rawValue, op: opName)
        }

        self.intentId = intentId
        self.op = decodedOp
        try validate()
    }

    public func encode(to encoder: any Encoder) throws {
        try validate()
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode("intent_req", forKey: .frame)
        try c.encode(intentId, forKey: .intentId)
        try c.encode(domain, forKey: .domain)
        try c.encode(opName, forKey: .op)
        switch op {
        case .notebookReady(let p): try c.encode(p, forKey: .payload)
        case .notebookSelectCourse(let p), .notebookDeleteCourse(let p): try c.encode(p, forKey: .payload)
        case .notebookSaveCourse(let p): try c.encode(p, forKey: .payload)
        case .notebookSelectLecture(let p), .notebookDeleteLecture(let p),
             .capturePause(let p), .captureResume(let p), .captureStop(let p):
            try c.encode(p, forKey: .payload)
        case .notebookRenameLecture(let p): try c.encode(p, forKey: .payload)
        case .notebookEditBlock(let p): try c.encode(p, forKey: .payload)
        case .notebookCreateBlock(let p): try c.encode(p, forKey: .payload)
        case .notebookDeleteBlock(let p): try c.encode(p, forKey: .payload)
        case .notebookSearch(let p): try c.encode(p, forKey: .payload)
        case .notebookSearchTasks(let p): try c.encode(p, forKey: .payload)
        case .notebookExportMarkdown(let p): try c.encode(p, forKey: .payload)
        case .notebookSaveAnchor(let p): try c.encode(p, forKey: .payload)
        case .notebookRunAssistant(let p): try c.encode(p, forKey: .payload)
        case .captureStart(let p): try c.encode(p, forKey: .payload)
        case .captureSelectSource(let p): try c.encode(p, forKey: .payload)
        case .captureRequestPermissions(let p): try c.encode(p, forKey: .payload)
        case .playbackSeek(let p): try c.encode(p, forKey: .payload)
        case .playbackTogglePlayPause(let p): try c.encode(p, forKey: .payload)
        case .playbackSetSpeed(let p): try c.encode(p, forKey: .payload)
        case .vaultSetTheme(let p): try c.encode(p, forKey: .payload)
        case .vaultUpdatePreferences(let p): try c.encode(p, forKey: .payload)
        case .vaultUpdateEndpoint(let p): try c.encode(p, forKey: .payload)
        case .vaultTestEndpoint(let p): try c.encode(p, forKey: .payload)
        case .vaultReset(let p): try c.encode(p, forKey: .payload)
        }
    }

    public func validate() throws {
        try ensureNonBlank("intentRequest.intentId", intentId)
        try op.validate()
    }

    public var description: String {
        "IntentRequest(intentId: \(intentId), domain: \(domain.rawValue), op: \(opName), payload: \(op))"
    }

    public var debugDescription: String { description }
}

public enum IntentOutcome: Sendable, Equatable {
    case ok(data: JSONValue?)
    case error(HostError)
}

public struct IntentReply: Sendable, Equatable, Codable {
    public let intentId: String
    public let outcome: IntentOutcome

    private enum CodingKeys: String, CodingKey, CaseIterable {
        case frame, intentId, ok, data, error
        static var allKeyNames: Set<String> { Set(allCases.map(\.rawValue)) }
    }

    public init(intentId: String, outcome: IntentOutcome) {
        self.intentId = intentId
        self.outcome = outcome
    }

    public static func ok(_ intentId: String, data: JSONValue? = nil) -> IntentReply {
        IntentReply(intentId: intentId, outcome: .ok(data: data))
    }

    public static func error(_ intentId: String, code: HostErrorCode, userMessage: String) -> IntentReply {
        IntentReply(intentId: intentId, outcome: .error(HostError(code: code, userMessage: userMessage)))
    }

    public var isOk: Bool {
        if case .ok = outcome { return true }
        return false
    }

    public var data: JSONValue? {
        if case .ok(let data) = outcome { return data }
        return nil
    }

    public var hostError: HostError? {
        if case .error(let err) = outcome { return err }
        return nil
    }

    public init(from decoder: any Decoder) throws {
        try rejectUnknownKeys(in: decoder, allowed: CodingKeys.allKeyNames, context: "IntentReply")
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let frame = try c.decode(String.self, forKey: .frame)
        guard frame == "intent_res" else {
            throw HostLinkError.validation("expected frame 'intent_res', got '\(frame)'")
        }
        let intentId = try c.decode(String.self, forKey: .intentId)
        let ok = try c.decode(Bool.self, forKey: .ok)

        let outcome: IntentOutcome
        if ok {
            if c.contains(.error) {
                throw HostLinkError.validation("intent_res with ok=true must not include error")
            }
            let data: JSONValue?
            if c.contains(.data) {
                if try c.decodeNil(forKey: .data) {
                    data = .null
                } else {
                    data = try c.decode(JSONValue.self, forKey: .data)
                }
            } else {
                data = nil
            }
            outcome = .ok(data: data)
        } else {
            if c.contains(.data) {
                throw HostLinkError.validation("intent_res with ok=false must not include data")
            }
            guard c.contains(.error), !(try c.decodeNil(forKey: .error)) else {
                throw HostLinkError.validation("intent_res with ok=false must include error")
            }
            let err = try c.decode(HostError.self, forKey: .error)
            outcome = .error(err)
        }

        self.intentId = intentId
        self.outcome = outcome
        try validate()
    }

    public func encode(to encoder: any Encoder) throws {
        try validate()
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode("intent_res", forKey: .frame)
        try c.encode(intentId, forKey: .intentId)
        switch outcome {
        case .ok(let data):
            try c.encode(true, forKey: .ok)
            if let data {
                try c.encode(data, forKey: .data)
            }
        case .error(let err):
            try c.encode(false, forKey: .ok)
            try c.encode(err, forKey: .error)
        }
    }

    public func validate() throws {
        try ensureNonBlank("intentReply.intentId", intentId)
        if case .error(let err) = outcome {
            try err.validate()
        }
    }
}

public enum StatePatchBody: Sendable, Equatable {
    case notebookReset(DocumentProjection)
    case notebookDelta(NotebookDeltaPatch)
    case captureReset(CaptureProjection)
    case captureDelta(CaptureDeltaPatch)
    case playbackReset(PlaybackProjection)
    case playbackDelta(PlaybackDeltaPatch)
    case vaultReset(VaultProjection)
    case vaultDelta(VaultDeltaPatch)

    public var domain: HostDomain {
        switch self {
        case .notebookReset, .notebookDelta: return .notebook
        case .captureReset, .captureDelta: return .capture
        case .playbackReset, .playbackDelta: return .playback
        case .vaultReset, .vaultDelta: return .vault
        }
    }

    public var kind: StatePatchKind {
        switch self {
        case .notebookReset, .captureReset, .playbackReset, .vaultReset:
            return .reset
        case .notebookDelta, .captureDelta, .playbackDelta, .vaultDelta:
            return .delta
        }
    }

    public func validate() throws {
        switch self {
        case .notebookReset(let p): try p.validate()
        case .notebookDelta(let p): try p.validate()
        case .captureReset(let p): try p.validate()
        case .captureDelta(let p): try p.validate()
        case .playbackReset(let p): try p.validate()
        case .playbackDelta(let p): try p.validate()
        case .vaultReset(let p): try p.validate()
        case .vaultDelta(let p): try p.validate()
        }
    }
}

public struct StatePatch: Sendable, Equatable, Codable {
    public let generation: UInt64
    public let revision: UInt64?
    public let body: StatePatchBody

    public var domain: HostDomain { body.domain }
    public var kind: StatePatchKind { body.kind }

    private enum CodingKeys: String, CodingKey, CaseIterable {
        case frame, kind, generation, domain, revision, patch
        static var allKeyNames: Set<String> { Set(allCases.map(\.rawValue)) }
    }

    public init(generation: UInt64, revision: UInt64? = nil, body: StatePatchBody) {
        self.generation = generation
        self.revision = revision
        self.body = body
    }

    public init(from decoder: any Decoder) throws {
        try rejectUnknownKeys(in: decoder, allowed: CodingKeys.allKeyNames, context: "StatePatch")
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let frame = try c.decode(String.self, forKey: .frame)
        guard frame == "state_patch" else {
            throw HostLinkError.validation("expected frame 'state_patch', got '\(frame)'")
        }
        let kind = try c.decode(StatePatchKind.self, forKey: .kind)
        let generation = try c.decode(UInt64.self, forKey: .generation)
        let domain = try c.decode(HostDomain.self, forKey: .domain)
        let revision = try decodeOptionalNonNull(UInt64.self, from: c, forKey: .revision)

        let body: StatePatchBody
        switch (domain, kind) {
        case (.notebook, .reset):
            body = .notebookReset(try c.decode(DocumentProjection.self, forKey: .patch))
        case (.notebook, .delta):
            body = .notebookDelta(try c.decode(NotebookDeltaPatch.self, forKey: .patch))
        case (.capture, .reset):
            body = .captureReset(try c.decode(CaptureProjection.self, forKey: .patch))
        case (.capture, .delta):
            body = .captureDelta(try c.decode(CaptureDeltaPatch.self, forKey: .patch))
        case (.playback, .reset):
            body = .playbackReset(try c.decode(PlaybackProjection.self, forKey: .patch))
        case (.playback, .delta):
            body = .playbackDelta(try c.decode(PlaybackDeltaPatch.self, forKey: .patch))
        case (.vault, .reset):
            body = .vaultReset(try c.decode(VaultProjection.self, forKey: .patch))
        case (.vault, .delta):
            body = .vaultDelta(try c.decode(VaultDeltaPatch.self, forKey: .patch))
        }

        self.generation = generation
        self.revision = revision
        self.body = body
        try validate()
    }

    public func encode(to encoder: any Encoder) throws {
        try validate()
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode("state_patch", forKey: .frame)
        try c.encode(kind, forKey: .kind)
        try c.encode(generation, forKey: .generation)
        try c.encode(domain, forKey: .domain)
        if let revision {
            try c.encode(revision, forKey: .revision)
        }
        switch body {
        case .notebookReset(let p): try c.encode(p, forKey: .patch)
        case .notebookDelta(let p): try c.encode(p, forKey: .patch)
        case .captureReset(let p): try c.encode(p, forKey: .patch)
        case .captureDelta(let p): try c.encode(p, forKey: .patch)
        case .playbackReset(let p): try c.encode(p, forKey: .patch)
        case .playbackDelta(let p): try c.encode(p, forKey: .patch)
        case .vaultReset(let p): try c.encode(p, forKey: .patch)
        case .vaultDelta(let p): try c.encode(p, forKey: .patch)
        }
    }

    public func validate() throws {
        try body.validate()
    }
}

public enum TelemetryKind: String, Sendable, Equatable, Hashable, Codable {
    case capture
    case playback
    case caption
}

public enum TelemetryFrame: Sendable, Equatable, Codable {
    case capture(CaptureTelemetryPayload)
    case playback(PlaybackTelemetryPayload)
    case caption(CaptionTelemetryPayload)

    public var kind: TelemetryKind {
        switch self {
        case .capture: return .capture
        case .playback: return .playback
        case .caption: return .caption
        }
    }

    private enum CodingKeys: String, CodingKey, CaseIterable {
        case frame, kind, payload
        static var allKeyNames: Set<String> { Set(allCases.map(\.rawValue)) }
    }

    public init(from decoder: any Decoder) throws {
        try rejectUnknownKeys(in: decoder, allowed: CodingKeys.allKeyNames, context: "TelemetryFrame")
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let frame = try c.decode(String.self, forKey: .frame)
        guard frame == "telemetry" else {
            throw HostLinkError.validation("expected frame 'telemetry', got '\(frame)'")
        }
        let kindRaw = try c.decode(String.self, forKey: .kind)
        switch kindRaw {
        case "capture":
            self = .capture(try c.decode(CaptureTelemetryPayload.self, forKey: .payload))
        case "playback":
            self = .playback(try c.decode(PlaybackTelemetryPayload.self, forKey: .payload))
        case "caption":
            self = .caption(try c.decode(CaptionTelemetryPayload.self, forKey: .payload))
        default:
            throw HostLinkError.validation("unknown telemetry kind '\(kindRaw)'")
        }
        try validate()
    }

    public func encode(to encoder: any Encoder) throws {
        try validate()
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode("telemetry", forKey: .frame)
        try c.encode(kind.rawValue, forKey: .kind)
        switch self {
        case .capture(let p): try c.encode(p, forKey: .payload)
        case .playback(let p): try c.encode(p, forKey: .payload)
        case .caption(let p): try c.encode(p, forKey: .payload)
        }
    }

    public func validate() throws {
        switch self {
        case .capture(let p): try p.validate()
        case .playback(let p): try p.validate()
        case .caption(let p): try p.validate()
        }
    }
}

public enum HostToWebFrame: Sendable, Equatable, Codable {
    case intentRes(IntentReply)
    case statePatch(StatePatch)
    case telemetry(TelemetryFrame)

    public init(from decoder: any Decoder) throws {
        let frame = try HostLinkFrame(from: decoder)
        switch frame {
        case .intentRes(let r): self = .intentRes(r)
        case .statePatch(let s): self = .statePatch(s)
        case .telemetry(let t): self = .telemetry(t)
        case .intentReq:
            throw HostLinkError.validation("expected a host-to-web frame, got 'intent_req'")
        }
    }

    public func encode(to encoder: any Encoder) throws {
        switch self {
        case .intentRes(let r): try r.encode(to: encoder)
        case .statePatch(let s): try s.encode(to: encoder)
        case .telemetry(let t): try t.encode(to: encoder)
        }
    }

    public func validate() throws {
        switch self {
        case .intentRes(let r): try r.validate()
        case .statePatch(let s): try s.validate()
        case .telemetry(let t): try t.validate()
        }
    }
}

public enum HostLinkFrame: Sendable, Equatable, Codable {
    case intentReq(IntentRequest)
    case intentRes(IntentReply)
    case statePatch(StatePatch)
    case telemetry(TelemetryFrame)

    private enum EnvelopeKeys: String, CodingKey {
        case frame
    }

    public init(from decoder: any Decoder) throws {
        let envelope = try decoder.container(keyedBy: EnvelopeKeys.self)
        let frameKind = try envelope.decode(String.self, forKey: .frame)
        switch frameKind {
        case "intent_req":
            self = .intentReq(try IntentRequest(from: decoder))
        case "intent_res":
            self = .intentRes(try IntentReply(from: decoder))
        case "state_patch":
            self = .statePatch(try StatePatch(from: decoder))
        case "telemetry":
            self = .telemetry(try TelemetryFrame(from: decoder))
        default:
            throw HostLinkError.unknownFrame(frameKind)
        }
        try validate()
    }

    public func encode(to encoder: any Encoder) throws {
        switch self {
        case .intentReq(let f): try f.encode(to: encoder)
        case .intentRes(let f): try f.encode(to: encoder)
        case .statePatch(let f): try f.encode(to: encoder)
        case .telemetry(let f): try f.encode(to: encoder)
        }
    }

    public func validate() throws {
        switch self {
        case .intentReq(let f): try f.validate()
        case .intentRes(let f): try f.validate()
        case .statePatch(let f): try f.validate()
        case .telemetry(let f): try f.validate()
        }
    }
}

// ============================================================================
// Codec Entry Points
// ============================================================================

public enum HostLinkCodec: Sendable {
    private static func makeEncoder() -> JSONEncoder {
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.withoutEscapingSlashes]
        return encoder
    }

    /// Parses and strictly validates any of the 4 canonical HostLink v2 wire frames.
    public static func parseFrame(_ rawJSON: String) throws -> HostLinkFrame {
        guard let data = rawJSON.data(using: .utf8) else {
            throw HostLinkError.jsonDecoding("input string is not valid UTF-8")
        }
        return try parseFrame(data)
    }

    /// Parses and strictly validates any of the 4 canonical HostLink v2 wire frames from UTF-8 bytes.
    public static func parseFrame(_ data: Data) throws -> HostLinkFrame {
        let decoder = JSONDecoder()
        do {
            let frame = try decoder.decode(HostLinkFrame.self, from: data)
            try frame.validate()
            return frame
        } catch let err as HostLinkError {
            throw err
        } catch {
            throw HostLinkError.jsonDecoding(error.localizedDescription)
        }
    }

    /// Parses and strictly validates an inbound `IntentRequest` JSON frame.
    public static func parseIntent(_ rawJSON: String) throws -> IntentRequest {
        let frame = try parseFrame(rawJSON)
        guard case .intentReq(let request) = frame else {
            throw HostLinkError.validation("expected an 'intent_req' frame")
        }
        return request
    }

    /// Validates and serializes any `HostLinkFrame` to canonical JSON.
    public static func encode(_ frame: HostLinkFrame) throws -> String {
        try frame.validate()
        do {
            let data = try makeEncoder().encode(frame)
            guard let string = String(data: data, encoding: .utf8) else {
                throw HostLinkError.jsonEncoding("failed to decode encoded UTF-8 bytes")
            }
            return string
        } catch let err as HostLinkError {
            throw err
        } catch {
            throw HostLinkError.jsonEncoding(error.localizedDescription)
        }
    }

    /// Validates and serializes a host-to-web frame (`IntentReply`, `StatePatch`, `TelemetryFrame`).
    public static func encode(_ frame: HostToWebFrame) throws -> String {
        try frame.validate()
        do {
            let data = try makeEncoder().encode(frame)
            guard let string = String(data: data, encoding: .utf8) else {
                throw HostLinkError.jsonEncoding("failed to decode encoded UTF-8 bytes")
            }
            return string
        } catch let err as HostLinkError {
            throw err
        } catch {
            throw HostLinkError.jsonEncoding(error.localizedDescription)
        }
    }

    /// Encodes any `Encodable` value (such as `IntentReply`, `StatePatch`, `VaultProjection`, etc.)
    /// into canonical JSON string.
    public static func encodeValue<T: Encodable>(_ value: T) throws -> String {
        do {
            let data = try makeEncoder().encode(value)
            guard let string = String(data: data, encoding: .utf8) else {
                throw HostLinkError.jsonEncoding("failed to decode encoded UTF-8 bytes")
            }
            return string
        } catch let err as HostLinkError {
            throw err
        } catch {
            throw HostLinkError.jsonEncoding(error.localizedDescription)
        }
    }
}
