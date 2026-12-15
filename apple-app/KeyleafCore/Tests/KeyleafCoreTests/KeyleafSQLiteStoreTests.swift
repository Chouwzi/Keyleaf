import Foundation
import SQLite3
import XCTest
import KeyleafCore

final class KeyleafSQLiteStoreTests: XCTestCase {
    func testPrivacyChoicesSurviveNewLoopbackOriginAndCanBeCleared() throws {
        let suite = "keyleaf-note-privacy-test-\(UUID())"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        let initial = NotePrivacyStorage(defaults: defaults)
        let settings = #"{"marked":["previous"],"publicIds":[],"unrelated":"omit this"}"#
        XCTAssertEqual(initial.save(["lectureId": "lecture", "settings": settings]), "lecture")
        XCTAssertNil(initial.save([
            "lectureId": "lecture",
            "settings": #"{"marked":["previous"],"publicIds":["previous"]}"#,
        ]))

        let reopened = NotePrivacyStorage(defaults: defaults)
        let origin = LoopbackOriginSpec(port: 50123, launchToken: "another-token")
        func snapshot(at origin: LoopbackOriginSpec) throws -> [String: String] {
            let script = try XCTUnwrap(reopened.bootstrapScript(origin: origin))
            let encoded = try XCTUnwrap(script.components(separatedBy: "atob(\"").last?.split(separator: "\"").first)
            let bytes = try XCTUnwrap(Data(base64Encoded: String(encoded)))
            let payload = try XCTUnwrap(JSONSerialization.jsonObject(with: bytes) as? [String: Any])
            XCTAssertEqual(payload["url"] as? String, origin.baseURL?.absoluteString)
            return try XCTUnwrap(payload["snapshots"] as? [String: String])
        }
        let reopenedSettings = try XCTUnwrap(snapshot(at: origin)["lecture"])
        let decoded = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(reopenedSettings.utf8)) as? [String: Any])
        XCTAssertEqual(decoded["marked"] as? [String], ["previous"])
        XCTAssertNil(decoded["unrelated"])
        XCTAssertNotNil(reopened.save([
            "lectureId": "lecture",
            "settings": #"{"marked":["previous","replacement"],"publicIds":[]}"#,
        ]))
        let refreshedSettings = try XCTUnwrap(snapshot(at: origin)["lecture"])
        let refreshed = try XCTUnwrap(
            JSONSerialization.jsonObject(with: Data(refreshedSettings.utf8)) as? [String: Any]
        )
        XCTAssertEqual(refreshed["marked"] as? [String], ["previous", "replacement"])
        let nextOrigin = LoopbackOriginSpec(port: 50124, launchToken: "next-token")
        XCTAssertEqual(try snapshot(at: nextOrigin), try snapshot(at: origin))
        XCTAssertNotNil(reopened.save(["lectureId": "lecture", "settings": NSNull()]))
        XCTAssertTrue(try snapshot(at: nextOrigin).isEmpty)
    }

    func testPrivacyStorageRejectsOversizedAdditionsAndStillAllowsDeletion() throws {
        let suite = "keyleaf-note-privacy-limit-\(UUID())"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        let storage = NotePrivacyStorage(defaults: defaults)
        let halfway = String(repeating: "a", count: 550_000)
        let settings = #"{"marked":["\#(halfway)"],"publicIds":[]}"#
        XCTAssertNotNil(storage.save(["lectureId": "first", "settings": settings]))
        XCTAssertNil(storage.save(["lectureId": "second", "settings": settings]))
        XCTAssertNil(storage.save(["lectureId": String(repeating: "x", count: 1025), "settings": settings]))
        XCTAssertNotNil(storage.save(["lectureId": "first", "settings": NSNull()]))
        XCTAssertNotNil(storage.save(["lectureId": "second", "settings": settings]))
    }

    func testSpotlightOmitsPrivateReplacementTextAndKeywords() throws {
        let suite = "keyleaf-note-privacy-spotlight-\(UUID())"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        let privacy = NotePrivacyStorage(defaults: defaults)
        let lecture = Lecture(
            id: "lecture", courseId: "course", title: "Class", startedAt: 0, endedAt: 1,
            durationMs: 1, audioPath: "", status: .completed
        )
        func block(_ id: String, _ text: String, supersededBy: String? = nil) -> NoteBlock {
            NoteBlock(
                id: id, lectureId: lecture.id, sortKey: "V", type: .paragraph, contentMd: text,
                codeLang: nil, calloutKind: nil, audioStartMs: 0, audioEndMs: 0,
                status: supersededBy == nil ? .stable : .retracted, supersededBy: supersededBy,
                revision: 1, updatedAt: 1
            )
        }
        let notes = [
            block("original", "", supersededBy: "rewritten"),
            block("rewritten", "", supersededBy: "latest"),
            block("latest", "Confidential budget"),
            block("public", "Public agenda"),
        ]
        let marked = #"{"marked":["original"],"publicIds":[]}"#
        XCTAssertEqual(privacy.save(["lectureId": lecture.id, "settings": marked]), lecture.id)
        XCTAssertEqual(privacy.savedLectureIDs(), [lecture.id])

        let payload = try SpotlightPayloadBuilder.build(
            lecture: lecture, courseTitle: "Workshop", blocks: privacy.publicBlocks(for: lecture.id, from: notes)
        )
        XCTAssertEqual(payload.contentDescription, "Public agenda")
        XCTAssertFalse(payload.keywords.map { $0.lowercased() }.contains("confidential"))
        let unmarked = #"{"marked":["original"],"publicIds":["latest"]}"#
        XCTAssertNotNil(privacy.save(["lectureId": lecture.id, "settings": unmarked]))
        XCTAssertEqual(privacy.publicBlocks(for: lecture.id, from: notes).map(\.id), ["latest", "public"])

        defaults.set([lecture.id: "unreadable"], forKey: "keyleaf.privateNotes.v1")
        XCTAssertTrue(privacy.publicBlocks(for: lecture.id, from: notes).isEmpty)
    }

    private func seedCourseAndLecture(_ store: KeyleafSQLiteStore) throws {
        try store.upsertCourse(
            Course(
                id: "c_math",
                title: "Toán rời rạc",
                colorHex: "#2563EB",
                glossaryHint: "Định lý, C++",
                createdAt: 1_700_000_000_000,
                updatedAt: 1_700_000_000_000
            )
        )
        try store.upsertLecture(
            Lecture(
                id: "l_1",
                courseId: "c_math",
                title: "Tuần 1 - Định lý đồ thị",
                startedAt: 1_700_000_100_000,
                endedAt: nil,
                durationMs: 60_000,
                audioPath: "/tmp/l_1.ogg",
                status: .completed
            )
        )
    }

    func testWALModeOnDiskAndVietnameseFTS5FoldingAndTokenchars() throws {
        let tmpDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("keyleaf-sqlite-test-\(UUID().uuidString)", isDirectory: true)
        defer { try? FileManager.default.removeItem(at: tmpDir) }
        let dbURL = tmpDir.appendingPathComponent("keyleaf.sqlite3")

        let store = try KeyleafSQLiteStore.open(url: dbURL)
        XCTAssertEqual(try store.journalMode().lowercased(), "wal")
        XCTAssertFalse(try store.sqliteVersion().isEmpty)

        try seedCourseAndLecture(store)
        _ = try store.createBlockLocal(
            lectureId: "l_1",
            blockId: "b_vi",
            afterBlockId: nil,
            blockType: .paragraph,
            contentMd: "Định lý đồ thị Euler và cấu trúc C++ std::vector với foo_bar #exam-tip",
            codeLang: nil,
            calloutKind: nil,
            audioStartMs: 1_200,
            audioEndMs: 4_800,
            nowMs: 1_700_000_200_000
        )

        // Vietnamese đ/Đ -> d/D and diacritics-insensitive search
        for query in ["dinh ly", "do thi", "Định lý", "đồ thị", "C++", "std::vector", "foo_bar", "#exam-tip"] {
            let hits = try store.searchBlocks(rawQuery: query)
            XCTAssertEqual(hits.count, 1, "Expected 1 hit for query '\(query)'")
            XCTAssertEqual(hits.first?.blockId, "b_vi")
        }

        // Unsafe FTS5 syntax characters and operators never throw SQL errors
        XCTAssertEqual(try store.searchBlocks(rawQuery: "\"unclosed quote").count, 0)
        XCTAssertEqual(try store.searchBlocks(rawQuery: "NOT OR NEAR ( ) ***").count, 0)
        XCTAssertEqual(try store.searchBlocks(rawQuery: "   ---   ").count, 0)

        // Deleting lecture cleans FTS5 index
        XCTAssertTrue(try store.deleteLecture("l_1"))
        XCTAssertEqual(try store.searchBlocks(rawQuery: "dinh ly").count, 0)
    }

    func testSearchTaskBlocksFiltersExactMarkersTypesAndRetractedRows() throws {
        let store = try KeyleafSQLiteStore.openInMemory()
        try seedCourseAndLecture(store)
        let fullMarkdown = "Intro &#91; &#93; review\n- [X] Finish review"
        for (blockId, type, content) in [
            ("task", BlockType.paragraph, fullMarkdown),
            ("escaped-task", BlockType.bullet, "Review &#91;x&#93; escaped task"),
            ("false-numeric", BlockType.paragraph, "Literal &#91;1&#93; is not a task"),
            ("false-letter", BlockType.paragraph, "Literal &#91;a&#93; is not a task"),
            ("code-task", BlockType.code, "- [ ] Code example"),
            ("removed-task", BlockType.paragraph, "- [ ] Removed task"),
        ] {
            _ = try store.createBlockLocal(
                lectureId: "l_1",
                blockId: blockId,
                afterBlockId: nil,
                blockType: type,
                contentMd: content,
                codeLang: nil,
                calloutKind: nil,
                audioStartMs: 0,
                audioEndMs: 0,
                nowMs: 1_700_000_200_000
            )
        }
        _ = try store.deleteBlockLocal(lectureId: "l_1", blockId: "removed-task", nowMs: 1_700_000_300_000)

        let hits = try store.searchTaskBlocks()
        XCTAssertEqual(Set(hits.map(\.blockId)), Set(["task", "escaped-task"]))
        XCTAssertEqual(hits.first(where: { $0.blockId == "task" })?.snippet, fullMarkdown)
    }

    func testReconcileRemotePreservesUserLockedRejectsCrossLectureAndInvalidSortKeys() throws {
        let store = try KeyleafSQLiteStore.openInMemory()
        try seedCourseAndLecture(store)
        try store.upsertLecture(
            Lecture(
                id: "l_2",
                courseId: "c_math",
                title: "Tuần 2 - Cây bao trùm",
                startedAt: 1_700_000_500_000,
                endedAt: nil,
                durationMs: 30_000,
                audioPath: "/tmp/l_2.ogg",
                status: .completed
            )
        )

        // Create a local user_locked block in l_1 and a mutable AI draft block in l_1
        let (lockedBlock, _) = try store.createBlockLocal(
            lectureId: "l_1",
            blockId: "b_locked",
            afterBlockId: nil,
            blockType: .paragraph,
            contentMd: "My locked student notes",
            codeLang: nil,
            calloutKind: nil,
            audioStartMs: 0,
            audioEndMs: 0,
            nowMs: 1_700_000_200_000
        )
        XCTAssertEqual(lockedBlock.status, .userLocked)

        let aiBlock = NoteBlock(
            id: "b_ai",
            lectureId: "l_1",
            sortKey: "W",
            type: .paragraph,
            contentMd: "AI draft block",
            codeLang: nil,
            calloutKind: nil,
            audioStartMs: 500,
            audioEndMs: 1_500,
            status: .draft,
            supersededBy: nil,
            revision: 1,
            updatedAt: 1_700_000_250_000
        )
        let seedReport = try store.reconcileRemote(
            lectureId: "l_1",
            deltas: [.insert(block: aiBlock)],
            nowMs: 1_700_000_250_000
        )
        XCTAssertEqual(seedReport.appliedCount, 1)

        // Remote attempts to overwrite, retract, and replace b_locked while updating b_ai
        let overwriteLocked = NoteBlock(
            id: "b_locked",
            lectureId: "l_1",
            sortKey: "V",
            type: .paragraph,
            contentMd: "AI tried to overwrite user edit!",
            codeLang: nil,
            calloutKind: nil,
            audioStartMs: 0,
            audioEndMs: 0,
            status: .stable,
            supersededBy: nil,
            revision: 99,
            updatedAt: 1_700_000_300_000
        )
        let replacementForLocked = NoteBlock(
            id: "b_repl",
            lectureId: "l_1",
            sortKey: "VV",
            type: .paragraph,
            contentMd: "Replacement block",
            codeLang: nil,
            calloutKind: nil,
            audioStartMs: 0,
            audioEndMs: 0,
            status: .stable,
            supersededBy: nil,
            revision: 2,
            updatedAt: 1_700_000_300_000
        )
        let updatedAI = NoteBlock(
            id: "b_ai",
            lectureId: "l_1",
            sortKey: "W",
            type: .paragraph,
            contentMd: "AI stabilized block",
            codeLang: nil,
            calloutKind: nil,
            audioStartMs: 500,
            audioEndMs: 1_500,
            status: .stable,
            supersededBy: nil,
            revision: 2,
            updatedAt: 1_700_000_300_000
        )

        let report = try store.reconcileRemote(
            lectureId: "l_1",
            deltas: [
                .update(block: overwriteLocked),
                .retract(blockId: "b_locked"),
                .replace(retractedBlockId: "b_locked", replacement: replacementForLocked),
                .update(block: updatedAI),
            ],
            nowMs: 1_700_000_300_000
        )
        XCTAssertEqual(report.appliedCount, 1)
        XCTAssertEqual(report.skippedUserLocked, ["b_locked", "b_locked", "b_locked"])
        XCTAssertEqual(try store.getBlock("b_locked")?.contentMd, "My locked student notes")
        XCTAssertEqual(try store.getBlock("b_locked")?.status, .userLocked)
        XCTAssertNil(try store.getBlock("b_repl"))
        XCTAssertEqual(try store.getBlock("b_ai")?.contentMd, "AI stabilized block")

        let replaceReport = try store.reconcileRemote(
            lectureId: "l_1",
            deltas: [.replace(retractedBlockId: "b_ai", replacement: replacementForLocked)],
            nowMs: 1_700_000_300_001
        )
        XCTAssertEqual(replaceReport.appliedCount, 1)
        let history = try store.listBlocks(lectureId: "l_1", includeReplacementHistory: true)
        let replaced = try XCTUnwrap(history.first(where: { $0.id == "b_ai" }))
        XCTAssertEqual(replaced.status, .retracted)
        XCTAssertEqual(replaced.supersededBy, "b_repl")
        XCTAssertEqual(replaced.contentMd, "")
        XCTAssertFalse(try store.listBlocks(lectureId: "l_1").contains(where: { $0.id == "b_ai" }))

        // Invalid remote sortKey rejected cleanly
        let badSortBlock = NoteBlock(
            id: "b_bad_sort",
            lectureId: "l_1",
            sortKey: "A0",
            type: .paragraph,
            contentMd: "Bad key",
            codeLang: nil,
            calloutKind: nil,
            audioStartMs: 0,
            audioEndMs: 0,
            status: .stable,
            supersededBy: nil,
            revision: 1,
            updatedAt: 1_700_000_400_000
        )
        XCTAssertThrowsError(
            try store.reconcileRemote(lectureId: "l_1", deltas: [.insert(block: badSortBlock)], nowMs: 1_700_000_400_000)
        ) { err in
            guard case SQLiteStoreError.validation = err else {
                XCTFail("Expected validation error for invalid sortKey, got \(err)")
                return
            }
        }

        // Overlong remote sortKey (> 128 bytes) rejected cleanly to prevent sortKeyExhausted poisoning
        let overlongSortBlock = NoteBlock(
            id: "b_overlong_sort",
            lectureId: "l_1",
            sortKey: String(repeating: "z", count: FractionalIndex.softMaxKeyLength + 1),
            type: .paragraph,
            contentMd: "Overlong key",
            codeLang: nil,
            calloutKind: nil,
            audioStartMs: 0,
            audioEndMs: 0,
            status: .stable,
            supersededBy: nil,
            revision: 1,
            updatedAt: 1_700_000_410_000
        )
        XCTAssertThrowsError(
            try store.reconcileRemote(lectureId: "l_1", deltas: [.insert(block: overlongSortBlock)], nowMs: 1_700_000_410_000)
        ) { err in
            guard case SQLiteStoreError.validation = err else {
                XCTFail("Expected validation error for >128-byte sortKey, got \(err)")
                return
            }
        }

        // Cross-lecture ownership hijack rejected cleanly
        let hijackBlock = NoteBlock(
            id: "b_ai",
            lectureId: "l_2",
            sortKey: "V",
            type: .paragraph,
            contentMd: "Hijacked into l_2",
            codeLang: nil,
            calloutKind: nil,
            audioStartMs: 0,
            audioEndMs: 0,
            status: .stable,
            supersededBy: nil,
            revision: 3,
            updatedAt: 1_700_000_450_000
        )
        XCTAssertThrowsError(
            try store.reconcileRemote(lectureId: "l_2", deltas: [.update(block: hijackBlock)], nowMs: 1_700_000_450_000)
        ) { err in
            guard case SQLiteStoreError.conflict = err else {
                XCTFail("Expected conflict error for cross-lecture hijack, got \(err)")
                return
            }
        }
    }

    func testStudioPreferencesPersistenceEndpointConfigAndOutboxIdempotency() throws {
        let store = try KeyleafSQLiteStore.openInMemory()

        let initialPrefs = try store.getPreferences()
        XCTAssertEqual(initialPrefs, .defaultValue)

        let (initialTheme, initialEndpoint) = try store.getThemeAndEndpoint()
        XCTAssertEqual(initialTheme, .light)
        XCTAssertEqual(initialEndpoint, .defaultValue)
        XCTAssertEqual(initialEndpoint.liveModel, "gemini-flash-lite-latest")
        XCTAssertEqual(initialEndpoint.consolidatorModel, "gemini-flash-lite-latest")

        let updatedPrefs = try store.updatePreferences(
            StudioPreferencesPatch(
                summaryStyle: .study,
                customSummaryPrompt: "Focus on proofs and examples.",
                finalReviewDepth: .standard,
                capturePace: .fast,
                micSensitivity: 88,
                noiseSuppression: false,
                autoRecordMeetings: false,
                saveLocalAudioBackup: true
            )
        )
        XCTAssertEqual(updatedPrefs.micSensitivity, 88)
        XCTAssertEqual(updatedPrefs.summaryStyle, .study)
        XCTAssertEqual(try store.getPreferences(), updatedPrefs)

        XCTAssertThrowsError(
            try store.updatePreferences(StudioPreferencesPatch(micSensitivity: 101))
        )

        try store.setTheme(.dark)
        _ = try store.updateEndpointConfig(
            EndpointConfigPatch(
                baseUrl: "https://notes.example.com/v1",
                liveModel: "fast-v1",
                consolidatorModel: "deep-v1",
                cfAccessClientId: "svc-id-1",
                thinkingEffortMode: "high",
                customThinkingEffort: "xhigh"
            )
        )
        let (theme, endpoint) = try store.getThemeAndEndpoint()
        XCTAssertEqual(theme, .dark)
        XCTAssertEqual(endpoint.baseUrl, "https://notes.example.com/v1")
        XCTAssertEqual(endpoint.cfAccessClientId, "svc-id-1")
        XCTAssertEqual(endpoint.thinkingEffortMode, "high")
        XCTAssertEqual(endpoint.customThinkingEffort, "xhigh")
        _ = try store.updateEndpointConfig(EndpointConfigPatch(baseUrl: "https://updated.example.com/v1"))
        let (_, preservedEndpoint) = try store.getThemeAndEndpoint()
        XCTAssertEqual(preservedEndpoint.thinkingEffortMode, "high")
        XCTAssertEqual(preservedEndpoint.customThinkingEffort, "xhigh")

        // Outbox idempotency
        XCTAssertTrue(
            try store.recordOutboxOp(
                clientOpId: "op_1",
                domain: .notebook,
                op: "notebook.saveCourse",
                payloadJSON: "{}",
                createdAt: 1_700_000_000_000
            )
        )
        XCTAssertFalse(
            try store.recordOutboxOp(
                clientOpId: "op_1",
                domain: .notebook,
                op: "notebook.saveCourse",
                payloadJSON: "{}",
                createdAt: 1_700_000_000_001
            )
        )
        XCTAssertTrue(try store.hasOutboxOp("op_1"))
        XCTAssertEqual(try store.listPendingOutbox().count, 1)
    }

    private func seedLegacyEndpointDatabase(
        at url: URL,
        theme: String,
        baseUrl: String,
        liveModel: String,
        consolidatorModel: String
    ) {
        var rawDB: OpaquePointer?
        let flags = SQLITE_OPEN_READWRITE | SQLITE_OPEN_CREATE
        XCTAssertEqual(sqlite3_open_v2(url.path, &rawDB, flags, nil), SQLITE_OK)
        defer {
            if let rawDB { sqlite3_close(rawDB) }
        }
        let ddl = """
        CREATE TABLE endpoint_config (
            id INTEGER PRIMARY KEY CHECK (id = 1),
            theme TEXT NOT NULL CHECK (theme IN ('light', 'dark')),
            base_url TEXT NOT NULL,
            live_model TEXT NOT NULL,
            consolidator_model TEXT NOT NULL,
            cf_access_client_id TEXT NOT NULL
        );
        """
        XCTAssertEqual(sqlite3_exec(rawDB, ddl, nil, nil, nil), SQLITE_OK)

        let insertSQL = """
        INSERT INTO endpoint_config (
            id, theme, base_url, live_model, consolidator_model, cf_access_client_id
        ) VALUES (1, ?1, ?2, ?3, ?4, '');
        """
        var stmt: OpaquePointer?
        XCTAssertEqual(sqlite3_prepare_v2(rawDB, insertSQL, -1, &stmt, nil), SQLITE_OK)
        defer { sqlite3_finalize(stmt) }
        let transient = unsafeBitCast(-1, to: sqlite3_destructor_type.self)
        for (idx, value) in [theme, baseUrl, liveModel, consolidatorModel].enumerated() {
            XCTAssertEqual(
                sqlite3_bind_text(stmt, Int32(idx + 1), value, -1, transient),
                SQLITE_OK
            )
        }
        XCTAssertEqual(sqlite3_step(stmt), SQLITE_DONE)
    }

    func testUpgradeBackfillsBlankUntouchedEndpointConfigWithoutOverwritingCustomValues() throws {
        let tempDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("keyleaf-sqlite-upgrade-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: tempDir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: tempDir) }

        // 1. Pre-existing untouched DB (blank endpoint + blank models) upgrades to default model while keeping theme
        let untouchedURL = tempDir.appendingPathComponent("untouched.sqlite3", isDirectory: false)
        seedLegacyEndpointDatabase(
            at: untouchedURL,
            theme: "dark",
            baseUrl: "",
            liveModel: "",
            consolidatorModel: ""
        )
        let upgradedStore = try KeyleafSQLiteStore.open(url: untouchedURL)
        let (upgradedTheme, upgradedEndpoint) = try upgradedStore.getThemeAndEndpoint()
        XCTAssertEqual(upgradedTheme, .dark)
        XCTAssertEqual(upgradedEndpoint, .defaultValue)

        // 2. Pre-existing DB with user-configured baseUrl is NOT overwritten
        let customBaseURL = tempDir.appendingPathComponent("custom-base.sqlite3", isDirectory: false)
        seedLegacyEndpointDatabase(
            at: customBaseURL,
            theme: "light",
            baseUrl: "https://api.example/v1",
            liveModel: "",
            consolidatorModel: ""
        )
        let customBaseStore = try KeyleafSQLiteStore.open(url: customBaseURL)
        let (_, customBaseEndpoint) = try customBaseStore.getThemeAndEndpoint()
        XCTAssertEqual(customBaseEndpoint.baseUrl, "https://api.example/v1")
        XCTAssertEqual(customBaseEndpoint.liveModel, "")
        XCTAssertEqual(customBaseEndpoint.consolidatorModel, "")

        // 3. Pre-existing DB with custom liveModel is NOT overwritten
        let customModelURL = tempDir.appendingPathComponent("custom-model.sqlite3", isDirectory: false)
        seedLegacyEndpointDatabase(
            at: customModelURL,
            theme: "light",
            baseUrl: "",
            liveModel: "custom-live-v1",
            consolidatorModel: ""
        )
        let customModelStore = try KeyleafSQLiteStore.open(url: customModelURL)
        let (_, customModelEndpoint) = try customModelStore.getThemeAndEndpoint()
        XCTAssertEqual(customModelEndpoint.liveModel, "custom-live-v1")
        XCTAssertEqual(customModelEndpoint.consolidatorModel, "")
    }
}
