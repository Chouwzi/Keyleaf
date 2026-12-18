import Foundation
import SQLite3
import XCTest
import KeyleafCore

private final class FaultySecretBackend: SecretBackend, @unchecked Sendable {
    private let lock = NSLock()
    private var entries: [String: String] = [:]
    private var corruptedKeys: Set<String> = []
    private var failWrites: Bool = false
    private var failReadsUnavailable: Bool = false

    func setCorrupted(_ key: String, _ flag: Bool) {
        lock.withLock {
            if flag { corruptedKeys.insert(key) } else { corruptedKeys.remove(key) }
        }
    }

    func setFailWrites(_ flag: Bool) {
        lock.withLock { failWrites = flag }
    }

    func setFailReadsUnavailable(_ flag: Bool) {
        lock.withLock { failReadsUnavailable = flag }
    }

    func get(_ key: String) throws -> String? {
        try lock.withLock {
            if failReadsUnavailable {
                throw SecretBackendError.unavailable("keychain locked")
            }
            if corruptedKeys.contains(key) {
                throw SecretBackendError.corrupted
            }
            return entries[key]
        }
    }

    func set(_ key: String, value: String) throws {
        try lock.withLock {
            if failWrites {
                throw SecretBackendError.unavailable("keychain locked")
            }
            corruptedKeys.remove(key)
            entries[key] = value
        }
    }

    func delete(_ key: String) throws {
        try lock.withLock {
            if failWrites {
                throw SecretBackendError.unavailable("keychain locked")
            }
            corruptedKeys.remove(key)
            entries.removeValue(forKey: key)
        }
    }
}

private final class DeterministicClock: @unchecked Sendable {
    private let lock = NSLock()
    private var currentMs: Int64

    init(startMs: Int64) {
        self.currentMs = startMs
    }

    func now() -> Int64 {
        lock.withLock { currentMs }
    }

    func advance(by deltaMs: Int64) {
        lock.withLock { currentMs += deltaMs }
    }
}

final class KeychainVaultAndRouterTests: XCTestCase {
    func testPartialSecretMergeRedactionAndCorruptionRecoveryPreservingPreferences() throws {
        let storage = try KeyleafSQLiteStore.openInMemory()
        _ = try storage.updatePreferences(
            StudioPreferencesPatch(
                customSummaryPrompt: "Preserve me across corruption.",
                micSensitivity: 88
            )
        )
        try storage.setTheme(.dark)

        let backend = FaultySecretBackend()
        let vault = KeychainVault(backend: backend)

        // 1. Save both secrets
        let saved = try vault.applyPatch(
            WriteOnlySecrets(
                apiKey: .overwrite("api-secret-xyz-123"),
                cfAccessClientSecret: .overwrite("cf-secret-abc-987")
            )
        )
        XCTAssertEqual(saved, VaultHealth(hasApiKey: true, hasCfAccess: true, vaultStatus: .ok))

        // 2. Omitted apiKey preserves stored key; null cfAccessClientSecret clears ONLY CF secret
        let partial = try vault.applyPatch(
            WriteOnlySecrets(
                apiKey: .preserve,
                cfAccessClientSecret: .clear
            )
        )
        XCTAssertTrue(partial.hasApiKey)
        XCTAssertFalse(partial.hasCfAccess)
        XCTAssertEqual(partial.vaultStatus, .ok)

        let resolved = try vault.resolveSecrets()
        XCTAssertEqual(resolved.apiKey, "api-secret-xyz-123")
        XCTAssertNil(resolved.cfAccessClientSecret)

        // 3. Zero raw secrets in descriptions or serialized VaultProjection
        for text in [
            String(describing: vault),
            String(reflecting: vault),
            String(describing: resolved),
            String(reflecting: resolved),
        ] {
            XCTAssertFalse(text.contains("api-secret-xyz-123"))
            XCTAssertFalse(text.contains("cf-secret-abc-987"))
        }

        let (theme, endpoint) = try storage.getThemeAndEndpoint()
        let prefs = try storage.getPreferences()
        let proj = vault.project(
            theme: theme,
            endpoint: endpoint,
            preferences: prefs,
            capabilities: .defaultValue
        )
        let projJSON = try HostLinkCodec.encodeValue(proj)
        XCTAssertFalse(projJSON.contains("api-secret-xyz-123"))
        XCTAssertFalse(projJSON.contains("cf-secret-abc-987"))
        XCTAssertFalse(projJSON.contains("\"apiKey\""))
        XCTAssertFalse(projJSON.contains("\"cfAccessClientSecret\""))

        // 4. Corrupt api_key -> fail closed while keeping StudioPreferences & theme intact
        backend.setCorrupted(SecretKeys.apiKey, true)
        let corruptedProj = vault.project(
            theme: theme,
            endpoint: endpoint,
            preferences: prefs,
            capabilities: .defaultValue
        )
        XCTAssertEqual(corruptedProj.vaultStatus, .corrupted)
        XCTAssertFalse(corruptedProj.hasApiKey)
        XCTAssertFalse(corruptedProj.hasCfAccess)
        XCTAssertEqual(corruptedProj.theme, .dark)
        XCTAssertEqual(corruptedProj.preferences.micSensitivity, 88)
        XCTAssertEqual(corruptedProj.preferences.customSummaryPrompt, "Preserve me across corruption.")

        // 5. Overwriting recovers cleanly
        let recovered = try vault.applyPatch(
            WriteOnlySecrets(apiKey: .overwrite("fresh-secret"), cfAccessClientSecret: .preserve)
        )
        XCTAssertEqual(recovered.vaultStatus, .ok)
        XCTAssertTrue(recovered.hasApiKey)

        // 6. Reset recovers cleanly while keeping StudioPreferences
        backend.setCorrupted(SecretKeys.cfAccessClientSecret, true)
        XCTAssertEqual(vault.health().vaultStatus, .corrupted)
        let afterReset = vault.reset()
        XCTAssertEqual(afterReset.vaultStatus, .ok)
        XCTAssertFalse(afterReset.hasApiKey)
        XCTAssertEqual(try storage.getPreferences().micSensitivity, 88)

        // 7. Write/delete failures propagate as VaultError.unavailable
        _ = try vault.applyPatch(WriteOnlySecrets(apiKey: .overwrite("seeded"), cfAccessClientSecret: .preserve))
        backend.setFailWrites(true)
        XCTAssertThrowsError(
            try vault.applyPatch(WriteOnlySecrets(apiKey: .clear, cfAccessClientSecret: .preserve))
        ) { err in
            guard case VaultError.unavailable = err else {
                XCTFail("Expected VaultError.unavailable, got \(err)")
                return
            }
        }
        XCTAssertEqual(vault.reset().vaultStatus, .corrupted)
    }

    func testHostLinkRouterFourDomainLifecycleAndVaultFailurePropagation() async throws {
        let storage = try KeyleafSQLiteStore.openInMemory()
        let backend = FaultySecretBackend()
        let vault = KeychainVault(backend: backend)
        let clock = DeterministicClock(startMs: 1_700_000_000_000)
        let capturePort = DefaultCaptureInputPort(sources: [
            CaptureSourceOption(id: "mic_default", label: "Microphone", kind: .mic),
            CaptureSourceOption(id: "meeting_loopback", label: "Meeting Audio", kind: .meeting),
        ])
        let router = HostLinkRouter(
            storage: storage,
            vault: vault,
            capturePort: capturePort,
            clock: {
                clock.advance(by: 1_000)
                return clock.now()
            }
        )

        // 1. notebook.ready emits 4 reset patches with generation 1
        let (readyReply, readyPatches) = await router.handleIntent(
            IntentRequest(intentId: "op_ready_1", op: .notebookReady(NotebookReadyPayload()))
        )
        XCTAssertTrue(readyReply.isOk)
        XCTAssertEqual(readyPatches.count, 4)
        XCTAssertEqual(readyPatches.map(\.domain), [.notebook, .capture, .playback, .vault])
        for patch in readyPatches {
            XCTAssertEqual(patch.kind, .reset)
            XCTAssertEqual(patch.generation, 1)
            XCTAssertNoThrow(try patch.validate())
        }

        // Second notebook.ready advances all 4 generations monotonically to 2
        let (_, readyPatches2) = await router.handleIntent(
            IntentRequest(intentId: "op_ready_2", op: .notebookReady(NotebookReadyPayload()))
        )
        for patch in readyPatches2 {
            XCTAssertEqual(patch.generation, 2)
        }

        // 2. notebook.runAssistant returns UNSUPPORTED_CAPABILITY
        let (askReply, askPatches) = await router.handleIntent(
            IntentRequest(
                intentId: "op_ask_1",
                op: .notebookRunAssistant(.ask(lectureId: "l_1", question: "Explain Big-O"))
            )
        )
        XCTAssertFalse(askReply.isOk)
        XCTAssertTrue(askPatches.isEmpty)
        XCTAssertEqual(askReply.hostError?.code, .unsupportedCapability)
        XCTAssertEqual(askReply.hostError?.userMessage, HostLinkMessages.unsupportedAssistant)

        // 3. Save course + idempotent replay
        let saveReq = IntentRequest(
            intentId: "op_course_1",
            op: .notebookSaveCourse(
                SaveCoursePayload(title: "Algorithms", colorHex: "#2563EB", glossaryHint: "Định lý")
            )
        )
        let (courseReply, coursePatches) = await router.handleIntent(saveReq)
        XCTAssertTrue(courseReply.isOk)
        XCTAssertEqual(coursePatches.count, 1)
        XCTAssertEqual(coursePatches[0].generation, 3)
        let courseId = try XCTUnwrap(courseReply.data?["courseId"]?.stringValue)

        let (dupReply, dupPatches) = await router.handleIntent(saveReq)
        XCTAssertTrue(dupReply.isOk)
        XCTAssertTrue(dupPatches.isEmpty)
        XCTAssertEqual(try storage.listCourses().count, 1)

        // 4. Select source & capture lifecycle
        let (srcReply, srcPatches) = await router.handleIntent(
            IntentRequest(
                intentId: "op_src_1",
                op: .captureSelectSource(CaptureSelectSourcePayload(sourceId: "meeting_loopback"))
            )
        )
        XCTAssertTrue(srcReply.isOk)
        XCTAssertEqual(srcPatches.first?.kind, .delta)

        let (startReply, startPatches) = await router.handleIntent(
            IntentRequest(
                intentId: "op_cap_start",
                op: .captureStart(CaptureStartPayload(courseId: courseId, title: .value("Week 1")))
            )
        )
        XCTAssertTrue(startReply.isOk)
        XCTAssertEqual(startPatches.count, 3)
        let lectureId = try XCTUnwrap(startReply.data?["lectureId"]?.stringValue)

        // Create, edit, search, export block
        let (createReply, _) = await router.handleIntent(
            IntentRequest(
                intentId: "op_blk_1",
                op: .notebookCreateBlock(
                    CreateBlockPayload(
                        lectureId: lectureId,
                        type: .paragraph,
                        contentMd: "Định lý Master cho đệ quy"
                    )
                )
            )
        )
        XCTAssertTrue(createReply.isOk)
        let blockId = try XCTUnwrap(createReply.data?["blockId"]?.stringValue)

        let taskMarkdown = "Định lý Master mở rộng\n- [ ] Prepare exam notes"
        let (editReply, editPatches) = await router.handleIntent(
            IntentRequest(
                intentId: "op_blk_edit",
                op: .notebookEditBlock(
                    EditBlockPayload(
                        lectureId: lectureId,
                        blockId: blockId,
                        contentMd: taskMarkdown,
                        codeLang: .null
                    )
                )
            )
        )
        XCTAssertTrue(editReply.isOk)
        XCTAssertEqual(editPatches.first?.kind, .delta)

        let (searchReply, _) = await router.handleIntent(
            IntentRequest(intentId: "op_search", op: .notebookSearch(SearchPayload(query: "dinh ly master")))
        )
        XCTAssertTrue(searchReply.isOk)
        XCTAssertEqual(searchReply.data?["hits"]?.arrayValue?.count, 1)

        let (taskReply, taskPatches) = await router.handleIntent(
            IntentRequest(intentId: "op_search_tasks", op: .notebookSearchTasks(SearchTasksPayload()))
        )
        XCTAssertTrue(taskReply.isOk)
        XCTAssertTrue(taskPatches.isEmpty)
        let taskHits = try XCTUnwrap(taskReply.data?["hits"]?.arrayValue)
        XCTAssertEqual(taskHits.count, 1)
        XCTAssertEqual(taskHits.first?["blockId"]?.stringValue, blockId)
        XCTAssertEqual(taskHits.first?["snippet"]?.stringValue, taskMarkdown)

        let (exportReply, _) = await router.handleIntent(
            IntentRequest(
                intentId: "op_export",
                op: .notebookExportMarkdown(ExportMarkdownPayload(lectureId: lectureId, mode: .clipboard))
            )
        )
        XCTAssertTrue(exportReply.isOk)
        XCTAssertTrue(exportReply.data?["content"]?.stringValue?.contains("Định lý Master mở rộng") ?? false)

        // Pause -> Resume -> Stop capture & Playback seek with 80 ms pre-roll
        let (pauseReply, _) = await router.handleIntent(
            IntentRequest(intentId: "op_pause", op: .capturePause(LectureIdPayload(lectureId: lectureId)))
        )
        XCTAssertTrue(pauseReply.isOk)
        let (resumeReply, _) = await router.handleIntent(
            IntentRequest(intentId: "op_resume", op: .captureResume(LectureIdPayload(lectureId: lectureId)))
        )
        XCTAssertTrue(resumeReply.isOk)
        let (stopReply, _) = await router.handleIntent(
            IntentRequest(intentId: "op_stop", op: .captureStop(LectureIdPayload(lectureId: lectureId)))
        )
        XCTAssertTrue(stopReply.isOk)

        let (seekReply, _) = await router.handleIntent(
            IntentRequest(
                intentId: "op_seek",
                op: .playbackSeek(PlaybackSeekPayload(lectureId: lectureId, positionMs: 1_500))
            )
        )
        XCTAssertTrue(seekReply.isOk)
        XCTAssertEqual(seekReply.data?["preRollMs"]?.int64Value, 1_420)

        let (speedReply, _) = await router.handleIntent(
            IntentRequest(
                intentId: "op_speed",
                op: .playbackSetSpeed(PlaybackSetSpeedPayload(lectureId: .value(lectureId), speed: 1.75))
            )
        )
        XCTAssertTrue(speedReply.isOk)
        XCTAssertEqual(speedReply.data?["speed"]?.doubleValue, 1.75)

        // 5. Vault prefs preserved across write/delete/read failure propagation
        let (prefReply, _) = await router.handleIntent(
            IntentRequest(
                intentId: "op_prefs",
                op: .vaultUpdatePreferences(StudioPreferencesPatch(micSensitivity: 91))
            )
        )
        XCTAssertTrue(prefReply.isOk)

        let (epReply, epPatches) = await router.handleIntent(
            IntentRequest(
                intentId: "op_ep_ok",
                op: .vaultUpdateEndpoint(
                    VaultUpdateEndpointPayload(
                        config: EndpointConfigPatch(baseUrl: "https://notes.example.com/v1", liveModel: "fast-v1"),
                        writeOnlySecrets: WriteOnlySecrets(apiKey: .overwrite("secret-token-42"), cfAccessClientSecret: .preserve)
                    )
                )
            )
        )
        XCTAssertTrue(epReply.isOk)
        let epPatchJSON = try HostLinkCodec.encodeValue(epPatches[0])
        XCTAssertFalse(epPatchJSON.contains("secret-token-42"))

        // Trigger write lock -> clear/overwrite/reset must emit VAULT_CORRUPTED + corrupted VaultReset keeping prefs
        backend.setFailWrites(true)
        let (clearFail, clearPatches) = await router.handleIntent(
            IntentRequest(
                intentId: "op_clear_fail",
                op: .vaultUpdateEndpoint(
                    VaultUpdateEndpointPayload(
                        config: EndpointConfigPatch(),
                        writeOnlySecrets: WriteOnlySecrets(apiKey: .clear, cfAccessClientSecret: .preserve)
                    )
                )
            )
        )
        XCTAssertEqual(clearFail.hostError?.code, .vaultCorrupted)
        if case let .vaultReset(proj) = clearPatches.first?.body {
            XCTAssertEqual(proj.vaultStatus, .corrupted)
            XCTAssertFalse(proj.hasApiKey)
            XCTAssertEqual(proj.preferences.micSensitivity, 91)
        } else {
            XCTFail("Expected VaultReset patch on write failure")
        }

        let (resetFail, resetFailPatches) = await router.handleIntent(
            IntentRequest(intentId: "op_reset_fail", op: .vaultReset(VaultResetPayload()))
        )
        XCTAssertEqual(resetFail.hostError?.code, .vaultCorrupted)
        if case let .vaultReset(proj) = resetFailPatches.first?.body {
            XCTAssertEqual(proj.vaultStatus, .corrupted)
            XCTAssertEqual(proj.preferences.micSensitivity, 91)
        } else {
            XCTFail("Expected VaultReset patch on reset failure")
        }

        // Unavailable reads during testEndpoint emit VAULT_CORRUPTED + corrupted VaultReset
        backend.setFailReadsUnavailable(true)
        let (testFail, testFailPatches) = await router.handleIntent(
            IntentRequest(intentId: "op_test_fail", op: .vaultTestEndpoint(VaultTestEndpointPayload()))
        )
        XCTAssertEqual(testFail.hostError?.code, .vaultCorrupted)
        if case let .vaultReset(proj) = testFailPatches.first?.body {
            XCTAssertEqual(proj.vaultStatus, .corrupted)
            XCTAssertEqual(proj.preferences.micSensitivity, 91)
        } else {
            XCTFail("Expected VaultReset patch on unavailable read")
        }
    }

    func testTelemetryCoalescerEnforces15To30HzThrottleAndPreservesNewestState() async throws {
        let storage = try KeyleafSQLiteStore.openInMemory()
        let vault = KeychainVault(backend: InMemorySecretBackend())
        let sink = RecordingTelemetrySink()
        let clock = DeterministicClock(startMs: 1_000)

        let router = HostLinkRouter(
            storage: storage,
            vault: vault,
            telemetryMinIntervalMs: 33, // 30 Hz ceiling
            telemetrySink: sink,
            clock: { clock.now() }
        )

        // Feed 20 capture telemetry frames spaced 5 ms apart (0 ms .. 95 ms)
        for i in 0..<20 {
            let elapsed = UInt64(i * 5)
            _ = await router.publishTelemetry(
                .capture(
                    CaptureTelemetryPayload(
                        lectureId: "l_1",
                        captureState: .recording,
                        elapsedMs: elapsed,
                        rmsDb: -20.0 + Double(i) * 0.5,
                        pendingChunks: 0,
                        isSilenced: false,
                        isSpeechActive: true
                    )
                )
            )
            clock.advance(by: 5)
        }

        // In 100 ms with 33 ms throttle, at most 4 frames may emit (t=0, 35, 70 => 3 emitted + 1 pending)
        let emittedBeforeFlush = sink.frames
        XCTAssertGreaterThanOrEqual(emittedBeforeFlush.count, 2)
        XCTAssertLessThanOrEqual(emittedBeforeFlush.count, 4)

        // Forced flush emits the latest coalesced frame (elapsedMs == 95, never stale intermediate)
        let flushed = await router.flushPendingTelemetry(force: true)
        XCTAssertEqual(flushed.count, 1)
        if case .capture(let latest) = flushed[0] {
            XCTAssertEqual(latest.elapsedMs, 95)
        } else {
            XCTFail("Expected flushed capture telemetry")
        }

        // Distinct caption lineIds do not overwrite each other inside throttle window
        let sink2 = RecordingTelemetrySink()
        await router.setTelemetrySink(sink2)
        _ = await router.publishTelemetry(
            .caption(CaptionTelemetryPayload(lectureId: "l_1", lineId: .value("line-1"), text: "First partial", timestampMs: 100, source: .meetCaption))
        )
        clock.advance(by: 5)
        _ = await router.publishTelemetry(
            .caption(CaptionTelemetryPayload(lectureId: "l_1", lineId: .value("line-1"), text: "First updated", timestampMs: 105, source: .meetCaption))
        )
        clock.advance(by: 5)
        _ = await router.publishTelemetry(
            .caption(CaptionTelemetryPayload(lectureId: "l_1", lineId: .value("line-2"), text: "Second line", timestampMs: 110, source: .meetCaption))
        )
        _ = await router.flushPendingTelemetry(force: true)

        let captionTexts = sink2.frames.compactMap { frame -> String? in
            if case .caption(let p) = frame { return p.text }
            return nil
        }
        XCTAssertTrue(captionTexts.contains("First updated"))
        XCTAssertTrue(captionTexts.contains("Second line"))
    }

    func testVaultProjectionAndTestEndpointFallBackToDefaultEndpointConfigWhenStorageRowMissing() async throws {
        let tempDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("keyleaf-router-fallback-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: tempDir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: tempDir) }

        let dbURL = tempDir.appendingPathComponent("router.sqlite3", isDirectory: false)
        let storage = try KeyleafSQLiteStore.open(url: dbURL)

        // Remove the singleton row to force storage.getThemeAndEndpoint() to fail.
        do {
            var rawDB: OpaquePointer?
            XCTAssertEqual(sqlite3_open_v2(dbURL.path, &rawDB, SQLITE_OPEN_READWRITE, nil), SQLITE_OK)
            defer {
                if let rawDB { sqlite3_close(rawDB) }
            }
            XCTAssertEqual(
                sqlite3_exec(rawDB, "DELETE FROM endpoint_config WHERE id = 1;", nil, nil, nil),
                SQLITE_OK
            )
        }
        XCTAssertThrowsError(try storage.getThemeAndEndpoint())

        let vault = KeychainVault(backend: InMemorySecretBackend())
        _ = try vault.applyPatch(
            WriteOnlySecrets(
                apiKey: .overwrite("fallback-probe-key"),
                cfAccessClientSecret: .preserve
            )
        )
        let router = HostLinkRouter(storage: storage, vault: vault)

        let projection = await router.buildVaultProjection()
        XCTAssertEqual(projection.theme, .light)
        XCTAssertEqual(projection.endpoint, .defaultValue)
        XCTAssertEqual(projection.endpoint.liveModel, EndpointConfig.defaultModel)
        XCTAssertEqual(projection.endpoint.consolidatorModel, EndpointConfig.defaultModel)

        let (reply, patches) = await router.handleIntent(
            IntentRequest(
                intentId: "op_test_fallback_default",
                op: .vaultTestEndpoint(
                    VaultTestEndpointPayload(
                        config: EndpointConfigPatch(baseUrl: "https://notes.example.com/v1")
                    )
                )
            )
        )
        XCTAssertTrue(reply.isOk)
        XCTAssertTrue(patches.isEmpty)
        XCTAssertEqual(reply.data?["ok"]?.boolValue, true)
        XCTAssertEqual(reply.data?["model"]?.stringValue, EndpointConfig.defaultModel)
    }

    func testNotebookRenameLectureNormalizationErrorsAndIdempotency() async throws {
        let storage = try KeyleafSQLiteStore.openInMemory()
        let vault = KeychainVault(backend: InMemorySecretBackend())
        let clock = DeterministicClock(startMs: 1_700_000_000_000)
        let router = HostLinkRouter(
            storage: storage,
            vault: vault,
            clock: {
                clock.advance(by: 1_000)
                return clock.now()
            }
        )

        let (courseReply, _) = await router.handleIntent(
            IntentRequest(
                intentId: "op_rename_course_1",
                op: .notebookSaveCourse(SaveCoursePayload(title: "Algorithms", colorHex: "#2563EB", glossaryHint: ""))
            )
        )
        let courseId = try XCTUnwrap(courseReply.data?["courseId"]?.stringValue)

        let (startReply, _) = await router.handleIntent(
            IntentRequest(
                intentId: "op_rename_start_1",
                op: .captureStart(CaptureStartPayload(courseId: courseId, title: .value("Initial")))
            )
        )
        XCTAssertTrue(startReply.isOk)
        let lectureId = try XCTUnwrap(startReply.data?["lectureId"]?.stringValue)

        // 1. Valid rename: collapses whitespace, caps at 120 chars, trims trailing space after cap
        let rawTitle = "  \(String(repeating: "a", count: 119))   extra words  "
        let renameReq = IntentRequest(
            intentId: "op_rename_ok",
            op: .notebookRenameLecture(RenameLecturePayload(lectureId: lectureId, title: rawTitle))
        )
        let (okReply, okPatches) = await router.handleIntent(renameReq)
        XCTAssertTrue(okReply.isOk)
        XCTAssertEqual(okPatches.count, 1)
        XCTAssertEqual(okPatches[0].domain, .notebook)
        XCTAssertEqual(okPatches[0].kind, .reset)
        guard case .notebookReset(let doc) = okPatches[0].body else {
            XCTFail("Expected notebookReset patch after notebook.renameLecture")
            return
        }
        XCTAssertEqual(doc.lectures.first(where: { $0.id == lectureId })?.title, String(repeating: "a", count: 119))

        // Idempotent replay with same intentId succeeds without emitting duplicate patches
        let (replayReply, replayPatches) = await router.handleIntent(renameReq)
        XCTAssertTrue(replayReply.isOk)
        XCTAssertTrue(replayPatches.isEmpty)

        // 2. Blank title -> VALIDATION_ERROR
        let (blankReply, _) = await router.handleIntent(
            IntentRequest(
                intentId: "op_rename_blank",
                op: .notebookRenameLecture(RenameLecturePayload(lectureId: lectureId, title: "   \t\n  "))
            )
        )
        XCTAssertFalse(blankReply.isOk)
        XCTAssertEqual(blankReply.hostError?.code, .validationError)

        // 3. Unknown lectureId -> NOT_FOUND
        let (missingReply, _) = await router.handleIntent(
            IntentRequest(
                intentId: "op_rename_missing",
                op: .notebookRenameLecture(RenameLecturePayload(lectureId: "l_missing", title: "Renamed"))
            )
        )
        XCTAssertFalse(missingReply.isOk)
        XCTAssertEqual(missingReply.hostError?.code, .notFound)
    }
}
