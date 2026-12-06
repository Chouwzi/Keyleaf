package com.voicenote.app.bridge

import com.voicenote.aipipeline.PipelineEvent
import com.voicenote.core.model.AppSettings
import com.voicenote.core.model.AppTheme
import com.voicenote.core.model.AudioStatusPayload
import com.voicenote.core.model.BlockDelta
import com.voicenote.core.model.BlockStatus
import com.voicenote.core.model.BlockType
import com.voicenote.core.model.BridgeEnvelope
import com.voicenote.core.model.BridgeMessageType
import com.voicenote.core.model.CaptureState
import com.voicenote.core.model.EndpointHealth
import com.voicenote.core.model.ExportMode
import com.voicenote.core.model.Lecture
import com.voicenote.core.model.LectureStatus
import com.voicenote.core.model.PermissionStatus
import com.voicenote.core.model.SanitizedBlockMutation
import com.voicenote.core.model.VaultStatus
import com.voicenote.core.port.NotebookRepository
import com.voicenote.core.testutil.FakeAiCompletionPort
import com.voicenote.core.testutil.FakeLecturePlayer
import com.voicenote.core.testutil.FakeSettingsRepository
import com.voicenote.core.testutil.InMemoryNotebookRepository
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

@OptIn(ExperimentalCoroutinesApi::class)
class WebBridgeTest {

    private val wireJson = Json {
        encodeDefaults = true
        ignoreUnknownKeys = true
    }

    @Test
    fun handlesAll23WebToKotlinMessagesAnd8KotlinToWebMessagesWithEncodeDefaults() = runTest {
        val dispatcher = StandardTestDispatcher(testScheduler)
        val repo = InMemoryNotebookRepository()
        val settingsRepo = FakeSettingsRepository(AppSettings())
        val aiPort = FakeAiCompletionPort(
            onTest = { settings ->
                if (settings.baseUrl.contains("bad")) {
                    EndpointHealth(ok = false, latencyMs = 5L, model = settings.liveModel, error = "HTTP 500 timeout")
                } else {
                    EndpointHealth(ok = true, latencyMs = 42L, model = settings.liveModel, error = null)
                }
            },
        )
        val player = FakeLecturePlayer()
        val capture = FakeCaptureController(repo)
        val stateStore = SessionStateStore(InMemoryStorage())
        val platform = FakePlatformActions()
        val outbound = mutableListOf<BridgeEnvelope>()
        val pipelineEvents = MutableSharedFlow<PipelineEvent>(extraBufferCapacity = 16)

        val workScope = kotlinx.coroutines.CoroutineScope(kotlinx.coroutines.SupervisorJob() + dispatcher)
        val bridge = WebBridge(
            repository = repo,
            settingsRepository = settingsRepo,
            aiPort = aiPort,
            player = player,
            captureController = capture,
            sessionStateStore = stateStore,
            platformActions = platform,
            transport = BridgeTransport { raw -> outbound.add(wireJson.decodeFromString(raw)) },
            pipelineEvents = pipelineEvents,
            scope = workScope,
            ioDispatcher = dispatcher,
        )
        bridge.startObserving()

        fun send(type: String, requestId: String? = null, payload: kotlinx.serialization.json.JsonObject = buildJsonObject {}) {
            bridge.onRawMessage(
                wireJson.encodeToString(BridgeEnvelope(type = type, requestId = requestId, payload = payload)),
            )
        }

        // 1. SaveCourse + SelectCourse + Ready
        send(
            BridgeMessageType.SAVE_COURSE,
            requestId = "req-1",
            payload = buildJsonObject {
                put("title", "Data Structures")
                put("colorHex", "#2563EB")
                put("glossaryHint", "AVL, BST")
            },
        )
        advanceUntilIdle()
        val hydrate1 = outbound.last { it.type == BridgeMessageType.HYDRATE_STATE }
        assertEquals("req-1", hydrate1.requestId)
        val coursesArr = hydrate1.payload["courses"]!!.jsonArray
        assertEquals(1, coursesArr.size)
        val courseId = coursesArr[0].jsonObject["id"]!!.jsonPrimitive.content
        // Verify encodeDefaults = true keeps defaults on wire
        assertTrue(hydrate1.payload["settings"]!!.jsonObject.containsKey("cfAccessClientId"))
        assertTrue(hydrate1.payload["audioStatus"]!!.jsonObject.containsKey("pendingChunks"))

        // 2. StartLecture blocked when microphone permission missing
        platform.permissions = PermissionStatus(microphoneGranted = false, notificationsGranted = true, batteryUnrestricted = true)
        send(BridgeMessageType.START_LECTURE, payload = buildJsonObject { put("courseId", courseId) })
        advanceUntilIdle()
        assertEquals(listOf(PermissionKind.MICROPHONE), platform.requestedPermissions)
        assertEquals(0, capture.startedCourses.size)

        // 3. RequestPermissions -> grants mic, then StartLecture succeeds
        platform.permissions = PermissionStatus(microphoneGranted = true, notificationsGranted = true, batteryUnrestricted = false)
        send(BridgeMessageType.REQUEST_PERMISSIONS, payload = buildJsonObject { put("kind", "microphone") })
        send(BridgeMessageType.START_LECTURE, payload = buildJsonObject { put("courseId", courseId); put("title", "Trees") })
        advanceUntilIdle()
        val lectureId = capture.activeLectureId()!!
        assertEquals<List<Pair<String, String?>>>(listOf(courseId to "Trees"), capture.startedCourses)
        assertTrue(player.stopCalls >= 1)

        // 4. PauseLecture, ResumeLecture, StopLecture
        send(BridgeMessageType.PAUSE_LECTURE, payload = buildJsonObject { put("lectureId", lectureId) })
        advanceUntilIdle()
        assertEquals(CaptureState.PAUSED, capture.audioStatusFlow.value.captureState)

        send(BridgeMessageType.RESUME_LECTURE, payload = buildJsonObject { put("lectureId", lectureId) })
        advanceUntilIdle()
        assertEquals(CaptureState.RECORDING, capture.audioStatusFlow.value.captureState)

        // 5. Pipeline events -> LiveTranscript + ApplyPatchOps
        pipelineEvents.emit(PipelineEvent.TranscriptUpdated(lectureId, "Binary search runs in O(log n)", 1_200L))
        val commit = repo.commitLivePatchBatch(
            lectureId,
            listOf(SanitizedBlockMutation.AppendBlock(type = BlockType.PARAGRAPH, contentMd = "Intro", audioStartMs = 0L, audioEndMs = 1_000L)),
            "Intro",
        )
        pipelineEvents.emit(PipelineEvent.PatchCommitted(lectureId, commit))
        advanceUntilIdle()
        assertTrue(outbound.any { it.type == BridgeMessageType.LIVE_TRANSCRIPT && it.requestId == null })
        assertTrue(outbound.any { it.type == BridgeMessageType.APPLY_PATCH_OPS && it.requestId == null })

        // 6. UserCreateBlock -> commitLivePatchBatch(USER_LOCKED)
        val firstBlockId = repo.getLectureSnapshot(lectureId).blocks.first().id
        send(
            BridgeMessageType.USER_CREATE_BLOCK,
            payload = buildJsonObject {
                put("lectureId", lectureId)
                put("afterBlockId", firstBlockId)
                put("type", "callout")
                put("contentMd", "Exam Tip")
                put("calloutKind", "exam_tip")
            },
        )
        advanceUntilIdle()
        val createdBlock = repo.getLectureSnapshot(lectureId).blocks.last()
        assertEquals(BlockStatus.USER_LOCKED, createdBlock.status)
        assertEquals(BlockType.CALLOUT, createdBlock.type)

        // 7. UserEditBlock -> ApplyPatchOps(Update)
        send(
            BridgeMessageType.USER_EDIT_BLOCK,
            payload = buildJsonObject {
                put("lectureId", lectureId)
                put("blockId", createdBlock.id)
                put("contentMd", "Updated Exam Tip")
            },
        )
        advanceUntilIdle()
        assertEquals("Updated Exam Tip", repo.getLectureSnapshot(lectureId).blocks.last().contentMd)

        // 8. UserDeleteBlock -> ApplyPatchOps(Retract)
        send(
            BridgeMessageType.USER_DELETE_BLOCK,
            payload = buildJsonObject {
                put("lectureId", lectureId)
                put("blockId", createdBlock.id)
            },
        )
        advanceUntilIdle()
        val lastPatch = outbound.last { it.type == BridgeMessageType.APPLY_PATCH_OPS }
        assertTrue(lastPatch.payload["mutations"]!!.jsonArray[0].jsonObject["type"]!!.jsonPrimitive.content == "retract")

        // 9. SaveAnchor + Ready restores anchor
        send(
            BridgeMessageType.SAVE_ANCHOR,
            payload = buildJsonObject {
                put("lectureId", lectureId)
                put("blockId", firstBlockId)
            },
        )
        advanceUntilIdle()
        send(BridgeMessageType.READY, requestId = "ready-after-crash", payload = buildJsonObject { put("anchorBlockId", JsonNull) })
        advanceUntilIdle()
        assertEquals(listOf(firstBlockId), platform.restoredAnchors)

        // 10. StopLecture
        send(BridgeMessageType.STOP_LECTURE, payload = buildJsonObject { put("lectureId", lectureId) })
        advanceUntilIdle()
        assertNull(capture.activeLectureId())

        // 11. SeekAudio, TogglePlayPause(non-null), SetPlaybackSpeed, TogglePlayPause(null -> stop!)
        send(BridgeMessageType.SEEK_AUDIO, payload = buildJsonObject { put("lectureId", lectureId); put("positionMs", 4_200L) })
        advanceUntilIdle()
        assertEquals(1, player.playAtCalls.size)
        assertEquals(lectureId, player.playAtCalls[0].first)
        assertEquals(4_200L, player.playAtCalls[0].third)

        send(BridgeMessageType.SET_PLAYBACK_SPEED, payload = buildJsonObject { put("speed", 1.5f) })
        advanceUntilIdle()
        assertEquals(1.5f, player.progressFlow.value.speed)

        send(BridgeMessageType.TOGGLE_PLAY_PAUSE, payload = buildJsonObject { put("lectureId", lectureId) })
        advanceUntilIdle()
        assertEquals(1, player.toggleCalls)

        val stopsBeforeNullToggle = player.stopCalls
        send(BridgeMessageType.TOGGLE_PLAY_PAUSE, payload = buildJsonObject { put("lectureId", JsonNull) })
        advanceUntilIdle()
        assertEquals(stopsBeforeNullToggle + 1, player.stopCalls)

        // 12. SearchQuery -> SearchResults
        send(BridgeMessageType.SEARCH_QUERY, requestId = "search-1", payload = buildJsonObject { put("query", "Intro") })
        advanceUntilIdle()
        val searchEnv = outbound.last { it.type == BridgeMessageType.SEARCH_RESULTS }
        assertEquals("search-1", searchEnv.requestId)
        assertEquals("Intro", searchEnv.payload["query"]!!.jsonPrimitive.content)

        // 13. SetTheme & SaveSettings -> syncs system bars
        send(BridgeMessageType.SET_THEME, payload = buildJsonObject { put("theme", "dark") })
        advanceUntilIdle()
        assertEquals(AppTheme.DARK, platform.lastTheme)
        assertEquals(AppTheme.DARK, settingsRepo.getSettings().theme)

        send(
            BridgeMessageType.SAVE_SETTINGS,
            payload = buildJsonObject {
                put(
                    "settings",
                    buildJsonObject {
                        put("baseUrl", "http://127.0.0.1:8045/v1")
                        put("apiKey", "sk-custom")
                        put("liveModel", "gemini-4-hydrogen-low")
                        put("consolidatorModel", "gemini-4-hydrogen-medium")
                        put("cfAccessClientId", "")
                        put("cfAccessClientSecret", "")
                        put("theme", "light")
                    },
                )
            },
        )
        advanceUntilIdle()
        assertEquals(AppTheme.LIGHT, platform.lastTheme)
        assertEquals("sk-custom", settingsRepo.getSettings().apiKey)

        // 14. TestConnection sanitizes technical errors
        send(
            BridgeMessageType.TEST_CONNECTION,
            requestId = "tc-bad",
            payload = buildJsonObject {
                put(
                    "settings",
                    buildJsonObject {
                        put("baseUrl", "http://bad.local/v1")
                        put("apiKey", "sk-test")
                        put("liveModel", "gemini-4-hydrogen-low")
                        put("consolidatorModel", "gemini-4-hydrogen-medium")
                        put("cfAccessClientId", "")
                        put("cfAccessClientSecret", "")
                        put("theme", "light")
                    },
                )
            },
        )
        advanceUntilIdle()
        val tcRes = outbound.last { it.type == BridgeMessageType.TEST_CONNECTION_RESULT }
        assertEquals("tc-bad", tcRes.requestId)
        assertFalse(tcRes.payload["error"]!!.jsonPrimitive.content.contains("HTTP 500"))

        // 15. ExportMarkdown (clipboard & file)
        send(BridgeMessageType.EXPORT_MARKDOWN, requestId = "exp-clip", payload = buildJsonObject { put("lectureId", lectureId); put("mode", "clipboard") })
        advanceUntilIdle()
        val clipRes = outbound.last { it.type == BridgeMessageType.EXPORT_RESULT }
        assertEquals("exp-clip", clipRes.requestId)
        assertEquals("Copied", clipRes.payload["message"]!!.jsonPrimitive.content)

        send(BridgeMessageType.EXPORT_MARKDOWN, requestId = "exp-file", payload = buildJsonObject { put("lectureId", lectureId); put("mode", "file") })
        advanceUntilIdle()
        assertEquals(1, platform.exportedFiles.size)
        bridge.onFileExportCompleted(ok = true)
        advanceUntilIdle()
        val fileRes = outbound.last { it.type == BridgeMessageType.EXPORT_RESULT }
        assertEquals("Saved", fileRes.payload["message"]!!.jsonPrimitive.content)

        // 16. SelectCourse, SelectLecture, DeleteLecture, DeleteCourse
        send(BridgeMessageType.SELECT_COURSE, payload = buildJsonObject { put("courseId", courseId) })
        send(BridgeMessageType.SELECT_LECTURE, payload = buildJsonObject { put("lectureId", lectureId) })
        send(BridgeMessageType.DELETE_LECTURE, payload = buildJsonObject { put("lectureId", lectureId) })
        send(BridgeMessageType.DELETE_COURSE, payload = buildJsonObject { put("courseId", courseId) })
        advanceUntilIdle()
        assertTrue(repo.listCourses().isEmpty())
        bridge.stopObserving()
    }

    @Test
    fun activeRecordingGuardsPreventDeleteAndUserCreateAppendWorks() = runTest {
        val dispatcher = StandardTestDispatcher(testScheduler)
        val repo = InMemoryNotebookRepository()
        val settingsRepo = FakeSettingsRepository(AppSettings())
        val player = FakeLecturePlayer()
        val capture = FakeCaptureController(repo)
        val stateStore = SessionStateStore(InMemoryStorage())
        val platform = FakePlatformActions()
        val outbound = mutableListOf<BridgeEnvelope>()
        val pipelineEvents = MutableSharedFlow<PipelineEvent>(extraBufferCapacity = 8)

        val workScope = kotlinx.coroutines.CoroutineScope(kotlinx.coroutines.SupervisorJob() + dispatcher)
        val bridge = WebBridge(
            repository = repo,
            settingsRepository = settingsRepo,
            aiPort = FakeAiCompletionPort(),
            player = player,
            captureController = capture,
            sessionStateStore = stateStore,
            platformActions = platform,
            transport = BridgeTransport { raw -> outbound.add(wireJson.decodeFromString(raw)) },
            pipelineEvents = pipelineEvents,
            scope = workScope,
            ioDispatcher = dispatcher,
        )
        bridge.startObserving()

        val course = repo.createCourse("OS", "#2563EB", "")
        bridge.onRawMessage(
            wireJson.encodeToString(
                BridgeEnvelope(
                    type = BridgeMessageType.START_LECTURE,
                    payload = buildJsonObject { put("courseId", course.id); put("title", "Concurrency") },
                ),
            ),
        )
        advanceUntilIdle()
        val activeLectureId = capture.activeLectureId()!!

        // Guard prevents deleting active lecture or its course
        bridge.onRawMessage(
            wireJson.encodeToString(
                BridgeEnvelope(
                    type = BridgeMessageType.DELETE_LECTURE,
                    payload = buildJsonObject { put("lectureId", activeLectureId) },
                ),
            ),
        )
        bridge.onRawMessage(
            wireJson.encodeToString(
                BridgeEnvelope(
                    type = BridgeMessageType.DELETE_COURSE,
                    payload = buildJsonObject { put("courseId", course.id) },
                ),
            ),
        )
        advanceUntilIdle()
        assertEquals(1, repo.listCourses().size)
        assertEquals(1, repo.listLectures(course.id).size)

        // UserCreateBlock with null afterBlockId appends USER_LOCKED block
        bridge.onRawMessage(
            wireJson.encodeToString(
                BridgeEnvelope(
                    type = BridgeMessageType.USER_CREATE_BLOCK,
                    payload = buildJsonObject {
                        put("lectureId", activeLectureId)
                        put("afterBlockId", JsonNull)
                        put("type", "paragraph")
                        put("contentMd", "Mutex note")
                    },
                ),
            ),
        )
        advanceUntilIdle()
        val blocks = repo.getLectureSnapshot(activeLectureId).blocks
        assertEquals(1, blocks.size)
        assertEquals(BlockStatus.USER_LOCKED, blocks.single().status)
        assertEquals("Mutex note", blocks.single().contentMd)

        // TogglePlayPause with non-matching lectureId starts playback from 0
        bridge.onRawMessage(
            wireJson.encodeToString(
                BridgeEnvelope(
                    type = BridgeMessageType.TOGGLE_PLAY_PAUSE,
                    payload = buildJsonObject { put("lectureId", activeLectureId) },
                ),
            ),
        )
        advanceUntilIdle()
        assertEquals(1, player.playAtCalls.size)
        assertEquals(activeLectureId, player.playAtCalls[0].first)
        assertEquals(0L, player.playAtCalls[0].third)
        bridge.stopObserving()
    }

    @Test
    fun serializesSelectCourseSoSlowThenFastNeverInterleavesCourseAndLecture() = runBlocking {
        val baseRepo = InMemoryNotebookRepository()
        val cSlow = baseRepo.createCourse("Slow Course", "#2563EB", "")
        val cFast = baseRepo.createCourse("Fast Course", "#059669", "")
        val lecSlow = baseRepo.createLecture(cSlow.id, "Slow Lec", "/tmp/s.ogg")
        val lecFast = baseRepo.createLecture(cFast.id, "Fast Lec", "/tmp/f.ogg")

        val delayedRepo = object : NotebookRepository by baseRepo {
            override suspend fun listLectures(courseId: String): List<Lecture> {
                if (courseId == cSlow.id) {
                    delay(150L)
                }
                return baseRepo.listLectures(courseId)
            }
        }
        val stateStore = SessionStateStore(InMemoryStorage())
        val outbound = mutableListOf<BridgeEnvelope>()
        val fastHydrated = CompletableDeferred<Unit>()
        val bridge = WebBridge(
            repository = delayedRepo,
            settingsRepository = FakeSettingsRepository(AppSettings()),
            aiPort = FakeAiCompletionPort(),
            player = FakeLecturePlayer(),
            captureController = FakeCaptureController(baseRepo),
            sessionStateStore = stateStore,
            platformActions = FakePlatformActions(),
            transport = BridgeTransport { raw ->
                val env = wireJson.decodeFromString<BridgeEnvelope>(raw)
                outbound.add(env)
                if (env.requestId == "sel-fast") {
                    fastHydrated.complete(Unit)
                }
            },
            pipelineEvents = MutableSharedFlow(),
            scope = this,
            ioDispatcher = Dispatchers.IO,
        )
        bridge.startObserving()

        bridge.onRawMessage(
            wireJson.encodeToString(
                BridgeEnvelope(BridgeMessageType.SELECT_COURSE, "sel-slow", buildJsonObject { put("courseId", cSlow.id) }),
            ),
        )
        delay(20L)
        bridge.onRawMessage(
            wireJson.encodeToString(
                BridgeEnvelope(BridgeMessageType.SELECT_COURSE, "sel-fast", buildJsonObject { put("courseId", cFast.id) }),
            ),
        )
        fastHydrated.await()

        assertEquals(cFast.id, stateStore.activeCourseId)
        assertEquals(lecFast.id, stateStore.activeLectureId)
        assertTrue(lecSlow.id != stateStore.activeLectureId)
        val lastHydrate = outbound.last { it.type == BridgeMessageType.HYDRATE_STATE }
        assertEquals("sel-fast", lastHydrate.requestId)
        assertEquals(cFast.id, lastHydrate.payload["activeCourseId"]!!.jsonPrimitive.content)
        assertEquals(lecFast.id, lastHydrate.payload["activeLectureId"]!!.jsonPrimitive.content)
        bridge.stopObserving()
    }

    @Test
    fun startLectureGuardsActiveCaptureBeforeStoppingPlaybackAndRequestsNotificationsNonBlockingly() = runTest {
        val dispatcher = StandardTestDispatcher(testScheduler)
        val repo = InMemoryNotebookRepository()
        val settingsRepo = FakeSettingsRepository(AppSettings())
        val player = FakeLecturePlayer()
        val capture = FakeCaptureController(repo)
        val stateStore = SessionStateStore(InMemoryStorage())
        val platform = FakePlatformActions()
        val outbound = mutableListOf<BridgeEnvelope>()

        val workScope = kotlinx.coroutines.CoroutineScope(kotlinx.coroutines.SupervisorJob() + dispatcher)
        val bridge = WebBridge(
            repository = repo,
            settingsRepository = settingsRepo,
            aiPort = FakeAiCompletionPort(),
            player = player,
            captureController = capture,
            sessionStateStore = stateStore,
            platformActions = platform,
            transport = BridgeTransport { raw -> outbound.add(wireJson.decodeFromString(raw)) },
            pipelineEvents = MutableSharedFlow(),
            scope = workScope,
            ioDispatcher = dispatcher,
        )
        bridge.startObserving()

        val course = repo.createCourse("Databases", "#2563EB", "")

        // Case 1: mic=false, notifications=false -> requests ALL, does not start capture
        platform.permissions = PermissionStatus(microphoneGranted = false, notificationsGranted = false, batteryUnrestricted = true)
        bridge.onRawMessage(
            wireJson.encodeToString(
                BridgeEnvelope(BridgeMessageType.START_LECTURE, "s1", buildJsonObject { put("courseId", course.id) }),
            ),
        )
        advanceUntilIdle()
        assertEquals(listOf(PermissionKind.ALL), platform.requestedPermissions)
        assertEquals(0, capture.startedCourses.size)

        // Case 2: mic=true, notifications=false -> requests NOTIFICATIONS non-blockingly AND starts capture
        platform.requestedPermissions.clear()
        platform.permissions = PermissionStatus(microphoneGranted = true, notificationsGranted = false, batteryUnrestricted = true)
        bridge.onRawMessage(
            wireJson.encodeToString(
                BridgeEnvelope(BridgeMessageType.START_LECTURE, "s2", buildJsonObject { put("courseId", course.id); put("title", "SQL") }),
            ),
        )
        advanceUntilIdle()
        assertEquals(listOf(PermissionKind.NOTIFICATIONS), platform.requestedPermissions)
        assertEquals(1, capture.startedCourses.size)
        val activeId = capture.activeLectureId()!!

        // Case 3: StartLecture while already capturing must NOT stop active playback
        player.playAt("other-lecture", "/tmp/other.ogg", 1_000L)
        val stopsBeforeRejectedStart = player.stopCalls
        bridge.onRawMessage(
            wireJson.encodeToString(
                BridgeEnvelope(BridgeMessageType.START_LECTURE, "s3", buildJsonObject { put("courseId", course.id) }),
            ),
        )
        advanceUntilIdle()
        assertEquals(stopsBeforeRejectedStart, player.stopCalls)
        assertEquals(activeId, capture.activeLectureId())
        bridge.stopObserving()
    }

    @Test
    fun handlesJsonNullTestConnectionAndMissingLectureExportWithPlainError() = runTest {
        val dispatcher = StandardTestDispatcher(testScheduler)
        val repo = InMemoryNotebookRepository()
        val settingsRepo = FakeSettingsRepository(AppSettings())
        val stateStore = SessionStateStore(InMemoryStorage())
        val platform = FakePlatformActions()
        val outbound = mutableListOf<BridgeEnvelope>()

        val workScope = kotlinx.coroutines.CoroutineScope(kotlinx.coroutines.SupervisorJob() + dispatcher)
        val bridge = WebBridge(
            repository = repo,
            settingsRepository = settingsRepo,
            aiPort = FakeAiCompletionPort(),
            player = FakeLecturePlayer(),
            captureController = FakeCaptureController(repo),
            sessionStateStore = stateStore,
            platformActions = platform,
            transport = BridgeTransport { raw -> outbound.add(wireJson.decodeFromString(raw)) },
            pipelineEvents = MutableSharedFlow(),
            scope = workScope,
            ioDispatcher = dispatcher,
        )
        bridge.startObserving()

        // TestConnection with { settings: null } must fall back to stored settings
        bridge.onRawMessage(
            wireJson.encodeToString(
                BridgeEnvelope(
                    BridgeMessageType.TEST_CONNECTION,
                    "tc-null",
                    buildJsonObject { put("settings", JsonNull) },
                ),
            ),
        )
        advanceUntilIdle()
        val tcRes = outbound.last { it.type == BridgeMessageType.TEST_CONNECTION_RESULT }
        assertEquals("tc-null", tcRes.requestId)
        assertEquals(true, tcRes.payload["ok"]!!.jsonPrimitive.booleanOrNull)

        // ExportMarkdown on missing lecture emits plain ExportResult(ok = false)
        bridge.onRawMessage(
            wireJson.encodeToString(
                BridgeEnvelope(
                    BridgeMessageType.EXPORT_MARKDOWN,
                    "exp-missing-clip",
                    buildJsonObject { put("lectureId", "no-such-lec"); put("mode", "clipboard") },
                ),
            ),
        )
        bridge.onRawMessage(
            wireJson.encodeToString(
                BridgeEnvelope(
                    BridgeMessageType.EXPORT_MARKDOWN,
                    "exp-missing-file",
                    buildJsonObject { put("lectureId", "no-such-lec"); put("mode", "file") },
                ),
            ),
        )
        advanceUntilIdle()
        val clipFail = outbound.first { it.requestId == "exp-missing-clip" }
        assertEquals(false, clipFail.payload["ok"]!!.jsonPrimitive.booleanOrNull)
        assertEquals("Could not copy notes.", clipFail.payload["message"]!!.jsonPrimitive.content)

        val fileFail = outbound.first { it.requestId == "exp-missing-file" }
        assertEquals(false, fileFail.payload["ok"]!!.jsonPrimitive.booleanOrNull)
        assertEquals("Could not save file on this tablet.", fileFail.payload["message"]!!.jsonPrimitive.content)

        // SetTheme caches lastTheme synchronously in SessionStateStore
        bridge.onRawMessage(
            wireJson.encodeToString(
                BridgeEnvelope(BridgeMessageType.SET_THEME, null, buildJsonObject { put("theme", "dark") }),
            ),
        )
        advanceUntilIdle()
        assertEquals(AppTheme.DARK, stateStore.lastTheme)
        bridge.stopObserving()
    }

    @Test
    fun userEditOnConcurrentlyRetractedOrDeletedBlockEmitsHydrateStateToConvergeWebView() = runTest {
        val dispatcher = StandardTestDispatcher(testScheduler)
        val repo = InMemoryNotebookRepository()
        val settingsRepo = FakeSettingsRepository(AppSettings())
        val stateStore = SessionStateStore(InMemoryStorage())
        val platform = FakePlatformActions()
        val outbound = mutableListOf<BridgeEnvelope>()
        val pipelineEvents = MutableSharedFlow<PipelineEvent>(extraBufferCapacity = 8)

        val workScope = kotlinx.coroutines.CoroutineScope(kotlinx.coroutines.SupervisorJob() + dispatcher)
        val bridge = WebBridge(
            repository = repo,
            settingsRepository = settingsRepo,
            aiPort = FakeAiCompletionPort(),
            player = FakeLecturePlayer(),
            captureController = FakeCaptureController(repo),
            sessionStateStore = stateStore,
            platformActions = platform,
            transport = BridgeTransport { raw -> outbound.add(wireJson.decodeFromString(raw)) },
            pipelineEvents = pipelineEvents,
            scope = workScope,
            ioDispatcher = dispatcher,
        )
        bridge.startObserving()

        val course = repo.createCourse("Math", "#2563EB", "")
        val lecture = repo.createLecture(course.id, "Calculus", "/tmp/calc.ogg")
        val commit = repo.commitLivePatchBatch(
            lecture.id,
            listOf(SanitizedBlockMutation.AppendBlock(type = BlockType.PARAGRAPH, contentMd = "Draft", audioStartMs = 0L, audioEndMs = 1000L)),
            "Draft",
        )
        val blockId = (commit.deltas.single() as BlockDelta.Insert).block.id
        stateStore.activeCourseId = course.id
        stateStore.activeLectureId = lecture.id

        // Concurrently retract the block in SQLite before WebView UserEditBlock arrives
        repo.commitLivePatchBatch(
            lecture.id,
            listOf(SanitizedBlockMutation.RetractBlock(targetBlockId = blockId, reason = "superseded")),
            "",
        )
        outbound.clear()

        bridge.onRawMessage(
            wireJson.encodeToString(
                BridgeEnvelope(
                    BridgeMessageType.USER_EDIT_BLOCK,
                    null,
                    buildJsonObject {
                        put("lectureId", lecture.id)
                        put("blockId", blockId)
                        put("contentMd", "Stale optimistic edit")
                    },
                ),
            ),
        )
        advanceUntilIdle()

        val resyncHydrate = outbound.lastOrNull { it.type == BridgeMessageType.HYDRATE_STATE }
        assertTrue(resyncHydrate != null, "Expected HydrateState resync after UserEditBlock on retracted block")
        assertTrue(resyncHydrate.payload["blocks"]!!.jsonArray.isEmpty())

        // Also test missing/deleted block
        outbound.clear()
        bridge.onRawMessage(
            wireJson.encodeToString(
                BridgeEnvelope(
                    BridgeMessageType.USER_EDIT_BLOCK,
                    null,
                    buildJsonObject {
                        put("lectureId", lecture.id)
                        put("blockId", "non-existent-id")
                        put("contentMd", "Ghost edit")
                    },
                ),
            ),
        )
        advanceUntilIdle()
        assertTrue(outbound.any { it.type == BridgeMessageType.HYDRATE_STATE })
        bridge.stopObserving()
    }

    @Test
    fun deleteLectureDuringInFlightFinalizeLectureCompletesCleanlyWithConsistentState() = runTest {
        val dispatcher = StandardTestDispatcher(testScheduler)
        val repo = InMemoryNotebookRepository()
        val settingsRepo = FakeSettingsRepository(AppSettings())
        val stateStore = SessionStateStore(InMemoryStorage())
        val platform = FakePlatformActions()
        val outbound = mutableListOf<BridgeEnvelope>()
        val pipelineEvents = MutableSharedFlow<PipelineEvent>(extraBufferCapacity = 8)

        val aiStarted = CompletableDeferred<Unit>()
        val allowAiFinish = CompletableDeferred<Unit>()
        val aiPort = FakeAiCompletionPort(
            onConsolidate = { _, _ ->
                aiStarted.complete(Unit)
                allowAiFinish.await()
                com.voicenote.core.model.AiRawResponse("""{"ops":[]}""", "m", 10L)
            },
        )
        val pipeline = com.voicenote.aipipeline.LecturePatchPipeline(
            repository = repo,
            settingsRepository = settingsRepo,
            aiPort = aiPort,
            oggCoalescer = { ByteArray(0) },
        )

        val workScope = kotlinx.coroutines.CoroutineScope(kotlinx.coroutines.SupervisorJob() + dispatcher)
        val bridge = WebBridge(
            repository = repo,
            settingsRepository = settingsRepo,
            aiPort = aiPort,
            player = FakeLecturePlayer(),
            captureController = FakeCaptureController(repo),
            sessionStateStore = stateStore,
            platformActions = platform,
            transport = BridgeTransport { raw -> outbound.add(wireJson.decodeFromString(raw)) },
            pipelineEvents = pipeline.events,
            scope = workScope,
            ioDispatcher = dispatcher,
        )
        bridge.startObserving()

        val course = repo.createCourse("OS", "#2563EB", "")
        val lecture = repo.createLecture(course.id, "Scheduling", "/tmp/lec_sched/master.ogg")
        repo.commitLivePatchBatch(
            lecture.id,
            listOf(SanitizedBlockMutation.AppendBlock(type = BlockType.PARAGRAPH, contentMd = "Draft 1", audioStartMs = 0L, audioEndMs = 1000L)),
            "Draft 1",
        )
        stateStore.activeCourseId = course.id
        stateStore.activeLectureId = lecture.id

        val finalizeJob = kotlinx.coroutines.CoroutineScope(dispatcher).launch {
            pipeline.finalizeLecture(lecture.id)
        }
        aiStarted.await()

        bridge.onRawMessage(
            wireJson.encodeToString(
                BridgeEnvelope(
                    BridgeMessageType.DELETE_LECTURE,
                    "del-1",
                    buildJsonObject { put("lectureId", lecture.id) },
                ),
            ),
        )
        advanceUntilIdle()
        allowAiFinish.complete(Unit)
        finalizeJob.join()
        advanceUntilIdle()

        assertTrue(repo.listLectures(course.id).isEmpty())
        assertNull(stateStore.activeLectureId)
        val lastHydrate = outbound.last { it.type == BridgeMessageType.HYDRATE_STATE }
        assertTrue(lastHydrate.payload["lectures"]!!.jsonArray.isEmpty())
        bridge.stopObserving()
    }

    @Test
    fun serializesPipelinePatchEventsAfterNewerUserEditByResyncingWithHydrateState() = runTest {
        val dispatcher = StandardTestDispatcher(testScheduler)
        val repo = InMemoryNotebookRepository()
        val settingsRepo = FakeSettingsRepository(AppSettings())
        val stateStore = SessionStateStore(InMemoryStorage())
        val platform = FakePlatformActions()
        val outbound = mutableListOf<BridgeEnvelope>()
        val pipelineEvents = MutableSharedFlow<PipelineEvent>(extraBufferCapacity = 16)

        val workScope = kotlinx.coroutines.CoroutineScope(kotlinx.coroutines.SupervisorJob() + dispatcher)
        val bridge = WebBridge(
            repository = repo,
            settingsRepository = settingsRepo,
            aiPort = FakeAiCompletionPort(),
            player = FakeLecturePlayer(),
            captureController = FakeCaptureController(repo),
            sessionStateStore = stateStore,
            platformActions = platform,
            transport = BridgeTransport { raw -> outbound.add(wireJson.decodeFromString(raw)) },
            pipelineEvents = pipelineEvents,
            scope = workScope,
            ioDispatcher = dispatcher,
        )
        bridge.startObserving()

        val course = repo.createCourse("CS", "#2563EB", "")
        val lecture = repo.createLecture(course.id, "Graphs", "/tmp/graphs.ogg")
        stateStore.activeCourseId = course.id
        stateStore.activeLectureId = lecture.id

        // Commit rev 1 (AI block) and rev 2 (User block), then emit UserEditBlock (rev 3) BEFORE stale PipelineEvent(rev 1) arrives
        val commitRev1 = repo.commitLivePatchBatch(
            lecture.id,
            listOf(SanitizedBlockMutation.AppendBlock(type = BlockType.PARAGRAPH, contentMd = "AI rev 1", audioStartMs = 0L, audioEndMs = 1000L)),
            "AI rev 1",
        )
        val commitRev2 = repo.commitLivePatchBatch(
            lecture.id,
            listOf(SanitizedBlockMutation.AppendBlock(type = BlockType.PARAGRAPH, contentMd = "Editable block", audioStartMs = 1000L, audioEndMs = 2000L)),
            "Editable",
        )
        val blk2Id = (commitRev2.deltas.single() as BlockDelta.Insert).block.id

        bridge.onRawMessage(
            wireJson.encodeToString(
                BridgeEnvelope(
                    BridgeMessageType.USER_EDIT_BLOCK,
                    null,
                    buildJsonObject {
                        put("lectureId", lecture.id)
                        put("blockId", blk2Id)
                        put("contentMd", "User rev 3")
                    },
                ),
            ),
        )
        advanceUntilIdle()

        outbound.clear()
        // Now delayed PatchCommitted(rev 1) arrives from pipelineEvents AFTER rev 3 was already emitted
        pipelineEvents.emit(PipelineEvent.PatchCommitted(lecture.id, commitRev1))
        advanceUntilIdle()

        // WebBridge must NOT emit out-of-order rev 1 ApplyPatchOps after rev 3; instead it resyncs via HydrateState (or guarantees order)
        val sentOutOfOrderPatch = outbound.any {
            it.type == BridgeMessageType.APPLY_PATCH_OPS &&
                it.payload["revision"]!!.jsonPrimitive.content.toLong() <= 1L
        }
        assertFalse(sentOutOfOrderPatch, "Must not emit out-of-order rev 1 ApplyPatchOps after rev 3")
        assertTrue(outbound.any { it.type == BridgeMessageType.HYDRATE_STATE })
        bridge.stopObserving()
    }

    @Test
    fun refreshPermissionsHydrateNeverEmitsStaleRevisionAfterConcurrentPatchCommitted() = runTest {
        val dispatcher = StandardTestDispatcher(testScheduler)
        val baseRepo = InMemoryNotebookRepository()
        val settingsRepo = FakeSettingsRepository(AppSettings())
        val stateStore = SessionStateStore(InMemoryStorage())
        val platform = FakePlatformActions()
        val outbound = mutableListOf<BridgeEnvelope>()
        val pipelineEvents = MutableSharedFlow<PipelineEvent>(extraBufferCapacity = 16)

        val course = baseRepo.createCourse("Algorithms", "#2563EB", "")
        val lecture = baseRepo.createLecture(course.id, "DP", "/tmp/dp.ogg")
        baseRepo.commitLivePatchBatch(
            lecture.id,
            listOf(SanitizedBlockMutation.AppendBlock(type = BlockType.PARAGRAPH, contentMd = "Rev 1 block", audioStartMs = 0L, audioEndMs = 1000L)),
            "Rev 1 block",
        )
        stateStore.activeCourseId = course.id
        stateStore.activeLectureId = lecture.id

        val firstSnapshotStarted = CompletableDeferred<Unit>()
        val allowFirstSnapshotReturn = CompletableDeferred<Unit>()
        var snapshotCalls = 0
        val racingRepo = object : NotebookRepository by baseRepo {
            override suspend fun getLectureSnapshot(lectureId: String) =
                baseRepo.getLectureSnapshot(lectureId).also { snapshot ->
                    snapshotCalls++
                    if (snapshotCalls == 1) {
                        firstSnapshotStarted.complete(Unit)
                        allowFirstSnapshotReturn.await()
                    }
                }
        }

        val workScope = kotlinx.coroutines.CoroutineScope(kotlinx.coroutines.SupervisorJob() + dispatcher)
        val bridge = WebBridge(
            repository = racingRepo,
            settingsRepository = settingsRepo,
            aiPort = FakeAiCompletionPort(),
            player = FakeLecturePlayer(),
            captureController = FakeCaptureController(baseRepo),
            sessionStateStore = stateStore,
            platformActions = platform,
            transport = BridgeTransport { raw -> outbound.add(wireJson.decodeFromString(raw)) },
            pipelineEvents = pipelineEvents,
            scope = workScope,
            ioDispatcher = dispatcher,
        )
        bridge.startObserving()

        // Start refreshPermissions() -> buildHydratePayload() reads rev 1 and suspends before sendHydrate
        bridge.refreshPermissions()
        dispatcher.scheduler.runCurrent()
        firstSnapshotStarted.await()

        // Concurrently commit rev 2 and deliver PatchCommitted(rev 2) before first buildHydratePayload() finishes
        val commitRev2 = baseRepo.commitLivePatchBatch(
            lecture.id,
            listOf(SanitizedBlockMutation.AppendBlock(type = BlockType.PARAGRAPH, contentMd = "Rev 2 block", audioStartMs = 1000L, audioEndMs = 2000L)),
            "Rev 2 block",
        )
        pipelineEvents.emit(PipelineEvent.PatchCommitted(lecture.id, commitRev2))
        dispatcher.scheduler.runCurrent()

        // Release stale rev 1 snapshot
        allowFirstSnapshotReturn.complete(Unit)
        advanceUntilIdle()

        val applyIdx = outbound.indexOfFirst { it.type == BridgeMessageType.APPLY_PATCH_OPS }
        assertTrue(applyIdx >= 0, "Expected ApplyPatchOps(rev=2) to be sent")
        val staleHydrateAfterApply = outbound.drop(applyIdx + 1).any {
            it.type == BridgeMessageType.HYDRATE_STATE &&
                (it.payload["revision"]!!.jsonPrimitive.content.toLong()) < 2L
        }
        assertFalse(staleHydrateAfterApply, "Must never emit stale HydrateState(rev=1) after ApplyPatchOps(rev=2)")
        val finalHydrate = outbound.lastOrNull { it.type == BridgeMessageType.HYDRATE_STATE }
        assertTrue(finalHydrate != null && finalHydrate.payload["revision"]!!.jsonPrimitive.content.toLong() >= 2L)
        bridge.stopObserving()
    }

    @Test
    fun userEditCodeBlockWithExplicitNullCodeLangClearsExistingLanguageToPlainText() = runTest {
        val dispatcher = StandardTestDispatcher(testScheduler)
        val repo = InMemoryNotebookRepository()
        val settingsRepo = FakeSettingsRepository(AppSettings())
        val stateStore = SessionStateStore(InMemoryStorage())
        val platform = FakePlatformActions()
        val outbound = mutableListOf<BridgeEnvelope>()

        val workScope = kotlinx.coroutines.CoroutineScope(kotlinx.coroutines.SupervisorJob() + dispatcher)
        val bridge = WebBridge(
            repository = repo,
            settingsRepository = settingsRepo,
            aiPort = FakeAiCompletionPort(),
            player = FakeLecturePlayer(),
            captureController = FakeCaptureController(repo),
            sessionStateStore = stateStore,
            platformActions = platform,
            transport = BridgeTransport { raw -> outbound.add(wireJson.decodeFromString(raw)) },
            pipelineEvents = MutableSharedFlow(),
            scope = workScope,
            ioDispatcher = dispatcher,
        )
        bridge.startObserving()

        val course = repo.createCourse("Compilers", "#2563EB", "")
        val lecture = repo.createLecture(course.id, "Lexing", "/tmp/lex.ogg")
        val init = repo.commitLivePatchBatch(
            lecture.id,
            listOf(
                SanitizedBlockMutation.AppendBlock(
                    type = BlockType.CODE,
                    contentMd = "print(1)",
                    codeLang = "python",
                    audioStartMs = 0L,
                    audioEndMs = 1000L,
                ),
            ),
            "print(1)",
        )
        val codeBlockId = (init.deltas.single() as BlockDelta.Insert).block.id
        stateStore.activeCourseId = course.id
        stateStore.activeLectureId = lecture.id

        // Switch from python to Plain Text (codeLang: null)
        bridge.onRawMessage(
            wireJson.encodeToString(
                BridgeEnvelope(
                    BridgeMessageType.USER_EDIT_BLOCK,
                    null,
                    buildJsonObject {
                        put("lectureId", lecture.id)
                        put("blockId", codeBlockId)
                        put("type", "code")
                        put("contentMd", "plain text snippet")
                        put("codeLang", JsonNull)
                    },
                ),
            ),
        )
        advanceUntilIdle()

        val stored = repo.getLectureSnapshot(lecture.id).blocks.single()
        assertNull(stored.codeLang, "Expected codeLang cleared to null in repository")
        val patch = outbound.last { it.type == BridgeMessageType.APPLY_PATCH_OPS }
        val blockPayload = patch.payload["mutations"]!!.jsonArray[0].jsonObject["block"]!!.jsonObject
        assertEquals(JsonNull, blockPayload["codeLang"], "Expected echoed ApplyPatchOps codeLang to be null")
        bridge.stopObserving()
    }

    @Test
    fun hydrateStateRedactsRawSecretsAndEmitsVaultFlags() = runTest {
        val dispatcher = StandardTestDispatcher(testScheduler)
        val repo = InMemoryNotebookRepository()
        val settingsRepo = FakeSettingsRepository(
            AppSettings(
                baseUrl = "https://notes.example.edu/v1",
                apiKey = "sk-top-secret-key",
                liveModel = "gemini-4-hydrogen-low",
                consolidatorModel = "gemini-4-hydrogen-medium",
                cfAccessClientId = "cf-client-123",
                cfAccessClientSecret = "cf-top-secret-value",
                theme = AppTheme.DARK,
                vaultStatus = VaultStatus.OK,
            ),
        )
        val rawOutbound = mutableListOf<String>()
        val outbound = mutableListOf<BridgeEnvelope>()
        val workScope = kotlinx.coroutines.CoroutineScope(kotlinx.coroutines.SupervisorJob() + dispatcher)
        val bridge = WebBridge(
            repository = repo,
            settingsRepository = settingsRepo,
            aiPort = FakeAiCompletionPort(),
            player = FakeLecturePlayer(),
            captureController = FakeCaptureController(repo),
            sessionStateStore = SessionStateStore(InMemoryStorage()),
            platformActions = FakePlatformActions(),
            transport = BridgeTransport { raw ->
                rawOutbound.add(raw)
                outbound.add(wireJson.decodeFromString(raw))
            },
            pipelineEvents = MutableSharedFlow(),
            scope = workScope,
            ioDispatcher = dispatcher,
        )
        bridge.startObserving()

        bridge.onRawMessage(
            wireJson.encodeToString(
                BridgeEnvelope(BridgeMessageType.READY, "r-redact", buildJsonObject { put("anchorBlockId", JsonNull) }),
            ),
        )
        advanceUntilIdle()

        val rawHydrate = rawOutbound.last()
        assertFalse(rawHydrate.contains("sk-top-secret-key"), "HydrateState wire JSON must never leak apiKey")
        assertFalse(rawHydrate.contains("cf-top-secret-value"), "HydrateState wire JSON must never leak cfAccessClientSecret")

        val hydrateSettings = outbound.last { it.type == BridgeMessageType.HYDRATE_STATE }
            .payload["settings"]!!.jsonObject
        assertEquals("", hydrateSettings["apiKey"]!!.jsonPrimitive.content)
        assertEquals("", hydrateSettings["cfAccessClientSecret"]!!.jsonPrimitive.content)
        assertEquals(true, hydrateSettings["hasApiKey"]!!.jsonPrimitive.booleanOrNull)
        assertEquals(true, hydrateSettings["hasCfAccess"]!!.jsonPrimitive.booleanOrNull)
        assertEquals("ok", hydrateSettings["vaultStatus"]!!.jsonPrimitive.content)
        assertEquals("cf-client-123", hydrateSettings["cfAccessClientId"]!!.jsonPrimitive.content)
        bridge.stopObserving()
    }

    @Test
    fun saveSettingsPartialSecretMergePreservesClearsOverwritesAndRecoversCorruptedVault() = runTest {
        val dispatcher = StandardTestDispatcher(testScheduler)
        val repo = InMemoryNotebookRepository()
        val settingsRepo = FakeSettingsRepository(
            AppSettings(
                baseUrl = "https://initial.example.edu/v1",
                apiKey = "sk-keep-me",
                cfAccessClientId = "cf-id",
                cfAccessClientSecret = "cf-keep-me",
                theme = AppTheme.LIGHT,
                vaultStatus = VaultStatus.OK,
            ),
        )
        val outbound = mutableListOf<BridgeEnvelope>()
        val workScope = kotlinx.coroutines.CoroutineScope(kotlinx.coroutines.SupervisorJob() + dispatcher)
        val bridge = WebBridge(
            repository = repo,
            settingsRepository = settingsRepo,
            aiPort = FakeAiCompletionPort(),
            player = FakeLecturePlayer(),
            captureController = FakeCaptureController(repo),
            sessionStateStore = SessionStateStore(InMemoryStorage()),
            platformActions = FakePlatformActions(),
            transport = BridgeTransport { raw -> outbound.add(wireJson.decodeFromString(raw)) },
            pipelineEvents = MutableSharedFlow(),
            scope = workScope,
            ioDispatcher = dispatcher,
        )
        bridge.startObserving()

        fun saveSettingsPayload(
            baseUrl: String,
            apiKey: String = "",
            cfSecret: String = "",
            clearApiKey: Boolean? = null,
            clearCfSecret: Boolean? = null,
        ) {
            bridge.onRawMessage(
                wireJson.encodeToString(
                    BridgeEnvelope(
                        BridgeMessageType.SAVE_SETTINGS,
                        null,
                        buildJsonObject {
                            put(
                                "settings",
                                buildJsonObject {
                                    put("baseUrl", baseUrl)
                                    put("apiKey", apiKey)
                                    put("liveModel", AppSettings.DEFAULT_LIVE_MODEL)
                                    put("consolidatorModel", AppSettings.DEFAULT_CONSOLIDATOR_MODEL)
                                    put("cfAccessClientId", "cf-id")
                                    put("cfAccessClientSecret", cfSecret)
                                    put("theme", "dark")
                                    if (clearApiKey != null) put("clearApiKey", clearApiKey)
                                    if (clearCfSecret != null) put("clearCfAccessSecret", clearCfSecret)
                                },
                            )
                        },
                    ),
                ),
            )
        }

        // 1. Blank incoming secrets without clear flags preserve vaulted secrets
        saveSettingsPayload(baseUrl = "https://updated.example.edu/v1")
        advanceUntilIdle()
        assertEquals("https://updated.example.edu/v1", settingsRepo.getSettings().baseUrl)
        assertEquals("sk-keep-me", settingsRepo.getSettings().apiKey)
        assertEquals("cf-keep-me", settingsRepo.getSettings().cfAccessClientSecret)
        val afterKeep = outbound.last { it.type == BridgeMessageType.HYDRATE_STATE }.payload["settings"]!!.jsonObject
        assertEquals("", afterKeep["apiKey"]!!.jsonPrimitive.content)
        assertEquals(true, afterKeep["hasApiKey"]!!.jsonPrimitive.booleanOrNull)
        assertEquals(true, afterKeep["hasCfAccess"]!!.jsonPrimitive.booleanOrNull)

        // 2. Explicit clearApiKey clears only apiKey while keeping cfAccessClientSecret
        saveSettingsPayload(baseUrl = "https://updated.example.edu/v1", clearApiKey = true)
        advanceUntilIdle()
        assertEquals("", settingsRepo.getSettings().apiKey)
        assertEquals("cf-keep-me", settingsRepo.getSettings().cfAccessClientSecret)
        val afterClearApi = outbound.last { it.type == BridgeMessageType.HYDRATE_STATE }.payload["settings"]!!.jsonObject
        assertEquals(false, afterClearApi["hasApiKey"]!!.jsonPrimitive.booleanOrNull)
        assertEquals(true, afterClearApi["hasCfAccess"]!!.jsonPrimitive.booleanOrNull)

        // 3. Overwrite apiKey and clear cfAccessClientSecret
        saveSettingsPayload(
            baseUrl = "https://updated.example.edu/v1",
            apiKey = "sk-rotated",
            clearCfSecret = true,
        )
        advanceUntilIdle()
        assertEquals("sk-rotated", settingsRepo.getSettings().apiKey)
        assertEquals("", settingsRepo.getSettings().cfAccessClientSecret)

        // 4. Corrupted vault recovery via full reset (clearApiKey=true && clearCfAccessSecret=true)
        settingsRepo.saveSettings(
            settingsRepo.getSettings().copy(
                apiKey = "",
                cfAccessClientSecret = "",
                hasApiKey = false,
                hasCfAccess = false,
                vaultStatus = VaultStatus.CORRUPTED,
            ),
        )
        saveSettingsPayload(
            baseUrl = "https://updated.example.edu/v1",
            clearApiKey = true,
            clearCfSecret = true,
        )
        advanceUntilIdle()
        assertEquals(1, settingsRepo.resetVaultCalls)
        assertEquals(VaultStatus.OK, settingsRepo.getSettings().vaultStatus)
        assertEquals("https://updated.example.edu/v1", settingsRepo.getSettings().baseUrl)
        val afterReset = outbound.last { it.type == BridgeMessageType.HYDRATE_STATE }.payload["settings"]!!.jsonObject
        assertEquals("ok", afterReset["vaultStatus"]!!.jsonPrimitive.content)
        bridge.stopObserving()
    }

    @Test
    fun testConnectionMergesTransientNonSecretEditsWithVaultedSecrets() = runTest {
        val dispatcher = StandardTestDispatcher(testScheduler)
        val repo = InMemoryNotebookRepository()
        val settingsRepo = FakeSettingsRepository(
            AppSettings(
                baseUrl = "https://prod.example.edu/v1",
                apiKey = "sk-vaulted-auth",
                cfAccessClientId = "cf-prod",
                cfAccessClientSecret = "cf-vaulted-secret",
                theme = AppTheme.LIGHT,
                vaultStatus = VaultStatus.OK,
            ),
        )
        val capturedSettings = mutableListOf<AppSettings>()
        val aiPort = FakeAiCompletionPort(
            onTest = { settings ->
                capturedSettings.add(settings)
                EndpointHealth(ok = true, latencyMs = 25L, model = settings.liveModel)
            },
        )
        val outbound = mutableListOf<BridgeEnvelope>()
        val workScope = kotlinx.coroutines.CoroutineScope(kotlinx.coroutines.SupervisorJob() + dispatcher)
        val bridge = WebBridge(
            repository = repo,
            settingsRepository = settingsRepo,
            aiPort = aiPort,
            player = FakeLecturePlayer(),
            captureController = FakeCaptureController(repo),
            sessionStateStore = SessionStateStore(InMemoryStorage()),
            platformActions = FakePlatformActions(),
            transport = BridgeTransport { raw -> outbound.add(wireJson.decodeFromString(raw)) },
            pipelineEvents = MutableSharedFlow(),
            scope = workScope,
            ioDispatcher = dispatcher,
        )
        bridge.startObserving()

        // 1. Transient baseUrl edit with blank apiKey merges with vaulted secrets
        bridge.onRawMessage(
            wireJson.encodeToString(
                BridgeEnvelope(
                    BridgeMessageType.TEST_CONNECTION,
                    "tc-merge",
                    buildJsonObject {
                        put(
                            "settings",
                            buildJsonObject {
                                put("baseUrl", "https://staging.example.edu/v1")
                                put("apiKey", "")
                                put("liveModel", "gemini-4-hydrogen-fast")
                                put("consolidatorModel", AppSettings.DEFAULT_CONSOLIDATOR_MODEL)
                                put("cfAccessClientId", "cf-staging")
                                put("cfAccessClientSecret", "")
                                put("theme", "light")
                            },
                        )
                    },
                ),
            ),
        )
        advanceUntilIdle()
        assertEquals(1, capturedSettings.size)
        assertEquals("https://staging.example.edu/v1", capturedSettings[0].baseUrl)
        assertEquals("sk-vaulted-auth", capturedSettings[0].apiKey)
        assertEquals("cf-staging", capturedSettings[0].cfAccessClientId)
        assertEquals("cf-vaulted-secret", capturedSettings[0].cfAccessClientSecret)
        // Stored settings must remain untouched by transient TestConnection
        assertEquals("https://prod.example.edu/v1", settingsRepo.getSettings().baseUrl)

        // 2. TestConnection with clearApiKey=true tests with empty apiKey while keeping vaulted cfSecret
        bridge.onRawMessage(
            wireJson.encodeToString(
                BridgeEnvelope(
                    BridgeMessageType.TEST_CONNECTION,
                    "tc-clear",
                    buildJsonObject {
                        put(
                            "settings",
                            buildJsonObject {
                                put("baseUrl", "https://staging.example.edu/v1")
                                put("apiKey", "")
                                put("liveModel", AppSettings.DEFAULT_LIVE_MODEL)
                                put("consolidatorModel", AppSettings.DEFAULT_CONSOLIDATOR_MODEL)
                                put("cfAccessClientId", "cf-staging")
                                put("cfAccessClientSecret", "")
                                put("theme", "light")
                                put("clearApiKey", true)
                            },
                        )
                    },
                ),
            ),
        )
        advanceUntilIdle()
        assertEquals(2, capturedSettings.size)
        assertEquals("", capturedSettings[1].apiKey)
        assertEquals("cf-vaulted-secret", capturedSettings[1].cfAccessClientSecret)
        bridge.stopObserving()
    }

    @Test
    fun saveSettingsAndTestConnectionWithOmittedSecretFieldsPreserveVaultedSecrets() = runTest {
        val dispatcher = StandardTestDispatcher(testScheduler)
        val repo = InMemoryNotebookRepository()
        val settingsRepo = FakeSettingsRepository(
            AppSettings(
                baseUrl = "https://vaulted.example.edu/v1",
                apiKey = "sk-real-vaulted",
                liveModel = "gemini-4-hydrogen-low",
                consolidatorModel = "gemini-4-hydrogen-medium",
                cfAccessClientId = "cf-id-vaulted",
                cfAccessClientSecret = "cf-real-vaulted",
                theme = AppTheme.LIGHT,
                vaultStatus = VaultStatus.OK,
            ),
        )
        val capturedTestSettings = mutableListOf<AppSettings>()
        val aiPort = FakeAiCompletionPort(
            onTest = { settings ->
                capturedTestSettings.add(settings)
                EndpointHealth(ok = true, latencyMs = 15L, model = settings.liveModel)
            },
        )
        val outbound = mutableListOf<BridgeEnvelope>()
        val workScope = kotlinx.coroutines.CoroutineScope(kotlinx.coroutines.SupervisorJob() + dispatcher)
        val bridge = WebBridge(
            repository = repo,
            settingsRepository = settingsRepo,
            aiPort = aiPort,
            player = FakeLecturePlayer(),
            captureController = FakeCaptureController(repo),
            sessionStateStore = SessionStateStore(InMemoryStorage()),
            platformActions = FakePlatformActions(),
            transport = BridgeTransport { raw -> outbound.add(wireJson.decodeFromString(raw)) },
            pipelineEvents = MutableSharedFlow(),
            scope = workScope,
            ioDispatcher = dispatcher,
        )
        bridge.startObserving()

        // 1. SaveSettings JSON omitting apiKey & cfAccessClientSecret must NOT inject AppSettings.DEFAULT_API_KEY ("sk-test")
        bridge.onRawMessage(
            wireJson.encodeToString(
                BridgeEnvelope(
                    BridgeMessageType.SAVE_SETTINGS,
                    "save-omitted",
                    buildJsonObject {
                        put(
                            "settings",
                            buildJsonObject {
                                put("baseUrl", "https://updated.example.edu/v1")
                                put("theme", "dark")
                            },
                        )
                    },
                ),
            ),
        )
        advanceUntilIdle()
        val storedAfterSave = settingsRepo.getSettings()
        assertEquals("https://updated.example.edu/v1", storedAfterSave.baseUrl)
        assertEquals("sk-real-vaulted", storedAfterSave.apiKey)
        assertEquals("cf-real-vaulted", storedAfterSave.cfAccessClientSecret)
        assertEquals("cf-id-vaulted", storedAfterSave.cfAccessClientId)
        assertEquals(AppTheme.DARK, storedAfterSave.theme)

        // 2. TestConnection JSON omitting baseUrl & apiKey must merge with vaulted settings, never "sk-test" / loopback
        bridge.onRawMessage(
            wireJson.encodeToString(
                BridgeEnvelope(
                    BridgeMessageType.TEST_CONNECTION,
                    "tc-omitted",
                    buildJsonObject {
                        put(
                            "settings",
                            buildJsonObject {
                                put("liveModel", "gemini-4-hydrogen-fast")
                            },
                        )
                    },
                ),
            ),
        )
        advanceUntilIdle()
        assertEquals(1, capturedTestSettings.size)
        assertEquals("https://updated.example.edu/v1", capturedTestSettings[0].baseUrl)
        assertEquals("sk-real-vaulted", capturedTestSettings[0].apiKey)
        assertEquals("cf-real-vaulted", capturedTestSettings[0].cfAccessClientSecret)
        assertEquals("gemini-4-hydrogen-fast", capturedTestSettings[0].liveModel)
        bridge.stopObserving()
    }

    private class InMemoryStorage : KeyValueStorage {
        private val map = linkedMapOf<String, String>()
        override fun getString(key: String): String? = map[key]
        override fun putString(key: String, value: String?) {
            if (value == null) map.remove(key) else map[key] = value
        }
    }

    private class FakeCaptureController(
        private val repo: InMemoryNotebookRepository,
    ) : CaptureController {
        private val flow = MutableStateFlow(
            AudioStatusPayload(null, CaptureState.IDLE, 0L, -60f, 0, false),
        )
        override val audioStatusFlow: StateFlow<AudioStatusPayload> = flow
        val startedCourses = mutableListOf<Pair<String, String?>>()
        private var currentLectureId: String? = null

        override fun activeLectureId(): String? = currentLectureId
        override fun isActivelyCapturing(lectureId: String): Boolean = currentLectureId == lectureId

        override suspend fun startLecture(courseId: String, title: String?): Lecture {
            startedCourses.add(courseId to title)
            val lecture = repo.createLecture(courseId, title ?: "Lecture 1", "/tmp/master.ogg")
            currentLectureId = lecture.id
            flow.value = AudioStatusPayload(lecture.id, CaptureState.RECORDING, 0L, -25f, 0, false)
            return lecture
        }

        override suspend fun pauseLecture(lectureId: String) {
            repo.updateLectureStatus(lectureId, LectureStatus.PAUSED, 5_000L)
            flow.value = flow.value.copy(captureState = CaptureState.PAUSED)
        }

        override suspend fun resumeLecture(lectureId: String) {
            repo.updateLectureStatus(lectureId, LectureStatus.RECORDING, 5_000L)
            flow.value = flow.value.copy(captureState = CaptureState.RECORDING, isSilenced = false)
        }

        override suspend fun stopLecture(lectureId: String) {
            repo.updateLectureStatus(lectureId, LectureStatus.COMPLETED, 10_000L)
            currentLectureId = null
            flow.value = AudioStatusPayload(null, CaptureState.IDLE, 0L, -60f, 0, false)
        }
    }

    private class FakePlatformActions : PlatformActions {
        var permissions = PermissionStatus(microphoneGranted = true, notificationsGranted = true, batteryUnrestricted = true)
        val requestedPermissions = mutableListOf<PermissionKind>()
        val restoredAnchors = mutableListOf<String>()
        val exportedFiles = mutableListOf<Pair<String, String>>()
        var lastTheme: AppTheme? = null

        override fun currentPermissions(): PermissionStatus = permissions
        override fun requestPermissions(kind: PermissionKind) {
            requestedPermissions.add(kind)
        }

        override fun copyToClipboard(text: String): Boolean = true
        override fun launchFileExport(suggestedFileName: String, content: String) {
            exportedFiles.add(suggestedFileName to content)
        }

        override fun onThemeChanged(theme: AppTheme) {
            lastTheme = theme
        }

        override fun restoreAnchor(blockId: String) {
            restoredAnchors.add(blockId)
        }

        override fun deleteAudioDirectory(audioPath: String) = Unit
    }
}
