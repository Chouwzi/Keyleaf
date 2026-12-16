import Foundation
import SQLite3

// SQLite3 WAL persistence and FTS5 search store with Vietnamese đ/Đ -> d/D folding triggers,
// user_locked CAS + cross-lecture ownership + FractionalIndex validation in reconcileRemote,
// plain non-secret studio_preferences & endpoint_config, and sync_outbox idempotency.

private var sqliteTransient: sqlite3_destructor_type {
    unsafeBitCast(-1, to: sqlite3_destructor_type.self)
}

public enum SQLiteStoreError: Error, Sendable, Equatable, CustomStringConvertible {
    case sqlite(code: Int32, message: String)
    case validation(String)
    case notFound(String)
    case conflict(String)
    case sortKeyExhausted

    public var description: String {
        switch self {
        case .sqlite(let code, let message):
            return "SQLite error (\(code)): \(message)"
        case .validation(let message):
            return "Validation error: \(message)"
        case .notFound(let message):
            return "Not found: \(message)"
        case .conflict(let message):
            return "Conflict: \(message)"
        case .sortKeyExhausted:
            return "Sort key space exhausted; server rebalance required"
        }
    }
}

public struct OutboxOp: Sendable, Equatable {
    public let clientOpId: String
    public let domain: String
    public let op: String
    public let payloadJSON: String
    public let createdAt: Int64
    public let syncedAt: Int64?

    public init(
        clientOpId: String,
        domain: String,
        op: String,
        payloadJSON: String,
        createdAt: Int64,
        syncedAt: Int64?
    ) {
        self.clientOpId = clientOpId
        self.domain = domain
        self.op = op
        self.payloadJSON = payloadJSON
        self.createdAt = createdAt
        self.syncedAt = syncedAt
    }
}

public struct ReconcileReport: Sendable, Equatable {
    public var appliedCount: Int
    public var skippedUserLocked: [String]
    public var lectureRevision: UInt64

    public init(appliedCount: Int = 0, skippedUserLocked: [String] = [], lectureRevision: UInt64 = 0) {
        self.appliedCount = appliedCount
        self.skippedUserLocked = skippedUserLocked
        self.lectureRevision = lectureRevision
    }
}

private enum ExistingBlockState {
    case absent
    case mutable
    case userLocked
    case foreignLecture
}

/// Thread-safe SQLite3 WAL + FTS5 persistence store.
/// All mutable SQLite handle access is strictly serialized via `NSLock`.
public final class KeyleafSQLiteStore: @unchecked Sendable {
    public static let defaultAppGroupIdentifier = "group.com.keyleaf.shared"

    private let lock = NSLock()
    private var db: OpaquePointer?

    /// Resolves the shared App Group container SQLite path for App / Widget / Share Extension sharing.
    public static func appGroupDatabaseURL(
        appGroupIdentifier: String = defaultAppGroupIdentifier,
        filename: String = "keyleaf.sqlite3"
    ) -> URL? {
        FileManager.default
            .containerURL(forSecurityApplicationGroupIdentifier: appGroupIdentifier)?
            .appendingPathComponent(filename, isDirectory: false)
    }

    public static func openInMemory() throws -> KeyleafSQLiteStore {
        try KeyleafSQLiteStore(path: ":memory:")
    }

    public static func open(url: URL) throws -> KeyleafSQLiteStore {
        let dir = url.deletingLastPathComponent()
        if !FileManager.default.fileExists(atPath: dir.path) {
            try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        }
        return try KeyleafSQLiteStore(path: url.path)
    }

    public init(path: String) throws {
        var handle: OpaquePointer?
        let flags = SQLITE_OPEN_READWRITE | SQLITE_OPEN_CREATE | SQLITE_OPEN_FULLMUTEX
        let rc = sqlite3_open_v2(path, &handle, flags, nil)
        guard rc == SQLITE_OK, let opened = handle else {
            let msg = handle.flatMap { sqlite3_errmsg($0) }.map { String(cString: $0) } ?? "unable to open database"
            if let handle {
                sqlite3_close(handle)
            }
            throw SQLiteStoreError.sqlite(code: rc, message: msg)
        }
        self.db = opened
        do {
            try initPragmasAndSchema(opened)
        } catch {
            sqlite3_close_v2(opened)
            self.db = nil
            throw error
        }
    }

    deinit {
        lock.withLock {
            if let handle = db {
                sqlite3_close_v2(handle)
                db = nil
            }
        }
    }

    // ========================================================================
    // Pure FTS5 & Vietnamese Folding Helpers
    // ========================================================================

    /// Folds Vietnamese `đ/Đ` to `d/D` so FTS5 queries match both diacritic and ASCII forms.
    public static func foldVietnameseD(_ input: String) -> String {
        var out = String()
        out.reserveCapacity(input.count)
        for ch in input {
            switch ch {
            case "đ": out.append("d")
            case "Đ": out.append("D")
            default: out.append(ch)
            }
        }
        return out
    }

    /// Escapes and quotes arbitrary user search input into a safe SQLite FTS5 `MATCH` query,
    /// preventing FTS5 syntax errors on quotes, operators (`OR`/`NOT`/`NEAR`), or punctuation.
    public static func buildFTS5MatchQuery(_ rawQuery: String) -> String? {
        var sanitizedScalars = String.UnicodeScalarView()
        for scalar in rawQuery.unicodeScalars {
            if scalar == "\n" || scalar == "\r" || scalar == "\t" {
                sanitizedScalars.append(" ")
            } else if scalar.value >= 0x20 && scalar.value != 0x7F {
                sanitizedScalars.append(scalar)
            }
        }
        let trimmed = String(sanitizedScalars).trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }

        var quotedTerms: [String] = []
        for rawToken in trimmed.split(whereSeparator: { $0.isWhitespace }) {
            let folded = foldVietnameseD(String(rawToken))
            let hasAlnum = folded.contains { $0.isLetter || $0.isNumber }
            guard hasAlnum else { continue }
            let escaped = folded.replacingOccurrences(of: "\"", with: "\"\"")
            quotedTerms.append("\"\(escaped)\"")
        }

        return quotedTerms.isEmpty ? nil : quotedTerms.joined(separator: " ")
    }

    // ========================================================================
    // Diagnostics
    // ========================================================================

    public func sqliteVersion() throws -> String {
        try withDB { db in
            let stmt = try prepare(db, sql: "SELECT sqlite_version();")
            defer { sqlite3_finalize(stmt) }
            guard sqlite3_step(stmt) == SQLITE_ROW else {
                throw lastError(db)
            }
            return readText(stmt, col: 0) ?? ""
        }
    }

    public func journalMode() throws -> String {
        try withDB { db in
            let stmt = try prepare(db, sql: "PRAGMA journal_mode;")
            defer { sqlite3_finalize(stmt) }
            guard sqlite3_step(stmt) == SQLITE_ROW else {
                throw lastError(db)
            }
            return readText(stmt, col: 0) ?? ""
        }
    }

    // ========================================================================
    // Outbox Idempotency (`client_op_id` = `intentId`)
    // ========================================================================

    @discardableResult
    public func recordOutboxOp(
        clientOpId: String,
        domain: HostDomain,
        op: String,
        payloadJSON: String,
        createdAt: Int64
    ) throws -> Bool {
        if clientOpId.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            throw SQLiteStoreError.validation("client_op_id must not be blank")
        }
        return try withDB { db in
            let sql = """
            INSERT OR IGNORE INTO sync_outbox (
                client_op_id, domain, op, payload_json, created_at, synced_at
            ) VALUES (?1, ?2, ?3, ?4, ?5, NULL);
            """
            let stmt = try prepare(db, sql: sql)
            defer { sqlite3_finalize(stmt) }
            try bindText(db, stmt, index: 1, value: clientOpId)
            try bindText(db, stmt, index: 2, value: domain.rawValue)
            try bindText(db, stmt, index: 3, value: op)
            try bindText(db, stmt, index: 4, value: payloadJSON)
            try bindInt64(db, stmt, index: 5, value: createdAt)
            try stepDone(db, stmt)
            return sqlite3_changes(db) > 0
        }
    }

    public func hasOutboxOp(_ clientOpId: String) throws -> Bool {
        try withDB { db in
            let stmt = try prepare(db, sql: "SELECT 1 FROM sync_outbox WHERE client_op_id = ?1;")
            defer { sqlite3_finalize(stmt) }
            try bindText(db, stmt, index: 1, value: clientOpId)
            let rc = sqlite3_step(stmt)
            if rc == SQLITE_ROW { return true }
            if rc == SQLITE_DONE { return false }
            throw lastError(db, code: rc)
        }
    }

    public func listPendingOutbox() throws -> [OutboxOp] {
        try withDB { db in
            let sql = """
            SELECT client_op_id, domain, op, payload_json, created_at, synced_at
            FROM sync_outbox
            WHERE synced_at IS NULL
            ORDER BY created_at ASC, client_op_id ASC;
            """
            let stmt = try prepare(db, sql: sql)
            defer { sqlite3_finalize(stmt) }
            var out: [OutboxOp] = []
            while true {
                let rc = sqlite3_step(stmt)
                if rc == SQLITE_ROW {
                    out.append(
                        OutboxOp(
                            clientOpId: readText(stmt, col: 0) ?? "",
                            domain: readText(stmt, col: 1) ?? "",
                            op: readText(stmt, col: 2) ?? "",
                            payloadJSON: readText(stmt, col: 3) ?? "",
                            createdAt: sqlite3_column_int64(stmt, 4),
                            syncedAt: readOptionalInt64(stmt, col: 5)
                        )
                    )
                } else if rc == SQLITE_DONE {
                    break
                } else {
                    throw lastError(db, code: rc)
                }
            }
            return out
        }
    }

    // ========================================================================
    // Courses
    // ========================================================================

    public func listCourses() throws -> [Course] {
        try withDB { db in
            let sql = """
            SELECT id, title, color_hex, glossary_hint, created_at, updated_at
            FROM courses
            ORDER BY created_at ASC, id ASC;
            """
            let stmt = try prepare(db, sql: sql)
            defer { sqlite3_finalize(stmt) }
            var out: [Course] = []
            while true {
                let rc = sqlite3_step(stmt)
                if rc == SQLITE_ROW {
                    out.append(readCourseRow(stmt))
                } else if rc == SQLITE_DONE {
                    break
                } else {
                    throw lastError(db, code: rc)
                }
            }
            return out
        }
    }

    public func getCourse(_ courseId: String) throws -> Course? {
        try withDB { db in
            let sql = """
            SELECT id, title, color_hex, glossary_hint, created_at, updated_at
            FROM courses
            WHERE id = ?1;
            """
            let stmt = try prepare(db, sql: sql)
            defer { sqlite3_finalize(stmt) }
            try bindText(db, stmt, index: 1, value: courseId)
            let rc = sqlite3_step(stmt)
            if rc == SQLITE_ROW { return readCourseRow(stmt) }
            if rc == SQLITE_DONE { return nil }
            throw lastError(db, code: rc)
        }
    }

    public func upsertCourse(_ course: Course) throws {
        do {
            try course.validate()
        } catch {
            throw SQLiteStoreError.validation(String(describing: error))
        }
        try withDB { db in
            let sql = """
            INSERT INTO courses (id, title, color_hex, glossary_hint, created_at, updated_at)
            VALUES (?1, ?2, ?3, ?4, ?5, ?6)
            ON CONFLICT(id) DO UPDATE SET
                title = excluded.title,
                color_hex = excluded.color_hex,
                glossary_hint = excluded.glossary_hint,
                updated_at = excluded.updated_at;
            """
            let stmt = try prepare(db, sql: sql)
            defer { sqlite3_finalize(stmt) }
            try bindText(db, stmt, index: 1, value: course.id)
            try bindText(db, stmt, index: 2, value: course.title)
            try bindText(db, stmt, index: 3, value: course.colorHex)
            try bindText(db, stmt, index: 4, value: course.glossaryHint)
            try bindInt64(db, stmt, index: 5, value: course.createdAt)
            try bindInt64(db, stmt, index: 6, value: course.updatedAt)
            try stepDone(db, stmt)
        }
    }

    @discardableResult
    public func deleteCourse(_ courseId: String) throws -> Bool {
        try withDB { db in
            try inTransaction(db) {
                let delFts = try prepare(
                    db,
                    sql: """
                    DELETE FROM note_blocks_fts
                    WHERE lecture_id IN (SELECT id FROM lectures WHERE course_id = ?1);
                    """
                )
                defer { sqlite3_finalize(delFts) }
                try bindText(db, delFts, index: 1, value: courseId)
                try stepDone(db, delFts)

                let delCourse = try prepare(db, sql: "DELETE FROM courses WHERE id = ?1;")
                defer { sqlite3_finalize(delCourse) }
                try bindText(db, delCourse, index: 1, value: courseId)
                try stepDone(db, delCourse)
                return sqlite3_changes(db) > 0
            }
        }
    }

    // ========================================================================
    // Lectures
    // ========================================================================

    public func listLectures(courseId: String? = nil) throws -> [Lecture] {
        try withDB { db in
            let sql: String
            if courseId != nil {
                sql = """
                SELECT id, course_id, title, started_at, ended_at, duration_ms, audio_path, status
                FROM lectures
                WHERE course_id = ?1
                ORDER BY started_at DESC, id ASC;
                """
            } else {
                sql = """
                SELECT id, course_id, title, started_at, ended_at, duration_ms, audio_path, status
                FROM lectures
                ORDER BY started_at DESC, id ASC;
                """
            }
            let stmt = try prepare(db, sql: sql)
            defer { sqlite3_finalize(stmt) }
            if let courseId {
                try bindText(db, stmt, index: 1, value: courseId)
            }
            var out: [Lecture] = []
            while true {
                let rc = sqlite3_step(stmt)
                if rc == SQLITE_ROW {
                    out.append(try readLectureRow(stmt))
                } else if rc == SQLITE_DONE {
                    break
                } else {
                    throw lastError(db, code: rc)
                }
            }
            return out
        }
    }

    public func getLecture(_ lectureId: String) throws -> (Lecture, UInt64)? {
        try withDB { db in
            let sql = """
            SELECT id, course_id, title, started_at, ended_at, duration_ms, audio_path, status, revision
            FROM lectures
            WHERE id = ?1;
            """
            let stmt = try prepare(db, sql: sql)
            defer { sqlite3_finalize(stmt) }
            try bindText(db, stmt, index: 1, value: lectureId)
            let rc = sqlite3_step(stmt)
            if rc == SQLITE_ROW {
                let lecture = try readLectureRow(stmt)
                let rev = max(0, sqlite3_column_int64(stmt, 8))
                return (lecture, UInt64(rev))
            }
            if rc == SQLITE_DONE { return nil }
            throw lastError(db, code: rc)
        }
    }

    public func upsertLecture(_ lecture: Lecture) throws {
        do {
            try lecture.validate()
        } catch {
            throw SQLiteStoreError.validation(String(describing: error))
        }
        try withDB { db in
            let sql = """
            INSERT INTO lectures (
                id, course_id, title, started_at, ended_at, duration_ms, audio_path, status
            ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
            ON CONFLICT(id) DO UPDATE SET
                course_id = excluded.course_id,
                title = excluded.title,
                started_at = excluded.started_at,
                ended_at = excluded.ended_at,
                duration_ms = excluded.duration_ms,
                audio_path = excluded.audio_path,
                status = excluded.status;
            """
            let stmt = try prepare(db, sql: sql)
            defer { sqlite3_finalize(stmt) }
            try bindText(db, stmt, index: 1, value: lecture.id)
            try bindText(db, stmt, index: 2, value: lecture.courseId)
            try bindText(db, stmt, index: 3, value: lecture.title)
            try bindInt64(db, stmt, index: 4, value: lecture.startedAt)
            try bindOptionalInt64(db, stmt, index: 5, value: lecture.endedAt)
            try bindInt64(db, stmt, index: 6, value: clampUInt64ToInt64(lecture.durationMs))
            try bindText(db, stmt, index: 7, value: lecture.audioPath)
            try bindText(db, stmt, index: 8, value: lecture.status.rawValue)
            try stepDone(db, stmt)
        }
    }

    @discardableResult
    public func updateLectureStatus(
        lectureId: String,
        status: LectureStatus,
        endedAt: Int64?,
        durationMs: UInt64
    ) throws -> Bool {
        try withDB { db in
            let sql = """
            UPDATE lectures
            SET status = ?2,
                ended_at = COALESCE(?3, ended_at),
                duration_ms = ?4
            WHERE id = ?1;
            """
            let stmt = try prepare(db, sql: sql)
            defer { sqlite3_finalize(stmt) }
            try bindText(db, stmt, index: 1, value: lectureId)
            try bindText(db, stmt, index: 2, value: status.rawValue)
            try bindOptionalInt64(db, stmt, index: 3, value: endedAt)
            try bindInt64(db, stmt, index: 4, value: clampUInt64ToInt64(durationMs))
            try stepDone(db, stmt)
            return sqlite3_changes(db) > 0
        }
    }

    @discardableResult
    public func renameLecture(_ lectureId: String, title: String) throws -> Bool {
        try withDB { db in
            let stmt = try prepare(db, sql: "UPDATE lectures SET title = ?2 WHERE id = ?1;")
            defer { sqlite3_finalize(stmt) }
            try bindText(db, stmt, index: 1, value: lectureId)
            try bindText(db, stmt, index: 2, value: title)
            try stepDone(db, stmt)
            return sqlite3_changes(db) > 0
        }
    }

    @discardableResult
    public func deleteLecture(_ lectureId: String) throws -> Bool {
        try withDB { db in
            try inTransaction(db) {
                let delFts = try prepare(db, sql: "DELETE FROM note_blocks_fts WHERE lecture_id = ?1;")
                defer { sqlite3_finalize(delFts) }
                try bindText(db, delFts, index: 1, value: lectureId)
                try stepDone(db, delFts)

                let delLecture = try prepare(db, sql: "DELETE FROM lectures WHERE id = ?1;")
                defer { sqlite3_finalize(delLecture) }
                try bindText(db, delLecture, index: 1, value: lectureId)
                try stepDone(db, delLecture)
                return sqlite3_changes(db) > 0
            }
        }
    }

    @discardableResult
    public func saveAnchor(lectureId: String, blockId: String?) throws -> Bool {
        try withDB { db in
            let stmt = try prepare(db, sql: "UPDATE lectures SET anchor_block_id = ?2 WHERE id = ?1;")
            defer { sqlite3_finalize(stmt) }
            try bindText(db, stmt, index: 1, value: lectureId)
            try bindOptionalText(db, stmt, index: 2, value: blockId)
            try stepDone(db, stmt)
            return sqlite3_changes(db) > 0
        }
    }

    public func getAnchor(lectureId: String) throws -> String? {
        try withDB { db in
            let stmt = try prepare(db, sql: "SELECT anchor_block_id FROM lectures WHERE id = ?1;")
            defer { sqlite3_finalize(stmt) }
            try bindText(db, stmt, index: 1, value: lectureId)
            let rc = sqlite3_step(stmt)
            if rc == SQLITE_ROW { return readText(stmt, col: 0) }
            if rc == SQLITE_DONE { return nil }
            throw lastError(db, code: rc)
        }
    }

    // ========================================================================
    // Note Blocks, Local Mutations & Remote Reconciliation (`user_locked`)
    // ========================================================================

    public func listBlocks(lectureId: String, includeReplacementHistory: Bool = false) throws -> [NoteBlock] {
        try withDB { db in
            let sql = """
            SELECT
                id, lecture_id, sort_key, block_type,
                CASE WHEN status = 'retracted' THEN '' ELSE content_md END AS content_md,
                code_lang,
                callout_kind, audio_start_ms, audio_end_ms, status, superseded_by,
                revision, updated_at
            FROM note_blocks
            WHERE lecture_id = ?1
              AND (status != 'retracted' OR (?2 AND superseded_by IS NOT NULL))
            ORDER BY sort_key ASC, id ASC;
            """
            let stmt = try prepare(db, sql: sql)
            defer { sqlite3_finalize(stmt) }
            try bindText(db, stmt, index: 1, value: lectureId)
            try bindInt64(db, stmt, index: 2, value: includeReplacementHistory ? 1 : 0)
            var out: [NoteBlock] = []
            while true {
                let rc = sqlite3_step(stmt)
                if rc == SQLITE_ROW {
                    out.append(try readBlockRow(stmt))
                } else if rc == SQLITE_DONE {
                    break
                } else {
                    throw lastError(db, code: rc)
                }
            }
            return out
        }
    }

    public func getBlock(_ blockId: String) throws -> NoteBlock? {
        try withDB { db in
            let sql = """
            SELECT
                id, lecture_id, sort_key, block_type, content_md, code_lang,
                callout_kind, audio_start_ms, audio_end_ms, status, superseded_by,
                revision, updated_at
            FROM note_blocks
            WHERE id = ?1;
            """
            let stmt = try prepare(db, sql: sql)
            defer { sqlite3_finalize(stmt) }
            try bindText(db, stmt, index: 1, value: blockId)
            let rc = sqlite3_step(stmt)
            if rc == SQLITE_ROW { return try readBlockRow(stmt) }
            if rc == SQLITE_DONE { return nil }
            throw lastError(db, code: rc)
        }
    }

    public func createBlockLocal(
        lectureId: String,
        blockId: String,
        afterBlockId: String?,
        blockType: BlockType,
        contentMd: String,
        codeLang: String?,
        calloutKind: CalloutKind?,
        audioStartMs: UInt64,
        audioEndMs: UInt64,
        nowMs: Int64
    ) throws -> (NoteBlock, UInt64) {
        if blockId.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            throw SQLiteStoreError.validation("blockId must not be blank")
        }
        return try withDB { db in
            try inTransaction(db) {
                let currentRev = try requireLectureRevisionUnlocked(db, lectureId: lectureId)

                let existingKeys = try listSortKeysUnlocked(db, lectureId: lectureId)
                let trimmedAnchor = afterBlockId?.trimmingCharacters(in: .whitespacesAndNewlines)
                let prevKey: String?
                let nextKey: String?
                if let anchorId = trimmedAnchor, !anchorId.isEmpty {
                    guard let idx = existingKeys.firstIndex(where: { $0.id == anchorId }) else {
                        throw SQLiteStoreError.conflict("afterBlockId '\(anchorId)' not found in lecture '\(lectureId)'")
                    }
                    prevKey = existingKeys[idx].sortKey
                    nextKey = idx + 1 < existingKeys.count ? existingKeys[idx + 1].sortKey : nil
                } else {
                    prevKey = existingKeys.last?.sortKey
                    nextKey = nil
                }

                guard let sortKey = FractionalIndex.keyBetween(prevKey, nextKey) else {
                    throw SQLiteStoreError.sortKeyExhausted
                }

                let nextRev = currentRev + 1
                let block = NoteBlock(
                    id: blockId,
                    lectureId: lectureId,
                    sortKey: sortKey,
                    type: blockType,
                    contentMd: contentMd,
                    codeLang: codeLang,
                    calloutKind: calloutKind,
                    audioStartMs: audioStartMs,
                    audioEndMs: audioEndMs,
                    status: .userLocked,
                    supersededBy: nil,
                    revision: nextRev,
                    updatedAt: nowMs
                )
                do {
                    try block.validate()
                } catch {
                    throw SQLiteStoreError.validation(String(describing: error))
                }

                let insertSql = """
                INSERT INTO note_blocks (
                    id, lecture_id, sort_key, block_type, content_md, code_lang,
                    callout_kind, audio_start_ms, audio_end_ms, status, superseded_by,
                    revision, updated_at
                ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13);
                """
                let insertStmt = try prepare(db, sql: insertSql)
                defer { sqlite3_finalize(insertStmt) }
                try bindBlock(db, insertStmt, block: block)
                try stepDone(db, insertStmt)

                try setLectureRevisionUnlocked(db, lectureId: lectureId, revision: nextRev)
                return (block, nextRev)
            }
        }
    }

    public func editBlockLocal(
        lectureId: String,
        blockId: String,
        newType: BlockType?,
        contentMd: String,
        codeLangPatch: NullablePatch<String>,
        nowMs: Int64
    ) throws -> (NoteBlock, UInt64) {
        try withDB { db in
            try inTransaction(db) {
                let currentRev = try requireLectureRevisionUnlocked(db, lectureId: lectureId)

                let selectSql = """
                SELECT
                    id, lecture_id, sort_key, block_type, content_md, code_lang,
                    callout_kind, audio_start_ms, audio_end_ms, status, superseded_by,
                    revision, updated_at
                FROM note_blocks
                WHERE id = ?1 AND lecture_id = ?2 AND status != 'retracted';
                """
                let selStmt = try prepare(db, sql: selectSql)
                defer { sqlite3_finalize(selStmt) }
                try bindText(db, selStmt, index: 1, value: blockId)
                try bindText(db, selStmt, index: 2, value: lectureId)
                let rc = sqlite3_step(selStmt)
                guard rc == SQLITE_ROW else {
                    if rc == SQLITE_DONE {
                        throw SQLiteStoreError.notFound("block '\(blockId)' not found")
                    }
                    throw lastError(db, code: rc)
                }
                let existing = try readBlockRow(selStmt)

                let nextRev = currentRev + 1
                let nextCodeLang: String?
                switch codeLangPatch {
                case .omitted:
                    nextCodeLang = existing.codeLang
                case .null:
                    nextCodeLang = nil
                case .value(let raw):
                    let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
                    if trimmed.isEmpty || trimmed.caseInsensitiveCompare("plaintext") == .orderedSame {
                        nextCodeLang = nil
                    } else {
                        nextCodeLang = trimmed
                    }
                }

                let updated = NoteBlock(
                    id: existing.id,
                    lectureId: existing.lectureId,
                    sortKey: existing.sortKey,
                    type: newType ?? existing.type,
                    contentMd: contentMd,
                    codeLang: nextCodeLang,
                    calloutKind: existing.calloutKind,
                    audioStartMs: existing.audioStartMs,
                    audioEndMs: existing.audioEndMs,
                    status: .userLocked,
                    supersededBy: existing.supersededBy,
                    revision: nextRev,
                    updatedAt: nowMs
                )

                let updSql = """
                UPDATE note_blocks
                SET block_type = ?3,
                    content_md = ?4,
                    code_lang = ?5,
                    status = ?6,
                    revision = ?7,
                    updated_at = ?8
                WHERE id = ?1 AND lecture_id = ?2;
                """
                let updStmt = try prepare(db, sql: updSql)
                defer { sqlite3_finalize(updStmt) }
                try bindText(db, updStmt, index: 1, value: updated.id)
                try bindText(db, updStmt, index: 2, value: updated.lectureId)
                try bindText(db, updStmt, index: 3, value: updated.type.rawValue)
                try bindText(db, updStmt, index: 4, value: updated.contentMd)
                try bindOptionalText(db, updStmt, index: 5, value: updated.codeLang)
                try bindText(db, updStmt, index: 6, value: updated.status.rawValue)
                try bindInt64(db, updStmt, index: 7, value: clampUInt64ToInt64(updated.revision))
                try bindInt64(db, updStmt, index: 8, value: updated.updatedAt)
                try stepDone(db, updStmt)

                try setLectureRevisionUnlocked(db, lectureId: lectureId, revision: nextRev)
                return (updated, nextRev)
            }
        }
    }

    public func deleteBlockLocal(
        lectureId: String,
        blockId: String,
        nowMs: Int64
    ) throws -> UInt64 {
        try withDB { db in
            try inTransaction(db) {
                let currentRev = try requireLectureRevisionUnlocked(db, lectureId: lectureId)
                let nextRev = currentRev + 1
                let sql = """
                UPDATE note_blocks
                SET status = 'retracted',
                    revision = ?3,
                    updated_at = ?4
                WHERE id = ?1 AND lecture_id = ?2 AND status != 'retracted';
                """
                let stmt = try prepare(db, sql: sql)
                defer { sqlite3_finalize(stmt) }
                try bindText(db, stmt, index: 1, value: blockId)
                try bindText(db, stmt, index: 2, value: lectureId)
                try bindInt64(db, stmt, index: 3, value: clampUInt64ToInt64(nextRev))
                try bindInt64(db, stmt, index: 4, value: nowMs)
                try stepDone(db, stmt)
                guard sqlite3_changes(db) > 0 else {
                    throw SQLiteStoreError.notFound("block '\(blockId)' not found")
                }
                try setLectureRevisionUnlocked(db, lectureId: lectureId, revision: nextRev)
                return nextRev
            }
        }
    }

    /// Reconciles remote or AI-generated deltas into SQLite while strictly preserving
    /// any block marked `user_locked` (NEVER overwritten, retracted, or replaced),
    /// rejecting cross-lecture hijacking and invalid base-62 `sortKey` values.
    public func reconcileRemote(
        lectureId: String,
        deltas: [BlockDelta],
        nowMs: Int64
    ) throws -> ReconcileReport {
        try withDB { db in
            try inTransaction(db) {
                let currentRev = try requireLectureRevisionUnlocked(db, lectureId: lectureId)
                var report = ReconcileReport(
                    appliedCount: 0,
                    skippedUserLocked: [],
                    lectureRevision: currentRev
                )

                for delta in deltas {
                    do {
                        try delta.validate()
                    } catch {
                        throw SQLiteStoreError.validation(String(describing: error))
                    }

                    switch delta {
                    case .insert(let block, _), .update(let block):
                        guard block.lectureId == lectureId else {
                            throw SQLiteStoreError.validation(
                                "delta block '\(block.id)' belongs to lecture '\(block.lectureId)', expected '\(lectureId)'"
                            )
                        }
                        guard FractionalIndex.isValidKey(block.sortKey) else {
                            throw SQLiteStoreError.validation(
                                "delta block '\(block.id)' has invalid base-62 sortKey '\(block.sortKey)'"
                            )
                        }
                        switch try checkExistingBlockOwnerUnlocked(db, blockId: block.id, expectedLectureId: lectureId) {
                        case .foreignLecture:
                            throw SQLiteStoreError.conflict("block '\(block.id)' belongs to another lecture")
                        case .userLocked:
                            report.skippedUserLocked.append(block.id)
                            continue
                        case .absent, .mutable:
                            break
                        }
                        try upsertBlockWithCASUnlocked(db, block: block)
                        report.appliedCount += 1

                    case let .retract(blockId, _, supersededBy):
                        switch try checkExistingBlockOwnerUnlocked(db, blockId: blockId, expectedLectureId: lectureId) {
                        case .foreignLecture:
                            throw SQLiteStoreError.conflict("block '\(blockId)' belongs to another lecture")
                        case .userLocked:
                            report.skippedUserLocked.append(blockId)
                            continue
                        case .absent, .mutable:
                            break
                        }
                        let sql = """
                        UPDATE note_blocks
                        SET status = 'retracted',
                            superseded_by = ?3,
                            updated_at = ?4
                        WHERE id = ?1 AND lecture_id = ?2 AND status != 'user_locked';
                        """
                        let stmt = try prepare(db, sql: sql)
                        defer { sqlite3_finalize(stmt) }
                        try bindText(db, stmt, index: 1, value: blockId)
                        try bindText(db, stmt, index: 2, value: lectureId)
                        try bindOptionalText(db, stmt, index: 3, value: supersededBy.flattenedValue)
                        try bindInt64(db, stmt, index: 4, value: nowMs)
                        try stepDone(db, stmt)
                        if sqlite3_changes(db) > 0 {
                            report.appliedCount += 1
                        }

                    case let .replace(retractedBlockId, _, replacement):
                        guard replacement.lectureId == lectureId else {
                            throw SQLiteStoreError.validation(
                                "replacement block '\(replacement.id)' belongs to lecture '\(replacement.lectureId)', expected '\(lectureId)'"
                            )
                        }
                        guard FractionalIndex.isValidKey(replacement.sortKey) else {
                            throw SQLiteStoreError.validation(
                                "replacement block '\(replacement.id)' has invalid base-62 sortKey '\(replacement.sortKey)'"
                            )
                        }
                        switch try checkExistingBlockOwnerUnlocked(db, blockId: retractedBlockId, expectedLectureId: lectureId) {
                        case .foreignLecture:
                            throw SQLiteStoreError.conflict("block '\(retractedBlockId)' belongs to another lecture")
                        case .userLocked:
                            report.skippedUserLocked.append(retractedBlockId)
                            continue
                        case .absent, .mutable:
                            break
                        }
                        switch try checkExistingBlockOwnerUnlocked(db, blockId: replacement.id, expectedLectureId: lectureId) {
                        case .foreignLecture:
                            throw SQLiteStoreError.conflict("replacement block '\(replacement.id)' belongs to another lecture")
                        case .userLocked:
                            report.skippedUserLocked.append(replacement.id)
                            continue
                        case .absent, .mutable:
                            break
                        }
                        let retractSql = """
                        UPDATE note_blocks
                        SET status = 'retracted',
                            superseded_by = ?3,
                            updated_at = ?4
                        WHERE id = ?1 AND lecture_id = ?2 AND status != 'user_locked';
                        """
                        let retractStmt = try prepare(db, sql: retractSql)
                        defer { sqlite3_finalize(retractStmt) }
                        try bindText(db, retractStmt, index: 1, value: retractedBlockId)
                        try bindText(db, retractStmt, index: 2, value: lectureId)
                        try bindText(db, retractStmt, index: 3, value: replacement.id)
                        try bindInt64(db, retractStmt, index: 4, value: nowMs)
                        try stepDone(db, retractStmt)

                        try upsertBlockWithCASUnlocked(db, block: replacement)
                        report.appliedCount += 1
                    }
                }

                if report.appliedCount > 0 {
                    report.lectureRevision += 1
                    try setLectureRevisionUnlocked(db, lectureId: lectureId, revision: report.lectureRevision)
                }

                return report
            }
        }
    }

    // ========================================================================
    // Full-Text Search (FTS5 + Vietnamese đ/Đ folding + safe query escaping)
    // ========================================================================

    public func searchBlocks(rawQuery: String, limit: Int = 40) throws -> [SearchHit] {
        guard let matchQuery = Self.buildFTS5MatchQuery(rawQuery) else {
            return []
        }
        let clampedLimit = Int64(min(max(limit, 1), 200))
        return try withDB { db in
            let sql = """
            SELECT
                nb.id,
                nb.lecture_id,
                l.course_id,
                l.title,
                c.title,
                nb.block_type,
                snippet(note_blocks_fts, 2, '', '', '...', 24),
                nb.audio_start_ms,
                bm25(note_blocks_fts)
            FROM note_blocks_fts
            INNER JOIN note_blocks nb ON nb.id = note_blocks_fts.block_id
            INNER JOIN lectures l ON l.id = nb.lecture_id
            INNER JOIN courses c ON c.id = l.course_id
            WHERE note_blocks_fts MATCH ?1
              AND nb.status != 'retracted'
            ORDER BY bm25(note_blocks_fts) ASC, nb.updated_at DESC
            LIMIT ?2;
            """
            let stmt = try prepare(db, sql: sql)
            defer { sqlite3_finalize(stmt) }
            try bindText(db, stmt, index: 1, value: matchQuery)
            try bindInt64(db, stmt, index: 2, value: clampedLimit)

            return try readSearchHits(db, stmt: stmt)
        }
    }

    public func searchTaskBlocks(limit: Int = 200) throws -> [SearchHit] {
        let clampedLimit = Int64(min(max(limit, 1), 200))
        return try withDB { db in
            let sql = """
            SELECT nb.id, nb.lecture_id, l.course_id, l.title, c.title, nb.block_type,
                   nb.content_md, nb.audio_start_ms, 0
            FROM note_blocks nb
            INNER JOIN lectures l ON l.id = nb.lecture_id
            INNER JOIN courses c ON c.id = l.course_id
            WHERE nb.status != 'retracted'
              AND nb.block_type IN ('paragraph', 'bullet', 'callout')
              AND (nb.content_md LIKE '%[ ]%' OR nb.content_md LIKE '%[x]%'
                   OR nb.content_md LIKE '%&#91; &#93;%'
                   OR nb.content_md LIKE '%&#91;x&#93;%'
                   OR nb.content_md LIKE '%&#91;X&#93;%')
            ORDER BY nb.updated_at DESC, nb.id
            LIMIT ?1;
            """
            let stmt = try prepare(db, sql: sql)
            defer { sqlite3_finalize(stmt) }
            try bindInt64(db, stmt, index: 1, value: clampedLimit)
            return try readSearchHits(db, stmt: stmt)
        }
    }

    private func readSearchHits(_ db: OpaquePointer, stmt: OpaquePointer) throws -> [SearchHit] {
        var hits: [SearchHit] = []
        while true {
            let rc = sqlite3_step(stmt)
            if rc == SQLITE_ROW {
                let typeRaw = readText(stmt, col: 5) ?? ""
                guard let blockType = BlockType(rawValue: typeRaw) else {
                    throw SQLiteStoreError.validation("invalid BlockType '\(typeRaw)'")
                }
                let audioStart = max(0, sqlite3_column_int64(stmt, 7))
                hits.append(
                    SearchHit(
                        blockId: readText(stmt, col: 0) ?? "",
                        lectureId: readText(stmt, col: 1) ?? "",
                        courseId: readText(stmt, col: 2) ?? "",
                        lectureTitle: readText(stmt, col: 3) ?? "",
                        courseTitle: readText(stmt, col: 4) ?? "",
                        blockType: blockType,
                        snippet: readText(stmt, col: 6) ?? "",
                        audioStartMs: UInt64(audioStart),
                        rank: sqlite3_column_double(stmt, 8)
                    )
                )
            } else if rc == SQLITE_DONE {
                break
            } else {
                throw lastError(db, code: rc)
            }
        }
        return hits
    }

    // ========================================================================
    // Markdown Export
    // ========================================================================

    public func exportLectureMarkdown(lectureId: String) throws -> (title: String, markdown: String) {
        guard let (lecture, _) = try getLecture(lectureId) else {
            throw SQLiteStoreError.notFound("lecture '\(lectureId)' not found")
        }
        let blocks = try listBlocks(lectureId: lectureId)
        var lines: [String] = []
        lines.reserveCapacity(blocks.count + 2)
        lines.append("# \(lecture.title)")
        for block in blocks {
            let rendered: String
            switch block.type {
            case .h1: rendered = "# \(block.contentMd)"
            case .h2: rendered = "## \(block.contentMd)"
            case .h3: rendered = "### \(block.contentMd)"
            case .bullet: rendered = "- \(block.contentMd)"
            case .numbered: rendered = "1. \(block.contentMd)"
            case .callout: rendered = "> \(block.contentMd)"
            case .code:
                let lang = block.codeLang ?? ""
                rendered = "```\(lang)\n\(block.contentMd)\n```"
            case .math: rendered = "$$\n\(block.contentMd)\n$$"
            case .divider: rendered = "---"
            case .paragraph, .audioBookmark: rendered = block.contentMd
            }
            lines.append(rendered)
        }
        return (title: lecture.title, markdown: lines.joined(separator: "\n\n"))
    }

    // ========================================================================
    // Plain Non-Secret Preferences & Endpoint Config (Outside Keychain Vault)
    // ========================================================================

    public func getPreferences() throws -> StudioPreferences {
        try withDB { db in
            try getPreferencesUnlocked(db)
        }
    }

    public func updatePreferences(_ patch: StudioPreferencesPatch) throws -> StudioPreferences {
        try withDB { db in
            let current = try getPreferencesUnlocked(db)
            let next: StudioPreferences
            do {
                next = try current.applying(patch)
            } catch {
                throw SQLiteStoreError.validation(String(describing: error))
            }
            let sql = """
            UPDATE studio_preferences
            SET summary_style = ?1,
                custom_summary_prompt = ?2,
                final_review_depth = ?3,
                capture_pace = ?4,
                mic_sensitivity = ?5,
                noise_suppression = ?6,
                auto_record_meetings = ?7,
                save_local_audio_backup = ?8
            WHERE id = 1;
            """
            let stmt = try prepare(db, sql: sql)
            defer { sqlite3_finalize(stmt) }
            try bindText(db, stmt, index: 1, value: next.summaryStyle.rawValue)
            try bindText(db, stmt, index: 2, value: next.customSummaryPrompt)
            try bindText(db, stmt, index: 3, value: next.finalReviewDepth.rawValue)
            try bindText(db, stmt, index: 4, value: next.capturePace.rawValue)
            try bindInt64(db, stmt, index: 5, value: Int64(next.micSensitivity))
            try bindInt64(db, stmt, index: 6, value: next.noiseSuppression ? 1 : 0)
            try bindInt64(db, stmt, index: 7, value: next.autoRecordMeetings ? 1 : 0)
            try bindInt64(db, stmt, index: 8, value: next.saveLocalAudioBackup ? 1 : 0)
            try stepDone(db, stmt)
            return next
        }
    }

    public func getThemeAndEndpoint() throws -> (AppTheme, EndpointConfig) {
        try withDB { db in
            try getThemeAndEndpointUnlocked(db)
        }
    }

    public func setTheme(_ theme: AppTheme) throws {
        try withDB { db in
            let stmt = try prepare(db, sql: "UPDATE endpoint_config SET theme = ?1 WHERE id = 1;")
            defer { sqlite3_finalize(stmt) }
            try bindText(db, stmt, index: 1, value: theme.rawValue)
            try stepDone(db, stmt)
        }
    }

    public func updateEndpointConfig(_ patch: EndpointConfigPatch) throws -> EndpointConfig {
        try withDB { db in
            let (_, current) = try getThemeAndEndpointUnlocked(db)
            let next = current.applying(patch)
            guard EndpointConfig.validThinkingModes.contains(next.thinkingEffortMode),
                  next.customThinkingEffort.unicodeScalars.count <= 48 else {
                throw SQLiteStoreError.validation("invalid endpoint thinking effort")
            }
            let sql = """
            UPDATE endpoint_config
            SET base_url = ?1,
                live_model = ?2,
                consolidator_model = ?3,
                cf_access_client_id = ?4,
                thinking_effort_mode = ?5,
                custom_thinking_effort = ?6
            WHERE id = 1;
            """
            let stmt = try prepare(db, sql: sql)
            defer { sqlite3_finalize(stmt) }
            try bindText(db, stmt, index: 1, value: next.baseUrl)
            try bindText(db, stmt, index: 2, value: next.liveModel)
            try bindText(db, stmt, index: 3, value: next.consolidatorModel)
            try bindText(db, stmt, index: 4, value: next.cfAccessClientId)
            try bindText(db, stmt, index: 5, value: next.thinkingEffortMode)
            try bindText(db, stmt, index: 6, value: next.customThinkingEffort)
            try stepDone(db, stmt)
            return next
        }
    }

    // ========================================================================
    // Internal Schema, Locking, Binding & Row Mapping Helpers
    // ========================================================================

    private func withDB<T>(_ body: (OpaquePointer) throws -> T) throws -> T {
        try lock.withLock {
            guard let handle = db else {
                throw SQLiteStoreError.sqlite(code: SQLITE_MISUSE, message: "database handle closed")
            }
            return try body(handle)
        }
    }

    private func initPragmasAndSchema(_ db: OpaquePointer) throws {
        let ddl = """
        PRAGMA foreign_keys = ON;
        PRAGMA recursive_triggers = ON;
        PRAGMA journal_mode = WAL;
        PRAGMA synchronous = NORMAL;
        PRAGMA busy_timeout = 5000;

        CREATE TABLE IF NOT EXISTS courses (
            id TEXT PRIMARY KEY NOT NULL,
            title TEXT NOT NULL,
            color_hex TEXT NOT NULL,
            glossary_hint TEXT NOT NULL DEFAULT '',
            created_at INTEGER NOT NULL,
            updated_at INTEGER NOT NULL
        );

        CREATE TABLE IF NOT EXISTS lectures (
            id TEXT PRIMARY KEY NOT NULL,
            course_id TEXT NOT NULL REFERENCES courses(id) ON DELETE CASCADE,
            title TEXT NOT NULL,
            started_at INTEGER NOT NULL,
            ended_at INTEGER,
            duration_ms INTEGER NOT NULL DEFAULT 0,
            audio_path TEXT NOT NULL DEFAULT '',
            status TEXT NOT NULL CHECK (status IN ('RECORDING', 'PAUSED', 'COMPLETED')),
            revision INTEGER NOT NULL DEFAULT 0,
            anchor_block_id TEXT
        );

        CREATE INDEX IF NOT EXISTS idx_lectures_course_started
            ON lectures(course_id, started_at DESC);

        CREATE TABLE IF NOT EXISTS note_blocks (
            id TEXT PRIMARY KEY NOT NULL,
            lecture_id TEXT NOT NULL REFERENCES lectures(id) ON DELETE CASCADE,
            sort_key TEXT NOT NULL,
            block_type TEXT NOT NULL,
            content_md TEXT NOT NULL,
            code_lang TEXT,
            callout_kind TEXT,
            audio_start_ms INTEGER NOT NULL DEFAULT 0,
            audio_end_ms INTEGER NOT NULL DEFAULT 0,
            status TEXT NOT NULL CHECK (status IN ('draft', 'stable', 'retracted', 'user_locked')),
            superseded_by TEXT,
            revision INTEGER NOT NULL DEFAULT 1,
            updated_at INTEGER NOT NULL
        );

        CREATE INDEX IF NOT EXISTS idx_note_blocks_lecture_sort
            ON note_blocks(lecture_id, sort_key, id);

        CREATE VIRTUAL TABLE IF NOT EXISTS note_blocks_fts USING fts5(
            block_id UNINDEXED,
            lecture_id UNINDEXED,
            content_raw,
            content_folded,
            tokenize = 'unicode61 remove_diacritics 2 tokenchars ''_:#+-'''
        );

        CREATE TRIGGER IF NOT EXISTS note_blocks_fts_ai
        AFTER INSERT ON note_blocks
        WHEN new.status != 'retracted'
        BEGIN
            INSERT INTO note_blocks_fts(block_id, lecture_id, content_raw, content_folded)
            VALUES (
                new.id,
                new.lecture_id,
                new.content_md,
                replace(replace(new.content_md, 'đ', 'd'), 'Đ', 'D')
            );
        END;

        CREATE TRIGGER IF NOT EXISTS note_blocks_fts_au
        AFTER UPDATE ON note_blocks
        BEGIN
            DELETE FROM note_blocks_fts WHERE block_id = old.id;
            INSERT INTO note_blocks_fts(block_id, lecture_id, content_raw, content_folded)
            SELECT
                new.id,
                new.lecture_id,
                new.content_md,
                replace(replace(new.content_md, 'đ', 'd'), 'Đ', 'D')
            WHERE new.status != 'retracted';
        END;

        CREATE TRIGGER IF NOT EXISTS note_blocks_fts_ad
        AFTER DELETE ON note_blocks
        BEGIN
            DELETE FROM note_blocks_fts WHERE block_id = old.id;
        END;

        CREATE TABLE IF NOT EXISTS studio_preferences (
            id INTEGER PRIMARY KEY CHECK (id = 1),
            summary_style TEXT NOT NULL,
            custom_summary_prompt TEXT NOT NULL,
            final_review_depth TEXT NOT NULL,
            capture_pace TEXT NOT NULL,
            mic_sensitivity INTEGER NOT NULL CHECK (mic_sensitivity BETWEEN 0 AND 100),
            noise_suppression INTEGER NOT NULL,
            auto_record_meetings INTEGER NOT NULL,
            save_local_audio_backup INTEGER NOT NULL
        );

        CREATE TABLE IF NOT EXISTS endpoint_config (
            id INTEGER PRIMARY KEY CHECK (id = 1),
            theme TEXT NOT NULL CHECK (theme IN ('light', 'dark')),
            base_url TEXT NOT NULL,
            live_model TEXT NOT NULL,
            consolidator_model TEXT NOT NULL,
            cf_access_client_id TEXT NOT NULL,
            thinking_effort_mode TEXT NOT NULL DEFAULT 'model-default',
            custom_thinking_effort TEXT NOT NULL DEFAULT ''
        );

        CREATE TABLE IF NOT EXISTS sync_outbox (
            client_op_id TEXT PRIMARY KEY NOT NULL,
            domain TEXT NOT NULL,
            op TEXT NOT NULL,
            payload_json TEXT NOT NULL,
            created_at INTEGER NOT NULL,
            synced_at INTEGER
        );
        """
        try execUnlocked(db, sql: ddl)

        let columnsStmt = try prepare(db, sql: "PRAGMA table_info(endpoint_config);")
        var endpointColumns = Set<String>()
        while sqlite3_step(columnsStmt) == SQLITE_ROW {
            endpointColumns.insert(readText(columnsStmt, col: 1) ?? "")
        }
        sqlite3_finalize(columnsStmt)
        if !endpointColumns.contains("thinking_effort_mode") {
            try execUnlocked(db, sql: "ALTER TABLE endpoint_config ADD COLUMN thinking_effort_mode TEXT NOT NULL DEFAULT 'model-default';")
        }
        if !endpointColumns.contains("custom_thinking_effort") {
            try execUnlocked(db, sql: "ALTER TABLE endpoint_config ADD COLUMN custom_thinking_effort TEXT NOT NULL DEFAULT '';")
        }

        let defaults = StudioPreferences.defaultValue
        let seedPrefsSql = """
        INSERT OR IGNORE INTO studio_preferences (
            id, summary_style, custom_summary_prompt, final_review_depth,
            capture_pace, mic_sensitivity, noise_suppression,
            auto_record_meetings, save_local_audio_backup
        ) VALUES (1, ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8);
        """
        let prefsStmt = try prepare(db, sql: seedPrefsSql)
        defer { sqlite3_finalize(prefsStmt) }
        try bindText(db, prefsStmt, index: 1, value: defaults.summaryStyle.rawValue)
        try bindText(db, prefsStmt, index: 2, value: defaults.customSummaryPrompt)
        try bindText(db, prefsStmt, index: 3, value: defaults.finalReviewDepth.rawValue)
        try bindText(db, prefsStmt, index: 4, value: defaults.capturePace.rawValue)
        try bindInt64(db, prefsStmt, index: 5, value: Int64(defaults.micSensitivity))
        try bindInt64(db, prefsStmt, index: 6, value: defaults.noiseSuppression ? 1 : 0)
        try bindInt64(db, prefsStmt, index: 7, value: defaults.autoRecordMeetings ? 1 : 0)
        try bindInt64(db, prefsStmt, index: 8, value: defaults.saveLocalAudioBackup ? 1 : 0)
        try stepDone(db, prefsStmt)

        let endpointStmt = try prepare(
            db,
            sql: """
            INSERT OR IGNORE INTO endpoint_config (
                id, theme, base_url, live_model, consolidator_model, cf_access_client_id
            ) VALUES (1, 'light', '', ?1, ?2, '');
            """
        )
        defer { sqlite3_finalize(endpointStmt) }
        try bindText(db, endpointStmt, index: 1, value: EndpointConfig.defaultModel)
        try bindText(db, endpointStmt, index: 2, value: EndpointConfig.defaultModel)
        try stepDone(db, endpointStmt)

        let backfillEndpointStmt = try prepare(
            db,
            sql: """
            UPDATE endpoint_config
            SET live_model = ?1,
                consolidator_model = ?2
            WHERE id = 1
              AND base_url = ''
              AND live_model = ''
              AND consolidator_model = '';
            """
        )
        defer { sqlite3_finalize(backfillEndpointStmt) }
        try bindText(db, backfillEndpointStmt, index: 1, value: EndpointConfig.defaultModel)
        try bindText(db, backfillEndpointStmt, index: 2, value: EndpointConfig.defaultModel)
        try stepDone(db, backfillEndpointStmt)
    }

    private func inTransaction<T>(_ db: OpaquePointer, _ body: () throws -> T) throws -> T {
        try execUnlocked(db, sql: "BEGIN IMMEDIATE;")
        do {
            let result = try body()
            try execUnlocked(db, sql: "COMMIT;")
            return result
        } catch {
            _ = try? execUnlocked(db, sql: "ROLLBACK;")
            throw error
        }
    }

    private func execUnlocked(_ db: OpaquePointer, sql: String) throws {
        var errMsg: UnsafeMutablePointer<CChar>?
        let rc = sqlite3_exec(db, sql, nil, nil, &errMsg)
        if rc != SQLITE_OK {
            let msg = errMsg.map { String(cString: $0) } ?? (sqlite3_errmsg(db).map { String(cString: $0) } ?? "SQLite exec error")
            if let errMsg { sqlite3_free(errMsg) }
            throw SQLiteStoreError.sqlite(code: rc, message: msg)
        }
    }

    private func prepare(_ db: OpaquePointer, sql: String) throws -> OpaquePointer {
        var stmt: OpaquePointer?
        let rc = sqlite3_prepare_v2(db, sql, -1, &stmt, nil)
        guard rc == SQLITE_OK, let prepared = stmt else {
            throw lastError(db, code: rc)
        }
        return prepared
    }

    private func stepDone(_ db: OpaquePointer, _ stmt: OpaquePointer) throws {
        let rc = sqlite3_step(stmt)
        guard rc == SQLITE_DONE else {
            throw lastError(db, code: rc)
        }
    }

    private func lastError(_ db: OpaquePointer, code: Int32? = nil) -> SQLiteStoreError {
        let rc = code ?? sqlite3_errcode(db)
        let msg = sqlite3_errmsg(db).map { String(cString: $0) } ?? "SQLite error"
        return .sqlite(code: rc, message: msg)
    }

    private func bindText(_ db: OpaquePointer, _ stmt: OpaquePointer, index: Int32, value: String) throws {
        let rc: Int32
        if value.isEmpty {
            rc = sqlite3_bind_text(stmt, index, "", 0, sqliteTransient)
        } else {
            let bytes = Array(value.utf8)
            guard bytes.count <= Int(Int32.max) else {
                throw SQLiteStoreError.validation("UTF-8 string exceeds SQLite bind length limit")
            }
            rc = bytes.withUnsafeBytes { rawBuf in
                guard let base = rawBuf.baseAddress else {
                    return sqlite3_bind_text(stmt, index, "", 0, sqliteTransient)
                }
                return sqlite3_bind_text(
                    stmt,
                    index,
                    base.assumingMemoryBound(to: CChar.self),
                    Int32(bytes.count),
                    sqliteTransient
                )
            }
        }
        guard rc == SQLITE_OK else { throw lastError(db, code: rc) }
    }

    private func bindOptionalText(_ db: OpaquePointer, _ stmt: OpaquePointer, index: Int32, value: String?) throws {
        if let value {
            try bindText(db, stmt, index: index, value: value)
        } else {
            let rc = sqlite3_bind_null(stmt, index)
            guard rc == SQLITE_OK else { throw lastError(db, code: rc) }
        }
    }

    private func bindInt64(_ db: OpaquePointer, _ stmt: OpaquePointer, index: Int32, value: Int64) throws {
        let rc = sqlite3_bind_int64(stmt, index, value)
        guard rc == SQLITE_OK else { throw lastError(db, code: rc) }
    }

    private func bindOptionalInt64(_ db: OpaquePointer, _ stmt: OpaquePointer, index: Int32, value: Int64?) throws {
        if let value {
            try bindInt64(db, stmt, index: index, value: value)
        } else {
            let rc = sqlite3_bind_null(stmt, index)
            guard rc == SQLITE_OK else { throw lastError(db, code: rc) }
        }
    }

    private func readText(_ stmt: OpaquePointer, col: Int32) -> String? {
        if sqlite3_column_type(stmt, col) == SQLITE_NULL {
            return nil
        }
        guard let ptr = sqlite3_column_text(stmt, col) else {
            return ""
        }
        let byteLen = Int(sqlite3_column_bytes(stmt, col))
        if byteLen == 0 { return "" }
        let data = Data(bytes: ptr, count: byteLen)
        return String(decoding: data, as: UTF8.self)
    }

    private func readOptionalInt64(_ stmt: OpaquePointer, col: Int32) -> Int64? {
        if sqlite3_column_type(stmt, col) == SQLITE_NULL {
            return nil
        }
        return sqlite3_column_int64(stmt, col)
    }

    private func clampUInt64ToInt64(_ value: UInt64) -> Int64 {
        value > UInt64(Int64.max) ? Int64.max : Int64(value)
    }

    private func readCourseRow(_ stmt: OpaquePointer) -> Course {
        Course(
            id: readText(stmt, col: 0) ?? "",
            title: readText(stmt, col: 1) ?? "",
            colorHex: readText(stmt, col: 2) ?? "",
            glossaryHint: readText(stmt, col: 3) ?? "",
            createdAt: sqlite3_column_int64(stmt, 4),
            updatedAt: sqlite3_column_int64(stmt, 5)
        )
    }

    private func readLectureRow(_ stmt: OpaquePointer) throws -> Lecture {
        let statusRaw = readText(stmt, col: 7) ?? ""
        guard let status = LectureStatus(rawValue: statusRaw) else {
            throw SQLiteStoreError.validation("invalid LectureStatus '\(statusRaw)'")
        }
        let duration = max(0, sqlite3_column_int64(stmt, 5))
        return Lecture(
            id: readText(stmt, col: 0) ?? "",
            courseId: readText(stmt, col: 1) ?? "",
            title: readText(stmt, col: 2) ?? "",
            startedAt: sqlite3_column_int64(stmt, 3),
            endedAt: readOptionalInt64(stmt, col: 4),
            durationMs: UInt64(duration),
            audioPath: readText(stmt, col: 6) ?? "",
            status: status
        )
    }

    private func readBlockRow(_ stmt: OpaquePointer) throws -> NoteBlock {
        let typeRaw = readText(stmt, col: 3) ?? ""
        guard let blockType = BlockType(rawValue: typeRaw) else {
            throw SQLiteStoreError.validation("invalid BlockType '\(typeRaw)'")
        }
        let calloutKind: CalloutKind?
        if let rawCallout = readText(stmt, col: 6) {
            guard let parsed = CalloutKind(rawValue: rawCallout) else {
                throw SQLiteStoreError.validation("invalid CalloutKind '\(rawCallout)'")
            }
            calloutKind = parsed
        } else {
            calloutKind = nil
        }
        let statusRaw = readText(stmt, col: 9) ?? ""
        guard let status = BlockStatus(rawValue: statusRaw) else {
            throw SQLiteStoreError.validation("invalid BlockStatus '\(statusRaw)'")
        }
        let audioStart = max(0, sqlite3_column_int64(stmt, 7))
        let audioEnd = max(0, sqlite3_column_int64(stmt, 8))
        let rev = max(1, sqlite3_column_int64(stmt, 11))
        return NoteBlock(
            id: readText(stmt, col: 0) ?? "",
            lectureId: readText(stmt, col: 1) ?? "",
            sortKey: readText(stmt, col: 2) ?? "",
            type: blockType,
            contentMd: readText(stmt, col: 4) ?? "",
            codeLang: readText(stmt, col: 5),
            calloutKind: calloutKind,
            audioStartMs: UInt64(audioStart),
            audioEndMs: UInt64(audioEnd),
            status: status,
            supersededBy: readText(stmt, col: 10),
            revision: UInt64(rev),
            updatedAt: sqlite3_column_int64(stmt, 12)
        )
    }

    private func bindBlock(_ db: OpaquePointer, _ stmt: OpaquePointer, block: NoteBlock) throws {
        try bindText(db, stmt, index: 1, value: block.id)
        try bindText(db, stmt, index: 2, value: block.lectureId)
        try bindText(db, stmt, index: 3, value: block.sortKey)
        try bindText(db, stmt, index: 4, value: block.type.rawValue)
        try bindText(db, stmt, index: 5, value: block.contentMd)
        try bindOptionalText(db, stmt, index: 6, value: block.codeLang)
        try bindOptionalText(db, stmt, index: 7, value: block.calloutKind?.rawValue)
        try bindInt64(db, stmt, index: 8, value: clampUInt64ToInt64(block.audioStartMs))
        try bindInt64(db, stmt, index: 9, value: clampUInt64ToInt64(block.audioEndMs))
        try bindText(db, stmt, index: 10, value: block.status.rawValue)
        try bindOptionalText(db, stmt, index: 11, value: block.supersededBy)
        try bindInt64(db, stmt, index: 12, value: clampUInt64ToInt64(block.revision))
        try bindInt64(db, stmt, index: 13, value: block.updatedAt)
    }

    private func requireLectureRevisionUnlocked(_ db: OpaquePointer, lectureId: String) throws -> UInt64 {
        let stmt = try prepare(db, sql: "SELECT revision FROM lectures WHERE id = ?1;")
        defer { sqlite3_finalize(stmt) }
        try bindText(db, stmt, index: 1, value: lectureId)
        let rc = sqlite3_step(stmt)
        if rc == SQLITE_ROW {
            return UInt64(max(0, sqlite3_column_int64(stmt, 0)))
        }
        if rc == SQLITE_DONE {
            throw SQLiteStoreError.notFound("lecture '\(lectureId)' not found")
        }
        throw lastError(db, code: rc)
    }

    private func setLectureRevisionUnlocked(_ db: OpaquePointer, lectureId: String, revision: UInt64) throws {
        let stmt = try prepare(db, sql: "UPDATE lectures SET revision = ?2 WHERE id = ?1;")
        defer { sqlite3_finalize(stmt) }
        try bindText(db, stmt, index: 1, value: lectureId)
        try bindInt64(db, stmt, index: 2, value: clampUInt64ToInt64(revision))
        try stepDone(db, stmt)
    }

    private func listSortKeysUnlocked(_ db: OpaquePointer, lectureId: String) throws -> [(id: String, sortKey: String)] {
        let sql = """
        SELECT id, sort_key
        FROM note_blocks
        WHERE lecture_id = ?1 AND status != 'retracted'
        ORDER BY sort_key ASC, id ASC;
        """
        let stmt = try prepare(db, sql: sql)
        defer { sqlite3_finalize(stmt) }
        try bindText(db, stmt, index: 1, value: lectureId)
        var out: [(id: String, sortKey: String)] = []
        while true {
            let rc = sqlite3_step(stmt)
            if rc == SQLITE_ROW {
                out.append((id: readText(stmt, col: 0) ?? "", sortKey: readText(stmt, col: 1) ?? ""))
            } else if rc == SQLITE_DONE {
                break
            } else {
                throw lastError(db, code: rc)
            }
        }
        return out
    }

    private func checkExistingBlockOwnerUnlocked(
        _ db: OpaquePointer,
        blockId: String,
        expectedLectureId: String
    ) throws -> ExistingBlockState {
        let stmt = try prepare(db, sql: "SELECT lecture_id, status FROM note_blocks WHERE id = ?1;")
        defer { sqlite3_finalize(stmt) }
        try bindText(db, stmt, index: 1, value: blockId)
        let rc = sqlite3_step(stmt)
        if rc == SQLITE_DONE {
            return .absent
        }
        guard rc == SQLITE_ROW else {
            throw lastError(db, code: rc)
        }
        let ownerLectureId = readText(stmt, col: 0) ?? ""
        let statusRaw = readText(stmt, col: 1) ?? ""
        if ownerLectureId != expectedLectureId {
            return .foreignLecture
        }
        if statusRaw == BlockStatus.userLocked.rawValue {
            return .userLocked
        }
        return .mutable
    }

    private func upsertBlockWithCASUnlocked(_ db: OpaquePointer, block: NoteBlock) throws {
        let sql = """
        INSERT INTO note_blocks (
            id, lecture_id, sort_key, block_type, content_md, code_lang,
            callout_kind, audio_start_ms, audio_end_ms, status, superseded_by,
            revision, updated_at
        ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)
        ON CONFLICT(id) DO UPDATE SET
            sort_key = excluded.sort_key,
            block_type = excluded.block_type,
            content_md = excluded.content_md,
            code_lang = excluded.code_lang,
            callout_kind = excluded.callout_kind,
            audio_start_ms = excluded.audio_start_ms,
            audio_end_ms = excluded.audio_end_ms,
            status = excluded.status,
            superseded_by = excluded.superseded_by,
            revision = excluded.revision,
            updated_at = excluded.updated_at
        WHERE note_blocks.status != 'user_locked'
          AND note_blocks.lecture_id = excluded.lecture_id;
        """
        let stmt = try prepare(db, sql: sql)
        defer { sqlite3_finalize(stmt) }
        try bindBlock(db, stmt, block: block)
        try stepDone(db, stmt)
    }

    private func getPreferencesUnlocked(_ db: OpaquePointer) throws -> StudioPreferences {
        let sql = """
        SELECT
            summary_style, custom_summary_prompt, final_review_depth,
            capture_pace, mic_sensitivity, noise_suppression,
            auto_record_meetings, save_local_audio_backup
        FROM studio_preferences
        WHERE id = 1;
        """
        let stmt = try prepare(db, sql: sql)
        defer { sqlite3_finalize(stmt) }
        let rc = sqlite3_step(stmt)
        guard rc == SQLITE_ROW else {
            throw lastError(db, code: rc)
        }
        let summaryRaw = readText(stmt, col: 0) ?? ""
        let reviewRaw = readText(stmt, col: 2) ?? ""
        let paceRaw = readText(stmt, col: 3) ?? ""
        guard let summaryStyle = NoteSummaryStyle(rawValue: summaryRaw),
              let finalReviewDepth = FinalReviewDepth(rawValue: reviewRaw),
              let capturePace = CapturePace(rawValue: paceRaw) else {
            throw SQLiteStoreError.validation("corrupted studio_preferences enum value")
        }
        return StudioPreferences(
            summaryStyle: summaryStyle,
            customSummaryPrompt: readText(stmt, col: 1) ?? "",
            finalReviewDepth: finalReviewDepth,
            capturePace: capturePace,
            micSensitivity: Int(sqlite3_column_int64(stmt, 4)),
            noiseSuppression: sqlite3_column_int64(stmt, 5) != 0,
            autoRecordMeetings: sqlite3_column_int64(stmt, 6) != 0,
            saveLocalAudioBackup: sqlite3_column_int64(stmt, 7) != 0
        )
    }

    private func getThemeAndEndpointUnlocked(_ db: OpaquePointer) throws -> (AppTheme, EndpointConfig) {
        let sql = """
        SELECT theme, base_url, live_model, consolidator_model, cf_access_client_id, thinking_effort_mode, custom_thinking_effort
        FROM endpoint_config
        WHERE id = 1;
        """
        let stmt = try prepare(db, sql: sql)
        defer { sqlite3_finalize(stmt) }
        let rc = sqlite3_step(stmt)
        guard rc == SQLITE_ROW else {
            throw lastError(db, code: rc)
        }
        let themeRaw = readText(stmt, col: 0) ?? ""
        guard let theme = AppTheme(rawValue: themeRaw) else {
            throw SQLiteStoreError.validation("invalid AppTheme '\(themeRaw)'")
        }
        let endpoint = EndpointConfig(
            baseUrl: readText(stmt, col: 1) ?? "",
            liveModel: readText(stmt, col: 2) ?? "",
            consolidatorModel: readText(stmt, col: 3) ?? "",
            cfAccessClientId: readText(stmt, col: 4) ?? "",
            thinkingEffortMode: readText(stmt, col: 5) ?? "model-default",
            customThinkingEffort: readText(stmt, col: 6) ?? ""
        )
        return (theme, endpoint)
    }
}
