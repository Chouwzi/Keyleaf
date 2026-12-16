package com.keyleaf.app.bridge

import android.app.ApplicationExitInfo
import android.media.AudioDeviceInfo
import android.webkit.JavascriptInterface
import com.keyleaf.aipipeline.LecturePatchPipeline
import com.keyleaf.aipipeline.PipelineEvent
import com.keyleaf.app.MainActivity
import com.keyleaf.app.capture.AbnormalExitProvider
import com.keyleaf.app.capture.AbnormalProcessExit
import com.keyleaf.app.capture.InterruptedLectureReconciler
import com.keyleaf.app.ui.PermissionHelper
import com.keyleaf.app.worker.OutboxDrainScheduler
import com.keyleaf.audioplayback.Media3LecturePlayer
import com.keyleaf.audioplayback.MetadataAwareLecturePlayer
import com.keyleaf.audioplayback.PlaybackMediaMetadata
import com.keyleaf.core.model.LectureMedia
import com.keyleaf.core.model.AbnormalTerminationInfo
import com.keyleaf.core.model.AiRawResponse
import com.keyleaf.core.model.AppSettings
import com.keyleaf.core.model.AppTheme
import com.keyleaf.core.model.AudioStatusPayload
import com.keyleaf.core.model.BlockDelta
import com.keyleaf.core.model.BlockStatus
import com.keyleaf.core.model.AndroidImportProgress
import com.keyleaf.core.model.AndroidSelectedFile
import com.keyleaf.core.model.BlockType
import com.keyleaf.core.model.CapturePace
import com.keyleaf.core.model.CaptureProjection
import com.keyleaf.core.model.CaptureSourceKind
import com.keyleaf.core.model.CaptureSourceOption
import com.keyleaf.core.model.CaptureState
import com.keyleaf.core.model.Course
import com.keyleaf.core.model.DocumentProjection
import com.keyleaf.core.model.EndpointHealth
import com.keyleaf.core.model.FinalReviewDepth
import com.keyleaf.core.model.HostCapabilities
import com.keyleaf.core.model.HostDomain
import com.keyleaf.core.model.HostErrorCode
import com.keyleaf.core.model.HostIntentOp
import com.keyleaf.core.model.HostLinkCodec
import com.keyleaf.core.model.HostLinkFrame
import com.keyleaf.core.model.IntentReplyFrame
import com.keyleaf.core.model.IntentRequestFrame
import com.keyleaf.core.model.Lecture
import com.keyleaf.core.model.LectureStatus
import com.keyleaf.core.model.NoteSummaryStyle
import com.keyleaf.core.model.PermissionStatus
import com.keyleaf.core.model.PlaybackProgress
import com.keyleaf.core.model.SanitizedBlockMutation
import com.keyleaf.core.model.StatePatchFrame
import com.keyleaf.core.model.StatePatchKind
import com.keyleaf.core.model.TelemetryFrame
import com.keyleaf.core.model.TelemetryKind
import com.keyleaf.core.model.VaultProjection
import com.keyleaf.core.model.VaultStatus
import com.keyleaf.core.port.NotebookRepository
import com.keyleaf.core.testutil.FakeAiCompletionPort
import com.keyleaf.core.testutil.FakeLecturePlayer
import com.keyleaf.core.testutil.FakeSettingsRepository
import com.keyleaf.core.testutil.InMemoryNotebookRepository
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.decodeFromJsonElement
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import java.io.File
import java.util.regex.Pattern
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertIs
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

@OptIn(ExperimentalCoroutinesApi::class)
class WebBridgeTest {

    private val strictJson = HostLinkCodec.strictJson

    private fun encodeIntent(
        intentId: String,
        domain: HostDomain,
        op: String,
        payload: JsonObject = buildJsonObject {},
    ): String = HostLinkCodec.encodeFrame(
        IntentRequestFrame(intentId = intentId, domain = domain, op = op, payload = payload),
    )

    @Test
    fun handlesAllFourDomainHandlersOverStrictHostLinkFrames() = runTest {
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
        val outbound = mutableListOf<HostLinkFrame>()
        val rawOutbound = mutableListOf<String>()
        val pipelineEvents = MutableSharedFlow<PipelineEvent>(extraBufferCapacity = 16)

        val workScope = CoroutineScope(SupervisorJob() + dispatcher)
        val bridge = WebBridge(
            repository = repo,
            settingsRepository = settingsRepo,
            aiPort = aiPort,
            player = player,
            captureController = capture,
            sessionStateStore = stateStore,
            platformActions = platform,
            transport = BridgeTransport { raw ->
                rawOutbound.add(raw)
                // Every single frame sent by Android MUST validate strictly against HostLink v2 schema models!
                outbound.add(HostLinkCodec.decodeAndValidate(raw))
            },
            pipelineEvents = pipelineEvents,
            scope = workScope,
            ioDispatcher = dispatcher,
        )
        bridge.startObserving()

        fun send(
            id: String,
            domain: HostDomain,
            op: String,
            payload: JsonObject = buildJsonObject {},
        ) {
            bridge.onRawMessage(encodeIntent(id, domain, op, payload))
        }

        // 1. notebook.saveCourse + notebook.ready
        send(
            "op_save_c",
            HostDomain.NOTEBOOK,
            HostIntentOp.NOTEBOOK_SAVE_COURSE,
            buildJsonObject {
                put("title", "Data Structures")
                put("colorHex", "#2563EB")
                put("glossaryHint", "AVL, BST")
            },
        )
        advanceUntilIdle()
        val saveReply = outbound.filterIsInstance<IntentReplyFrame>().last { it.intentId == "op_save_c" }
        assertTrue(saveReply.ok)
        val nbReset1 = outbound.filterIsInstance<StatePatchFrame>().last {
            it.domain == HostDomain.NOTEBOOK && it.kind == StatePatchKind.RESET
        }
        val doc1 = strictJson.decodeFromJsonElement<DocumentProjection>(nbReset1.patch)
        assertEquals(1, doc1.courses.size)
        val courseId = doc1.courses.single().id

        // 2. capture.start blocked when microphone permission missing -> PERMISSION_DENIED
        platform.permissions = PermissionStatus(microphoneGranted = false, notificationsGranted = true, batteryUnrestricted = true)
        send("op_cap_denied", HostDomain.CAPTURE, HostIntentOp.CAPTURE_START, buildJsonObject { put("courseId", courseId) })
        advanceUntilIdle()
        assertEquals(listOf(PermissionKind.MICROPHONE), platform.requestedPermissions)
        assertEquals(0, capture.startedCourses.size)
        val deniedReply = outbound.filterIsInstance<IntentReplyFrame>().last { it.intentId == "op_cap_denied" }
        assertFalse(deniedReply.ok)
        assertEquals(HostErrorCode.PERMISSION_DENIED, deniedReply.error?.code)

        // 3. capture.requestPermissions + capture.selectSource + capture.start
        platform.permissions = PermissionStatus(microphoneGranted = true, notificationsGranted = true, batteryUnrestricted = false)
        send("op_perm", HostDomain.CAPTURE, HostIntentOp.CAPTURE_REQUEST_PERMISSIONS, buildJsonObject { put("kind", "microphone") })
        send("op_src_ok", HostDomain.CAPTURE, HostIntentOp.CAPTURE_SELECT_SOURCE, buildJsonObject { put("sourceId", "mic_default") })
        send("op_src_bad", HostDomain.CAPTURE, HostIntentOp.CAPTURE_SELECT_SOURCE, buildJsonObject { put("sourceId", "nonexistent") })
        send("op_cap_start", HostDomain.CAPTURE, HostIntentOp.CAPTURE_START, buildJsonObject { put("courseId", courseId); put("title", "Trees") })
        advanceUntilIdle()
        assertFalse(outbound.filterIsInstance<IntentReplyFrame>().last { it.intentId == "op_src_bad" }.ok)
        val lectureId = capture.activeLectureId()!!
        assertEquals<List<Pair<String, String?>>>(listOf(courseId to "Trees"), capture.startedCourses)
        assertTrue(player.stopCalls >= 1)

        // 4. capture.pause + capture.resume
        send("op_pause", HostDomain.CAPTURE, HostIntentOp.CAPTURE_PAUSE, buildJsonObject { put("lectureId", lectureId) })
        advanceUntilIdle()
        assertEquals(CaptureState.PAUSED, capture.audioStatusFlow.value.captureState)
        send("op_resume", HostDomain.CAPTURE, HostIntentOp.CAPTURE_RESUME, buildJsonObject { put("lectureId", lectureId) })
        advanceUntilIdle()
        assertEquals(CaptureState.RECORDING, capture.audioStatusFlow.value.captureState)

        // 5. Pipeline events -> TelemetryFrame(caption) + StatePatchFrame(DELTA, NOTEBOOK)
        pipelineEvents.emit(PipelineEvent.TranscriptUpdated(lectureId, "Binary search runs in O(log n)", 1_200L))
        val commit = repo.commitLivePatchBatch(
            lectureId,
            listOf(SanitizedBlockMutation.AppendBlock(type = BlockType.PARAGRAPH, contentMd = "Intro", audioStartMs = 0L, audioEndMs = 1_000L)),
            "Intro",
        )
        pipelineEvents.emit(PipelineEvent.PatchCommitted(lectureId, commit))
        advanceUntilIdle()
        assertTrue(outbound.filterIsInstance<TelemetryFrame>().any { it.kind == TelemetryKind.CAPTION })
        assertTrue(outbound.filterIsInstance<StatePatchFrame>().any { it.domain == HostDomain.NOTEBOOK && it.kind == StatePatchKind.DELTA })

        // 6. notebook.createBlock -> USER_LOCKED
        val firstBlockId = repo.getLectureSnapshot(lectureId).blocks.first().id
        send(
            "op_create_b",
            HostDomain.NOTEBOOK,
            HostIntentOp.NOTEBOOK_CREATE_BLOCK,
            buildJsonObject {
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

        // 7. notebook.editBlock + notebook.deleteBlock
        send(
            "op_edit_b",
            HostDomain.NOTEBOOK,
            HostIntentOp.NOTEBOOK_EDIT_BLOCK,
            buildJsonObject {
                put("lectureId", lectureId)
                put("blockId", createdBlock.id)
                put("contentMd", "Updated Exam Tip")
            },
        )
        advanceUntilIdle()
        assertEquals("Updated Exam Tip", repo.getLectureSnapshot(lectureId).blocks.last().contentMd)

        send(
            "op_del_b",
            HostDomain.NOTEBOOK,
            HostIntentOp.NOTEBOOK_DELETE_BLOCK,
            buildJsonObject {
                put("lectureId", lectureId)
                put("blockId", createdBlock.id)
            },
        )
        advanceUntilIdle()
        val lastNbDelta = outbound.filterIsInstance<StatePatchFrame>().last {
            it.domain == HostDomain.NOTEBOOK && it.kind == StatePatchKind.DELTA
        }
        assertEquals("retract", lastNbDelta.patch["mutations"]!!.jsonArray[0].jsonObject["type"]!!.jsonPrimitive.content)

        // 8. notebook.saveAnchor + notebook.ready restores anchor & emits all 4 domain resets
        send(
            "op_anchor",
            HostDomain.NOTEBOOK,
            HostIntentOp.NOTEBOOK_SAVE_ANCHOR,
            buildJsonObject {
                put("lectureId", lectureId)
                put("blockId", firstBlockId)
            },
        )
        advanceUntilIdle()
        outbound.clear()
        send("op_ready", HostDomain.NOTEBOOK, HostIntentOp.NOTEBOOK_READY, buildJsonObject { put("anchorBlockId", JsonNull) })
        advanceUntilIdle()
        assertEquals(listOf(firstBlockId), platform.restoredAnchors)
        val resetDomains = outbound.filterIsInstance<StatePatchFrame>()
            .filter { it.kind == StatePatchKind.RESET }
            .map { it.domain }
            .toSet()
        assertEquals(HostDomain.entries.toSet(), resetDomains)

        // 9. capture.stop
        send("op_stop", HostDomain.CAPTURE, HostIntentOp.CAPTURE_STOP, buildJsonObject { put("lectureId", lectureId) })
        advanceUntilIdle()
        assertNull(capture.activeLectureId())

        // 10. playback.seek, playback.setSpeed, playback.togglePlayPause(id), playback.togglePlayPause(null -> stop)
        send("op_seek", HostDomain.PLAYBACK, HostIntentOp.PLAYBACK_SEEK, buildJsonObject { put("lectureId", lectureId); put("positionMs", 4_200L) })
        advanceUntilIdle()
        assertEquals(1, player.playAtCalls.size)
        assertEquals(lectureId, player.playAtCalls[0].first)
        assertEquals(4_200L, player.playAtCalls[0].third)

        send("op_spd", HostDomain.PLAYBACK, HostIntentOp.PLAYBACK_SET_SPEED, buildJsonObject { put("speed", 1.5f) })
        advanceUntilIdle()
        assertEquals(1.5f, player.progressFlow.value.speed)

        send("op_tpp", HostDomain.PLAYBACK, HostIntentOp.PLAYBACK_TOGGLE_PLAY_PAUSE, buildJsonObject { put("lectureId", lectureId) })
        advanceUntilIdle()
        assertEquals(1, player.toggleCalls)

        val stopsBefore = player.stopCalls
        send("op_tpp_null", HostDomain.PLAYBACK, HostIntentOp.PLAYBACK_TOGGLE_PLAY_PAUSE, buildJsonObject { put("lectureId", JsonNull) })
        advanceUntilIdle()
        assertEquals(stopsBefore + 1, player.stopCalls)

        // 11. notebook.search -> IntentReply + StatePatch(DELTA, NOTEBOOK)
        send("op_search", HostDomain.NOTEBOOK, HostIntentOp.NOTEBOOK_SEARCH, buildJsonObject { put("query", "Intro") })
        advanceUntilIdle()
        val searchReply = outbound.filterIsInstance<IntentReplyFrame>().last { it.intentId == "op_search" }
        assertTrue(searchReply.ok)
        assertEquals("Intro", searchReply.data!!.jsonObject["query"]!!.jsonPrimitive.content)

        val taskMarkdown = "Intro\n- [ ] Prepare exam notes"
        send("op_task_edit", HostDomain.NOTEBOOK, HostIntentOp.NOTEBOOK_EDIT_BLOCK, buildJsonObject {
            put("lectureId", lectureId)
            put("blockId", firstBlockId)
            put("contentMd", taskMarkdown)
        })
        advanceUntilIdle()
        send("op_search_tasks", HostDomain.NOTEBOOK, HostIntentOp.NOTEBOOK_SEARCH_TASKS, buildJsonObject {})
        advanceUntilIdle()
        val taskReply = outbound.filterIsInstance<IntentReplyFrame>().last { it.intentId == "op_search_tasks" }
        assertTrue(taskReply.ok)
        val taskHit = taskReply.data!!.jsonObject["hits"]!!.jsonArray.single().jsonObject
        assertEquals(firstBlockId, taskHit["blockId"]!!.jsonPrimitive.content)
        assertEquals(taskMarkdown, taskHit["snippet"]!!.jsonPrimitive.content)

        // 12. vault.setTheme + vault.testEndpoint sanitizes technical errors
        send("op_theme", HostDomain.VAULT, HostIntentOp.VAULT_SET_THEME, buildJsonObject { put("theme", "dark") })
        advanceUntilIdle()
        assertEquals(AppTheme.DARK, platform.lastTheme)
        assertEquals(AppTheme.DARK, settingsRepo.getSettings().theme)

        send(
            "op_test_bad",
            HostDomain.VAULT,
            HostIntentOp.VAULT_TEST_ENDPOINT,
            buildJsonObject {
                put("config", buildJsonObject { put("baseUrl", "http://bad.local/v1") })
            },
        )
        advanceUntilIdle()
        val testBadReply = outbound.filterIsInstance<IntentReplyFrame>().last { it.intentId == "op_test_bad" }
        assertTrue(testBadReply.ok)
        assertFalse(testBadReply.data!!.jsonObject["error"]!!.jsonPrimitive.content.contains("HTTP 500"))

        // 13. notebook.exportMarkdown (clipboard + async file export completion)
        send("op_exp_clip", HostDomain.NOTEBOOK, HostIntentOp.NOTEBOOK_EXPORT_MARKDOWN, buildJsonObject { put("lectureId", lectureId); put("mode", "clipboard") })
        advanceUntilIdle()
        val clipReply = outbound.filterIsInstance<IntentReplyFrame>().last { it.intentId == "op_exp_clip" }
        assertTrue(clipReply.ok)
        assertEquals("Copied", clipReply.data!!.jsonObject["message"]!!.jsonPrimitive.content)

        send("op_exp_file", HostDomain.NOTEBOOK, HostIntentOp.NOTEBOOK_EXPORT_MARKDOWN, buildJsonObject { put("lectureId", lectureId); put("mode", "file") })
        advanceUntilIdle()
        assertEquals(1, platform.exportedFiles.size)
        bridge.onFileExportCompleted(ok = true)
        val fileReply = outbound.filterIsInstance<IntentReplyFrame>().last { it.intentId == "op_exp_file" }
        assertTrue(fileReply.ok)
        assertEquals("Saved", fileReply.data!!.jsonObject["message"]!!.jsonPrimitive.content)

        // 14. notebook.selectCourse, selectLecture, deleteLecture, deleteCourse
        send("op_sel_c", HostDomain.NOTEBOOK, HostIntentOp.NOTEBOOK_SELECT_COURSE, buildJsonObject { put("courseId", courseId) })
        send("op_sel_l", HostDomain.NOTEBOOK, HostIntentOp.NOTEBOOK_SELECT_LECTURE, buildJsonObject { put("lectureId", lectureId) })
        send("op_del_l", HostDomain.NOTEBOOK, HostIntentOp.NOTEBOOK_DELETE_LECTURE, buildJsonObject { put("lectureId", lectureId) })
        send("op_del_c", HostDomain.NOTEBOOK, HostIntentOp.NOTEBOOK_DELETE_COURSE, buildJsonObject { put("courseId", courseId) })
        advanceUntilIdle()
        assertTrue(repo.listCourses().isEmpty())
        bridge.stopObserving()
    }

    @Test
    fun runAssistantReturnsUnsupportedCapabilityAcrossAllFiveActions() = runTest {
        val dispatcher = StandardTestDispatcher(testScheduler)
        val repo = InMemoryNotebookRepository()
        val outbound = mutableListOf<HostLinkFrame>()
        val workScope = CoroutineScope(SupervisorJob() + dispatcher)
        val bridge = WebBridge(
            repository = repo,
            settingsRepository = FakeSettingsRepository(AppSettings()),
            aiPort = FakeAiCompletionPort(),
            player = FakeLecturePlayer(),
            captureController = FakeCaptureController(repo),
            sessionStateStore = SessionStateStore(InMemoryStorage()),
            platformActions = FakePlatformActions(),
            transport = BridgeTransport { raw -> outbound.add(HostLinkCodec.decodeAndValidate(raw)) },
            pipelineEvents = MutableSharedFlow(),
            scope = workScope,
            ioDispatcher = dispatcher,
        )
        bridge.startObserving()

        val payloads = listOf(
            "ask" to buildJsonObject { put("action", "ask"); put("lectureId", "l_1"); put("question", "Explain Big-O") },
            "undo" to buildJsonObject { put("action", "undoQa"); put("lectureId", "l_1"); put("actionId", "a_1") },
            "clear" to buildJsonObject { put("action", "clearQa"); put("lectureId", "l_1") },
            "polish" to buildJsonObject { put("action", "polish"); put("lectureId", "l_1") },
            "rebuild" to buildJsonObject { put("action", "rebuild"); put("lectureId", "l_1") },
        )
        for ((id, payload) in payloads) {
            bridge.onRawMessage(encodeIntent("op_$id", HostDomain.NOTEBOOK, HostIntentOp.NOTEBOOK_RUN_ASSISTANT, payload))
        }
        advanceUntilIdle()

        for ((id, _) in payloads) {
            val reply = outbound.filterIsInstance<IntentReplyFrame>().single { it.intentId == "op_$id" }
            assertFalse(reply.ok)
            assertEquals(HostErrorCode.UNSUPPORTED_CAPABILITY, reply.error?.code)
            assertEquals(NotebookHostHandler.UNSUPPORTED_ASSISTANT_MESSAGE, reply.error?.userMessage)
        }
        bridge.stopObserving()
    }

    @Test
    fun captureProjectionExposesDataDrivenMicSourceAndLastAbnormalTerminationFromReconciler() = runTest {
        val dispatcher = StandardTestDispatcher(testScheduler)
        val repo = InMemoryNotebookRepository()
        val course = repo.createCourse("Systems", "#2563EB", "")
        val interrupted = repo.createLecture(course.id, "Crashed Session", "/tmp/crashed.ogg")
        val stateStore = SessionStateStore(InMemoryStorage())

        val reconciler = InterruptedLectureReconciler(
            repository = repo,
            isActivelyCapturing = { false },
            outboxDrainScheduler = OutboxDrainScheduler {},
            sessionStateStore = stateStore,
            abnormalExitProvider = AbnormalExitProvider {
                AbnormalProcessExit(
                    timestampMs = 1_700_000_123_000L,
                    reasonCode = ApplicationExitInfo.REASON_LOW_MEMORY,
                    description = "lmkd",
                )
            },
        )
        val report = reconciler.reconcile()
        assertNotNull(report.abnormalTermination)
        assertEquals(interrupted.id, report.abnormalTermination.lectureId)
        assertEquals(1_700_000_123_000L, report.abnormalTermination.occurredAtMs)
        assertTrue(report.abnormalTermination.oemGuidanceAvailable)

        val abnormalFlow = MutableStateFlow<AbnormalTerminationInfo?>(null)
        val outbound = mutableListOf<HostLinkFrame>()
        val rawOutbound = mutableListOf<String>()
        val workScope = CoroutineScope(SupervisorJob() + dispatcher)
        val bridge = WebBridge(
            repository = repo,
            settingsRepository = FakeSettingsRepository(AppSettings()),
            aiPort = FakeAiCompletionPort(),
            player = FakeLecturePlayer(),
            captureController = FakeCaptureController(repo),
            sessionStateStore = stateStore,
            platformActions = FakePlatformActions(),
            transport = BridgeTransport { raw ->
                rawOutbound.add(raw)
                outbound.add(HostLinkCodec.decodeAndValidate(raw))
            },
            pipelineEvents = MutableSharedFlow(),
            scope = workScope,
            ioDispatcher = dispatcher,
            lastAbnormalTerminationFlow = abnormalFlow,
        )
        bridge.startObserving()

        // Ready before async warmUp finishes -> captureSources present, lastAbnormalTermination null
        bridge.onRawMessage(encodeIntent("op_r1", HostDomain.NOTEBOOK, HostIntentOp.NOTEBOOK_READY))
        advanceUntilIdle()
        val capReset1 = outbound.filterIsInstance<StatePatchFrame>().last { it.domain == HostDomain.CAPTURE }
        val capProj1 = strictJson.decodeFromJsonElement<CaptureProjection>(capReset1.patch)
        assertEquals(CaptureProjection.DEFAULT_ANDROID_CAPTURE_SOURCES, capProj1.captureSources)
        assertEquals("mic_default", capProj1.activeSourceId)
        assertNull(capProj1.lastAbnormalTermination)
        assertFalse(rawOutbound.last().contains("backgroundCapture"))

        // Async warmUp completes and updates flow -> WebBridge emits CaptureProjection with lastAbnormalTermination!
        abnormalFlow.value = report.abnormalTermination
        advanceUntilIdle()
        val capReset2 = outbound.filterIsInstance<StatePatchFrame>().last { it.domain == HostDomain.CAPTURE }
        val capProj2 = strictJson.decodeFromJsonElement<CaptureProjection>(capReset2.patch)
        assertEquals(report.abnormalTermination, capProj2.lastAbnormalTermination)
        bridge.stopObserving()
    }

    @Test
    fun vaultHandlerRedactsSecretsPersistsStudioPreferencesMergesPartialSecretsAndResetsCorruptedVault() = runTest {
        val dispatcher = StandardTestDispatcher(testScheduler)
        val repo = InMemoryNotebookRepository()
        val settingsRepo = FakeSettingsRepository(
            AppSettings(
                baseUrl = "https://initial.example.edu/v1",
                apiKey = "sk-top-secret-vaulted",
                liveModel = "gemini-4-hydrogen-low",
                consolidatorModel = "gemini-4-hydrogen-medium",
                cfAccessClientId = "cf-client-id",
                cfAccessClientSecret = "cf-top-secret-vaulted",
                theme = AppTheme.DARK,
                vaultStatus = VaultStatus.OK,
            ),
        )
        val capturedTestSettings = mutableListOf<AppSettings>()
        val aiPort = FakeAiCompletionPort(
            onTest = { settings ->
                capturedTestSettings.add(settings)
                EndpointHealth(ok = true, latencyMs = 20L, model = settings.liveModel)
            },
        )
        val rawOutbound = mutableListOf<String>()
        val outbound = mutableListOf<HostLinkFrame>()
        val workScope = CoroutineScope(SupervisorJob() + dispatcher)
        val bridge = WebBridge(
            repository = repo,
            settingsRepository = settingsRepo,
            aiPort = aiPort,
            player = FakeLecturePlayer(),
            captureController = FakeCaptureController(repo),
            sessionStateStore = SessionStateStore(InMemoryStorage()),
            platformActions = FakePlatformActions(),
            transport = BridgeTransport { raw ->
                rawOutbound.add(raw)
                outbound.add(HostLinkCodec.decodeAndValidate(raw))
            },
            pipelineEvents = MutableSharedFlow(),
            scope = workScope,
            ioDispatcher = dispatcher,
        )
        bridge.startObserving()

        // 1. Initial VaultProjection MUST redact raw secrets and expose lean capabilities
        bridge.onRawMessage(encodeIntent("op_ready", HostDomain.NOTEBOOK, HostIntentOp.NOTEBOOK_READY))
        advanceUntilIdle()
        for (raw in rawOutbound) {
            assertFalse(raw.contains("sk-top-secret-vaulted"), "Wire JSON must never leak apiKey")
            assertFalse(raw.contains("cf-top-secret-vaulted"), "Wire JSON must never leak cfAccessClientSecret")
            assertFalse(raw.contains("nativePlayback"), "Wire JSON must never expose nativePlayback")
            assertFalse(raw.contains("backgroundCapture"), "Wire JSON must never expose backgroundCapture")
        }
        val vaultReset = outbound.filterIsInstance<StatePatchFrame>().last { it.domain == HostDomain.VAULT }
        val vaultProj = strictJson.decodeFromJsonElement<VaultProjection>(vaultReset.patch)
        assertTrue(vaultProj.hasApiKey)
        assertTrue(vaultProj.hasCfAccess)
        assertEquals(VaultStatus.OK, vaultProj.vaultStatus)
        assertEquals(HostCapabilities(cloudSync = false, byokMode = true, assistantAvailable = false), vaultProj.capabilities)

        // 2. vault.updatePreferences persists all 8 fields and rejects out-of-bounds values
        bridge.onRawMessage(
            encodeIntent(
                "op_prefs",
                HostDomain.VAULT,
                HostIntentOp.VAULT_UPDATE_PREFERENCES,
                buildJsonObject {
                    put("summaryStyle", "study")
                    put("customSummaryPrompt", "Include definitions.")
                    put("finalReviewDepth", "standard")
                    put("capturePace", "fast")
                    put("micSensitivity", 88)
                    put("noiseSuppression", false)
                    put("autoRecordMeetings", false)
                    put("saveLocalAudioBackup", true)
                },
            ),
        )
        advanceUntilIdle()
        val storedPrefs = settingsRepo.getSettings().preferences
        assertEquals(NoteSummaryStyle.STUDY, storedPrefs.summaryStyle)
        assertEquals("Include definitions.", storedPrefs.customSummaryPrompt)
        assertEquals(FinalReviewDepth.STANDARD, storedPrefs.finalReviewDepth)
        assertEquals(CapturePace.FAST, storedPrefs.capturePace)
        assertEquals(88, storedPrefs.micSensitivity)
        assertFalse(storedPrefs.noiseSuppression)
        assertFalse(storedPrefs.autoRecordMeetings)
        assertTrue(storedPrefs.saveLocalAudioBackup)

        // Invalid micSensitivity (150) returns structured VALIDATION_ERROR
        bridge.onRawMessage(
            """{"frame":"intent_req","intentId":"op_bad_pref","domain":"vault","op":"vault.updatePreferences","payload":{"micSensitivity":150}}""",
        )
        advanceUntilIdle()
        val badPrefReply = outbound.filterIsInstance<IntentReplyFrame>().last { it.intentId == "op_bad_pref" }
        assertFalse(badPrefReply.ok)
        assertEquals(HostErrorCode.VALIDATION_ERROR, badPrefReply.error?.code)

        // 3. vault.updateEndpoint partial-secret merge: omitted apiKey preserves, explicit null clears cfAccessClientSecret
        bridge.onRawMessage(
            encodeIntent(
                "op_ep_partial",
                HostDomain.VAULT,
                HostIntentOp.VAULT_UPDATE_ENDPOINT,
                buildJsonObject {
                    put("config", buildJsonObject { put("baseUrl", "https://gateway.example.edu/v1") })
                    put("writeOnlySecrets", buildJsonObject { put("cfAccessClientSecret", JsonNull) })
                },
            ),
        )
        advanceUntilIdle()
        assertEquals("https://gateway.example.edu/v1", settingsRepo.getSettings().baseUrl)
        assertEquals("sk-top-secret-vaulted", settingsRepo.getSettings().apiKey)
        assertEquals("", settingsRepo.getSettings().cfAccessClientSecret)
        assertEquals(88, settingsRepo.getSettings().preferences.micSensitivity)

        // 4. vault.testEndpoint merges overrides transiently without mutating vault
        bridge.onRawMessage(
            encodeIntent(
                "op_ep_test",
                HostDomain.VAULT,
                HostIntentOp.VAULT_TEST_ENDPOINT,
                buildJsonObject {
                    put("config", buildJsonObject { put("liveModel", "gemini-4-hydrogen-fast") })
                },
            ),
        )
        advanceUntilIdle()
        assertEquals(1, capturedTestSettings.size)
        assertEquals("https://gateway.example.edu/v1", capturedTestSettings[0].baseUrl)
        assertEquals("sk-top-secret-vaulted", capturedTestSettings[0].apiKey)
        assertEquals("gemini-4-hydrogen-fast", capturedTestSettings[0].liveModel)
        assertEquals("gemini-4-hydrogen-low", settingsRepo.getSettings().liveModel)

        // 5. vault.reset heals corrupted vault while preserving preferences & endpoint
        settingsRepo.saveSettings(
            settingsRepo.getSettings().copy(
                apiKey = "",
                cfAccessClientSecret = "",
                hasApiKey = false,
                hasCfAccess = false,
                vaultStatus = VaultStatus.CORRUPTED,
            ),
        )
        bridge.onRawMessage(encodeIntent("op_reset", HostDomain.VAULT, HostIntentOp.VAULT_RESET))
        advanceUntilIdle()
        assertEquals(1, settingsRepo.resetVaultCalls)
        assertEquals(VaultStatus.OK, settingsRepo.getSettings().vaultStatus)
        assertEquals(88, settingsRepo.getSettings().preferences.micSensitivity)
        assertTrue(outbound.filterIsInstance<IntentReplyFrame>().last { it.intentId == "op_reset" }.ok)
        bridge.stopObserving()
    }

    @Test
    fun enforcesMutationOrderingResyncActiveCaptureGuardsAndCodeLangClear() = runBlocking {
        val baseRepo = InMemoryNotebookRepository()
        val cSlow = baseRepo.createCourse("Slow Course", "#2563EB", "")
        val cFast = baseRepo.createCourse("Fast Course", "#059669", "")
        val lecSlow = baseRepo.createLecture(cSlow.id, "Slow Lec", "/tmp/s.ogg")
        val lecFast = baseRepo.createLecture(cFast.id, "Fast Lec", "/tmp/f.ogg")

        val delayedRepo = object : NotebookRepository by baseRepo {
            override suspend fun listLectures(courseId: String): List<Lecture> {
                if (courseId == cSlow.id) delay(100L)
                return baseRepo.listLectures(courseId)
            }
        }
        val stateStore = SessionStateStore(InMemoryStorage())
        val outbound = mutableListOf<HostLinkFrame>()
        val fastDone = CompletableDeferred<Unit>()
        val bridge = WebBridge(
            repository = delayedRepo,
            settingsRepository = FakeSettingsRepository(AppSettings()),
            aiPort = FakeAiCompletionPort(),
            player = FakeLecturePlayer(),
            captureController = FakeCaptureController(baseRepo),
            sessionStateStore = stateStore,
            platformActions = FakePlatformActions(),
            transport = BridgeTransport { raw ->
                val frame = HostLinkCodec.decodeAndValidate(raw)
                outbound.add(frame)
                if (frame is IntentReplyFrame && frame.intentId == "sel-fast") {
                    fastDone.complete(Unit)
                }
            },
            pipelineEvents = MutableSharedFlow(),
            scope = this,
            ioDispatcher = Dispatchers.IO,
        )
        bridge.startObserving()

        bridge.onRawMessage(encodeIntent("sel-slow", HostDomain.NOTEBOOK, HostIntentOp.NOTEBOOK_SELECT_COURSE, buildJsonObject { put("courseId", cSlow.id) }))
        delay(15L)
        bridge.onRawMessage(encodeIntent("sel-fast", HostDomain.NOTEBOOK, HostIntentOp.NOTEBOOK_SELECT_COURSE, buildJsonObject { put("courseId", cFast.id) }))
        fastDone.await()

        assertEquals(cFast.id, stateStore.activeCourseId)
        assertEquals(lecFast.id, stateStore.activeLectureId)
        assertTrue(lecSlow.id != stateStore.activeLectureId)
        bridge.stopObserving()
    }

    @Test
    fun resyncsOnOutOfOrderPipelinePatchAndRetractedBlockEditAndClearsCodeLang() = runTest {
        val dispatcher = StandardTestDispatcher(testScheduler)
        val repo = InMemoryNotebookRepository()
        val settingsRepo = FakeSettingsRepository(AppSettings())
        val stateStore = SessionStateStore(InMemoryStorage())
        val capture = FakeCaptureController(repo)
        val outbound = mutableListOf<HostLinkFrame>()
        val pipelineEvents = MutableSharedFlow<PipelineEvent>(extraBufferCapacity = 16)
        val workScope = CoroutineScope(SupervisorJob() + dispatcher)
        val bridge = WebBridge(
            repository = repo,
            settingsRepository = settingsRepo,
            aiPort = FakeAiCompletionPort(),
            player = FakeLecturePlayer(),
            captureController = capture,
            sessionStateStore = stateStore,
            platformActions = FakePlatformActions(),
            transport = BridgeTransport { raw -> outbound.add(HostLinkCodec.decodeAndValidate(raw)) },
            pipelineEvents = pipelineEvents,
            scope = workScope,
            ioDispatcher = dispatcher,
        )
        bridge.startObserving()

        val course = repo.createCourse("Compilers", "#2563EB", "")
        val lecture = repo.createLecture(course.id, "Lexing", "/tmp/lex.ogg")
        val commit1 = repo.commitLivePatchBatch(
            lecture.id,
            listOf(SanitizedBlockMutation.AppendBlock(type = BlockType.CODE, contentMd = "print(1)", codeLang = "python", audioStartMs = 0L, audioEndMs = 1000L)),
            "print(1)",
        )
        val codeBlockId = (commit1.deltas.single() as BlockDelta.Insert).block.id
        stateStore.activeCourseId = course.id
        stateStore.activeLectureId = lecture.id

        // Clear codeLang explicitly to null
        bridge.onRawMessage(
            encodeIntent(
                "op_clear_lang",
                HostDomain.NOTEBOOK,
                HostIntentOp.NOTEBOOK_EDIT_BLOCK,
                buildJsonObject {
                    put("lectureId", lecture.id)
                    put("blockId", codeBlockId)
                    put("type", "code")
                    put("contentMd", "plain snippet")
                    put("codeLang", JsonNull)
                },
            ),
        )
        advanceUntilIdle()
        assertNull(repo.getLectureSnapshot(lecture.id).blocks.single().codeLang)

        // Delayed PatchCommitted(rev 1) arriving AFTER rev 2 must resync via RESET, never out-of-order DELTA
        outbound.clear()
        pipelineEvents.emit(PipelineEvent.PatchCommitted(lecture.id, commit1))
        advanceUntilIdle()
        assertFalse(
            outbound.filterIsInstance<StatePatchFrame>().any {
                it.domain == HostDomain.NOTEBOOK && it.kind == StatePatchKind.DELTA && (it.revision ?: 0L) <= 1L
            },
        )
        assertTrue(
            outbound.filterIsInstance<StatePatchFrame>().any {
                it.domain == HostDomain.NOTEBOOK && it.kind == StatePatchKind.RESET
            },
        )

        // Editing concurrently retracted block emits RESET + CONFLICT reply
        repo.deleteUserBlock(lecture.id, codeBlockId)
        outbound.clear()
        bridge.onRawMessage(
            encodeIntent(
                "op_stale_edit",
                HostDomain.NOTEBOOK,
                HostIntentOp.NOTEBOOK_EDIT_BLOCK,
                buildJsonObject {
                    put("lectureId", lecture.id)
                    put("blockId", codeBlockId)
                    put("contentMd", "Stale edit")
                },
            ),
        )
        advanceUntilIdle()
        val staleReply = outbound.filterIsInstance<IntentReplyFrame>().last { it.intentId == "op_stale_edit" }
        assertFalse(staleReply.ok)
        assertEquals(HostErrorCode.CONFLICT, staleReply.error?.code)
        assertTrue(
            outbound.filterIsInstance<StatePatchFrame>().any {
                it.domain == HostDomain.NOTEBOOK && it.kind == StatePatchKind.RESET
            },
        )

        // Active capture guards deleteLecture & deleteCourse with CONFLICT
        bridge.onRawMessage(
            encodeIntent("op_start", HostDomain.CAPTURE, HostIntentOp.CAPTURE_START, buildJsonObject { put("courseId", course.id) }),
        )
        advanceUntilIdle()
        val activeLecId = capture.activeLectureId()!!
        bridge.onRawMessage(
            encodeIntent("op_del_active_l", HostDomain.NOTEBOOK, HostIntentOp.NOTEBOOK_DELETE_LECTURE, buildJsonObject { put("lectureId", activeLecId) }),
        )
        bridge.onRawMessage(
            encodeIntent("op_del_active_c", HostDomain.NOTEBOOK, HostIntentOp.NOTEBOOK_DELETE_COURSE, buildJsonObject { put("courseId", course.id) }),
        )
        advanceUntilIdle()
        assertEquals(HostErrorCode.CONFLICT, outbound.filterIsInstance<IntentReplyFrame>().last { it.intentId == "op_del_active_l" }.error?.code)
        assertEquals(HostErrorCode.CONFLICT, outbound.filterIsInstance<IntentReplyFrame>().last { it.intentId == "op_del_active_c" }.error?.code)
        assertEquals(1, repo.listCourses().size)
        bridge.stopObserving()
    }

    @Test
    fun deleteLectureDuringInFlightFinalizeCompletesCleanly() = runTest {
        val dispatcher = StandardTestDispatcher(testScheduler)
        val repo = InMemoryNotebookRepository()
        val settingsRepo = FakeSettingsRepository(AppSettings())
        val stateStore = SessionStateStore(InMemoryStorage())
        val outbound = mutableListOf<HostLinkFrame>()
        val aiStarted = CompletableDeferred<Unit>()
        val allowFinish = CompletableDeferred<Unit>()
        val aiPort = FakeAiCompletionPort(
            onConsolidate = { _, _ ->
                aiStarted.complete(Unit)
                allowFinish.await()
                AiRawResponse("""{"ops":[]}""", "m", 10L)
            },
        )
        val pipeline = LecturePatchPipeline(
            repository = repo,
            settingsRepository = settingsRepo,
            aiPort = aiPort,
            oggCoalescer = { ByteArray(0) },
        )
        val workScope = CoroutineScope(SupervisorJob() + dispatcher)
        val bridge = WebBridge(
            repository = repo,
            settingsRepository = settingsRepo,
            aiPort = aiPort,
            player = FakeLecturePlayer(),
            captureController = FakeCaptureController(repo),
            sessionStateStore = stateStore,
            platformActions = FakePlatformActions(),
            transport = BridgeTransport { raw -> outbound.add(HostLinkCodec.decodeAndValidate(raw)) },
            pipelineEvents = pipeline.events,
            scope = workScope,
            ioDispatcher = dispatcher,
        )
        bridge.startObserving()

        val course = repo.createCourse("OS", "#2563EB", "")
        val lecture = repo.createLecture(course.id, "Scheduling", "/tmp/lec/master.ogg")
        repo.commitLivePatchBatch(
            lecture.id,
            listOf(SanitizedBlockMutation.AppendBlock(type = BlockType.PARAGRAPH, contentMd = "Draft 1", audioStartMs = 0L, audioEndMs = 1000L)),
            "Draft 1",
        )
        stateStore.activeCourseId = course.id
        stateStore.activeLectureId = lecture.id

        val finalizeJob = CoroutineScope(dispatcher).launch { pipeline.finalizeLecture(lecture.id) }
        aiStarted.await()

        bridge.onRawMessage(
            encodeIntent("del-1", HostDomain.NOTEBOOK, HostIntentOp.NOTEBOOK_DELETE_LECTURE, buildJsonObject { put("lectureId", lecture.id) }),
        )
        advanceUntilIdle()
        allowFinish.complete(Unit)
        finalizeJob.join()
        advanceUntilIdle()

        assertTrue(repo.listLectures(course.id).isEmpty())
        assertNull(stateStore.activeLectureId)
        bridge.stopObserving()
    }

    @Test
    fun webMessageBridgeTransportEnforcesStrictOriginPinningMainFrameOnlyBoundedQueueAndZeroJsInterface() {
        // Zero @JavascriptInterface methods may remain on WebMessageBridgeTransport
        val jsInterfaceMethods = WebMessageBridgeTransport::class.java.declaredMethods.filter { method ->
            method.isAnnotationPresent(JavascriptInterface::class.java)
        }
        assertTrue(jsInterfaceMethods.isEmpty(), "WebMessageBridgeTransport must have ZERO @JavascriptInterface methods")

        // Strict origin pinning for release vs debug
        assertEquals(
            setOf("https://appassets.androidplatform.net"),
            WebMessageBridgeTransport.allowedOriginRules(isDebugBuild = false),
        )
        assertEquals(
            setOf("https://appassets.androidplatform.net", "http://127.0.0.1:5173"),
            WebMessageBridgeTransport.allowedOriginRules(isDebugBuild = true),
        )

        // Release transport rejects dev origin, evil origin, and non-main-frame messages
        val inbound = mutableListOf<String>()
        val postedToWeb = mutableListOf<String>()
        val transport = WebMessageBridgeTransport(
            isDebugBuild = false,
            mainThreadPoster = { it() },
        ) { raw -> inbound.add(raw) }

        val sender = WebMessageBridgeTransport.OutboundReplySender { payload -> postedToWeb.add(payload) }

        // Queue > MAX_PENDING_OUTBOUND (256) frames before handshake -> bounded ring drops oldest
        for (i in 1..260) {
            transport.sendToWeb("""{"seq":$i}""")
        }

        assertFalse(transport.handleVerifiedInbound("""{"bad":1}""", "http://127.0.0.1:5173", true, sender))
        assertFalse(transport.handleVerifiedInbound("""{"bad":2}""", "https://evil.example", true, sender))
        assertFalse(transport.handleVerifiedInbound("""{"bad":3}""", "https://appassets.androidplatform.net", false, sender))
        assertFalse(transport.handleVerifiedInbound("""{"bad":4}""", null, true, sender))
        assertTrue(inbound.isEmpty())
        assertTrue(postedToWeb.isEmpty())

        // Verified main-frame message from production origin captures replyProxy, flushes 256 queued frames, and forwards inbound
        assertTrue(
            transport.handleVerifiedInbound(
                rawData = """{"frame":"intent_req","intentId":"r1"}""",
                sourceOrigin = "https://appassets.androidplatform.net",
                isMainFrame = true,
                sender = sender,
            ),
        )
        assertEquals(WebMessageBridgeTransport.MAX_PENDING_OUTBOUND, postedToWeb.size)
        assertEquals("""{"seq":5}""", postedToWeb.first())
        assertEquals("""{"seq":260}""", postedToWeb.last())
        assertEquals(listOf("""{"frame":"intent_req","intentId":"r1"}"""), inbound)

        // Subsequent sendToWeb delivers immediately via captured replyProxy
        transport.sendToWeb("""{"live":true}""")
        assertEquals("""{"live":true}""", postedToWeb.last())

        // Debug transport accepts http://127.0.0.1:5173 on main frame, still rejects subframes and arbitrary hosts
        val debugInbound = mutableListOf<String>()
        val debugTransport = WebMessageBridgeTransport(
            isDebugBuild = true,
            mainThreadPoster = { it() },
        ) { raw -> debugInbound.add(raw) }
        assertTrue(debugTransport.handleVerifiedInbound("""{"ok":1}""", "http://127.0.0.1:5173", true, sender))
        assertFalse(debugTransport.handleVerifiedInbound("""{"no":1}""", "http://127.0.0.1:5173", false, sender))
        assertFalse(debugTransport.handleVerifiedInbound("""{"no":2}""", "http://localhost:5173", true, sender))
        assertEquals(listOf("""{"ok":1}"""), debugInbound)

        transport.detach()
        debugTransport.detach()
    }

    @Test
    fun serializesObserverPlaybackResetsWithActorSoStaleSnapshotCannotOvertakeStopWithHigherGeneration() = runTest {
        val dispatcher = StandardTestDispatcher(testScheduler)
        val baseRepo = InMemoryNotebookRepository()
        val course = baseRepo.createCourse("Signals", "#2563EB", "")
        val lecture = baseRepo.createLecture(course.id, "Fourier", "/tmp/fourier.ogg")
        val stateStore = SessionStateStore(InMemoryStorage()).apply {
            activeCourseId = course.id
            activeLectureId = lecture.id
        }
        val player = FakeLecturePlayer()

        val firstSnapshotStarted = CompletableDeferred<Unit>()
        val allowFirstSnapshot = CompletableDeferred<Unit>()
        var snapshotCount = 0
        val slowRepo = object : NotebookRepository by baseRepo {
            override suspend fun getLectureSnapshot(lectureId: String, includeReplacementHistory: Boolean) =
                baseRepo.getLectureSnapshot(lectureId, includeReplacementHistory).also {
                    snapshotCount++
                    if (snapshotCount == 1) {
                        firstSnapshotStarted.complete(Unit)
                        allowFirstSnapshot.await()
                    }
                }
        }

        val outbound = mutableListOf<HostLinkFrame>()
        val workScope = CoroutineScope(SupervisorJob() + dispatcher)
        val bridge = WebBridge(
            repository = slowRepo,
            settingsRepository = FakeSettingsRepository(AppSettings()),
            aiPort = FakeAiCompletionPort(),
            player = player,
            captureController = FakeCaptureController(baseRepo),
            sessionStateStore = stateStore,
            platformActions = FakePlatformActions(),
            transport = BridgeTransport { raw -> outbound.add(HostLinkCodec.decodeAndValidate(raw)) },
            pipelineEvents = MutableSharedFlow(),
            scope = workScope,
            ioDispatcher = dispatcher,
        )
        bridge.startObserving()
        dispatcher.scheduler.runCurrent()

        // Start playback, then stop so observer enters buildProjection(lectureId=null) and suspends in slowRepo
        player.playAt(lecture.id, lecture.audioPath, 1_000L)
        dispatcher.scheduler.runCurrent()
        player.stop()
        dispatcher.scheduler.runCurrent()
        firstSnapshotStarted.await()

        // While observer's stop reset is suspended on the actor, WebView sends playback.seek (isPlaying=true)
        bridge.onRawMessage(
            encodeIntent(
                "op_seek_after_stop",
                HostDomain.PLAYBACK,
                HostIntentOp.PLAYBACK_SEEK,
                buildJsonObject { put("lectureId", lecture.id); put("positionMs", 2_500L) },
            ),
        )
        allowFirstSnapshot.complete(Unit)
        advanceUntilIdle()

        val playbackResets = outbound
            .filterIsInstance<StatePatchFrame>()
            .filter { it.domain == HostDomain.PLAYBACK && it.kind == StatePatchKind.RESET }
        assertTrue(playbackResets.size >= 2)
        // Highest generation MUST reflect the final playing state (isPlaying=true, lectureId=lecture.id)
        val highestGenReset = playbackResets.maxBy { it.generation }
        assertEquals(true, highestGenReset.patch["isPlaying"]!!.jsonPrimitive.booleanOrNull)
        assertEquals(lecture.id, highestGenReset.patch["lectureId"]!!.jsonPrimitive.content)
        bridge.stopObserving()
    }

    @Test
    fun captureHandlerEnumeratesDynamicHeadsetSourcesAndFallsBackToBuiltInOnDisconnect() = runTest {
        val dispatcher = StandardTestDispatcher(testScheduler)
        val repo = InMemoryNotebookRepository()
        val course = repo.createCourse("Networks", "#2563EB", "")
        var availableSources = listOf(
            CaptureSourceOption("mic_default", "Built-in microphone", CaptureSourceKind.MIC),
            CaptureSourceOption("ble_42", "Pixel Buds Pro", CaptureSourceKind.MIC),
        )
        val selectedCallbackLog = mutableListOf<String>()
        val outbound = mutableListOf<HostLinkFrame>()
        val workScope = CoroutineScope(SupervisorJob() + dispatcher)
        val bridge = WebBridge(
            repository = repo,
            settingsRepository = FakeSettingsRepository(AppSettings()),
            aiPort = FakeAiCompletionPort(),
            player = FakeLecturePlayer(),
            captureController = FakeCaptureController(repo),
            sessionStateStore = SessionStateStore(InMemoryStorage()),
            platformActions = FakePlatformActions(),
            transport = BridgeTransport { raw -> outbound.add(HostLinkCodec.decodeAndValidate(raw)) },
            pipelineEvents = MutableSharedFlow(),
            scope = workScope,
            ioDispatcher = dispatcher,
            captureSourcesProvider = { availableSources },
            onSourceSelected = { selectedCallbackLog.add(it) },
        )
        bridge.startObserving()

        // Select connected BLE headset
        bridge.onRawMessage(
            encodeIntent(
                "op_sel_ble",
                HostDomain.CAPTURE,
                HostIntentOp.CAPTURE_SELECT_SOURCE,
                buildJsonObject { put("sourceId", "ble_42") },
            ),
        )
        advanceUntilIdle()
        assertTrue(outbound.filterIsInstance<IntentReplyFrame>().last { it.intentId == "op_sel_ble" }.ok)
        assertEquals(listOf("ble_42"), selectedCallbackLog)

        // Headset disconnects -> refresh falls back cleanly to mic_default
        availableSources = listOf(
            CaptureSourceOption("mic_default", "Built-in microphone", CaptureSourceKind.MIC),
        )
        bridge.refreshPermissions()
        advanceUntilIdle()
        val capReset = outbound.filterIsInstance<StatePatchFrame>().last { it.domain == HostDomain.CAPTURE }
        val proj = strictJson.decodeFromJsonElement<CaptureProjection>(capReset.patch)
        assertEquals("mic_default", proj.activeSourceId)
        assertEquals(listOf("mic_default"), proj.captureSources.map { it.id })
        assertEquals(listOf("ble_42", "mic_default"), selectedCallbackLog)

        // Starting capture without explicit sourceId succeeds cleanly after fallback
        bridge.onRawMessage(
            encodeIntent(
                "op_start_fallback",
                HostDomain.CAPTURE,
                HostIntentOp.CAPTURE_START,
                buildJsonObject { put("courseId", course.id) },
            ),
        )
        advanceUntilIdle()
        assertTrue(outbound.filterIsInstance<IntentReplyFrame>().last { it.intentId == "op_start_fallback" }.ok)
        bridge.stopObserving()
    }

    @Test
    fun reportsImportProgressAndWritesNotesToTheSavedAudioLecture() = runTest {
        val dispatcher = StandardTestDispatcher(testScheduler)
        val repo = InMemoryNotebookRepository()
        val course = repo.createCourse("History", "#2563EB", "")
        val selection = AndroidSelectedFile("file-1", "class.mp4", "video/mp4", 5_000L)
        val releaseSummary = CompletableDeferred<Unit>()
        val outbound = mutableListOf<HostLinkFrame>()
        val platform = object : PlatformActions by FakePlatformActions() {
            override fun selectedImportFile(selectionId: String) = selection.takeIf { it.selectionId == selectionId }

            override suspend fun importSelectedAudio(
                courseId: String, selectionId: String, onProgress: (AndroidImportProgress) -> Unit,
            ): com.keyleaf.core.model.Lecture {
                val lecture = repo.createLecture(courseId, "Class", "/audio/class.m4a")
                repo.updateLectureStatus(lecture.id, LectureStatus.COMPLETED, 4_000L)
                return lecture
            }

            override suspend fun summarizeSavedImport(
                audioPath: String, durationMs: Long, onProgress: (AndroidImportProgress) -> Unit,
            ): List<ImportedAudioNote> {
                assertEquals("/audio/class.m4a", audioPath)
                onProgress(AndroidImportProgress("uploading", 42))
                releaseSummary.await()
                return listOf(ImportedAudioNote("The lecture covers history.", 0L, durationMs))
            }
        }
        val bridge = WebBridge(
            repository = repo,
            settingsRepository = FakeSettingsRepository(AppSettings()),
            aiPort = FakeAiCompletionPort(),
            player = RecordingMetadataLecturePlayer(),
            captureController = FakeCaptureController(repo),
            sessionStateStore = SessionStateStore(InMemoryStorage()),
            platformActions = platform,
            transport = BridgeTransport { raw -> outbound.add(HostLinkCodec.decodeAndValidate(raw)) },
            pipelineEvents = MutableSharedFlow(),
            scope = CoroutineScope(SupervisorJob() + dispatcher),
            ioDispatcher = dispatcher,
        )
        fun sendSelection(mode: String, intentId: String) {
            bridge.onRawMessage(encodeIntent(
                intentId, HostDomain.NOTEBOOK, HostIntentOp.NOTEBOOK_IMPORT_AUDIO,
                buildJsonObject { put("courseId", course.id); put("selection", mode); put("selectionId", "file-1") },
            ))
        }
        bridge.startObserving()
        sendSelection("import", "import-video")
        testScheduler.runCurrent()
        val lecture = repo.listLectures(course.id).single()
        assertEquals("/audio/class.m4a", lecture.audioPath)
        sendSelection("progress", "poll-upload")
        testScheduler.runCurrent()
        val status = outbound.filterIsInstance<IntentReplyFrame>().single { it.intentId == "poll-upload" }
        assertTrue(status.ok)
        val progress = (status.data as? JsonObject)?.get("progress") as? JsonObject
        assertEquals("42", progress?.get("percent")?.jsonPrimitive?.content)
        releaseSummary.complete(Unit)
        advanceUntilIdle()
        assertTrue(outbound.filterIsInstance<IntentReplyFrame>().single { it.intentId == "import-video" }.ok)
        sendSelection("import", "repeat-import")
        advanceUntilIdle()
        assertTrue(outbound.filterIsInstance<IntentReplyFrame>().single { it.intentId == "repeat-import" }.ok)
        assertEquals(lecture.id, repo.listLectures(course.id).single().id)
        assertEquals(listOf("Audio summary", "The lecture covers history."),
            repo.getLectureSnapshot(lecture.id).blocks.map { it.contentMd })
        bridge.stopObserving()
    }

    @Test
    fun importsAFileIntoTheSelectedLectureWithoutReplacingItsRecording() = runTest {
        val dispatcher = StandardTestDispatcher(testScheduler)
        val repo = InMemoryNotebookRepository()
        val course = repo.createCourse("History", "#2563EB", "")
        val lecture = repo.createLecture(course.id, "Lecture 1", "/audio/original.ogg")
        val other = repo.createLecture(course.id, "Lecture 2", "/audio/other.ogg")
        repo.updateLectureStatus(lecture.id, LectureStatus.COMPLETED, 66_000)
        repo.commitLivePatchBatch(lecture.id, listOf(SanitizedBlockMutation.AppendBlock(
            type = BlockType.PARAGRAPH, contentMd = "Imported Word notes",
            audioStartMs = 0L, audioEndMs = 0L,
        )), "")
        val media = LectureMedia("attachment", "Video", 4_200_000L, "video/mp4")
        val picked = LectureMedia("four-minute-audio", "DBP.m4a", 242_300L, "audio/mp4")
        var savedPicked: LectureMedia? = null
        var pickedNoteIds = emptyList<String>()
        val stored = mutableMapOf<String, LectureMedia>()
        val player = RecordingMetadataLecturePlayer()
        val session = SessionStateStore(InMemoryStorage()).apply {
            activeCourseId = course.id
            activeLectureId = lecture.id
        }
        val outbound = mutableListOf<HostLinkFrame>()
        val platform = object : PlatformActions by FakePlatformActions() {
            override suspend fun attachMedia(lectureId: String): LectureMedia {
                stored[lectureId] = media
                return media
            }

            override fun findLectureMedia(lectureId: String, mediaId: String): Pair<LectureMedia, String>? =
                if (lectureId == lecture.id && mediaId == picked.id) {
                    savedPicked?.let { it to "/audio/dbp.m4a" }
                } else stored[lectureId]?.takeIf { it.id == mediaId }?.let { it to "/audio/attached.m4a" }

            override fun selectedImportFile(selectionId: String) =
                AndroidSelectedFile(picked.id, picked.title, picked.mimeType, 6_000_000L)
                    .takeIf { it.selectionId == selectionId }

            override suspend fun attachSelectedAudio(
                lectureId: String, selectionId: String, onProgress: (AndroidImportProgress) -> Unit,
            ): LectureMedia {
                assertEquals(lecture.id, lectureId)
                assertEquals(picked.id, selectionId)
                savedPicked = picked
                return picked
            }

            override suspend fun summarizeSavedImport(
                audioPath: String, durationMs: Long, onProgress: (AndroidImportProgress) -> Unit,
            ): List<ImportedAudioNote> {
                assertEquals("/audio/dbp.m4a", audioPath)
                assertEquals(242_300L, durationMs)
                return listOf(ImportedAudioNote("Opening topic", 0, 120_000),
                    ImportedAudioNote("Closing topic", 120_000, durationMs))
            }

            override fun listLectureMedia(lectureId: String) =
                listOfNotNull(stored[lectureId], savedPicked?.takeIf { lectureId == lecture.id })

            override fun mediaNoteIds(lectureId: String, mediaId: String) =
                if (lectureId == lecture.id && mediaId == picked.id) pickedNoteIds else emptyList()

            override suspend fun saveMediaNoteIds(lectureId: String, mediaId: String, blockIds: List<String>) {
                assertEquals(lecture.id, lectureId)
                assertEquals(picked.id, mediaId)
                pickedNoteIds = blockIds
            }
        }
        val bridge = WebBridge(
            repository = repo,
            settingsRepository = FakeSettingsRepository(AppSettings()),
            aiPort = FakeAiCompletionPort(),
            player = player,
            captureController = FakeCaptureController(repo),
            sessionStateStore = session,
            platformActions = platform,
            transport = BridgeTransport { raw -> outbound.add(HostLinkCodec.decodeAndValidate(raw)) },
            pipelineEvents = MutableSharedFlow(),
            scope = CoroutineScope(SupervisorJob() + dispatcher),
            ioDispatcher = dispatcher,
        )
        bridge.startObserving()
        bridge.onRawMessage(encodeIntent(
            "attach-file", HostDomain.NOTEBOOK, HostIntentOp.NOTEBOOK_IMPORT_AUDIO,
            buildJsonObject { put("courseId", course.id); put("lectureId", lecture.id) },
        ))
        advanceUntilIdle()
        assertEquals(lecture.id, session.activeLectureId)
        assertEquals(setOf(lecture.id), stored.keys)
        assertEquals(setOf(lecture.id, other.id), repo.listLectures(course.id).map { it.id }.toSet())
        assertEquals(lecture.audioPath, repo.getLectureSnapshot(lecture.id).lecture.audioPath)

        bridge.onRawMessage(encodeIntent(
            "play-file", HostDomain.PLAYBACK, HostIntentOp.PLAYBACK_TOGGLE_PLAY_PAUSE,
            buildJsonObject { put("lectureId", lecture.id); put("mediaId", media.id) },
        ))
        advanceUntilIdle()
        assertEquals("/audio/attached.m4a", player.calls.last().audioPath)
        val playback = outbound.filterIsInstance<StatePatchFrame>().last { it.domain == HostDomain.PLAYBACK }
        assertEquals(media.id, playback.patch["mediaId"]?.jsonPrimitive?.content)
        bridge.onRawMessage(encodeIntent(
            "play-main", HostDomain.PLAYBACK, HostIntentOp.PLAYBACK_TOGGLE_PLAY_PAUSE,
            buildJsonObject { put("lectureId", lecture.id) },
        ))
        advanceUntilIdle()
        assertEquals(lecture.audioPath, player.calls.last().audioPath)
        bridge.onRawMessage(encodeIntent(
            "import-and-summarize", HostDomain.NOTEBOOK, HostIntentOp.NOTEBOOK_IMPORT_AUDIO,
            buildJsonObject {
                put("courseId", course.id); put("lectureId", lecture.id)
                put("selection", "import"); put("selectionId", picked.id)
            },
        ))
        advanceUntilIdle()
        assertTrue(outbound.filterIsInstance<IntentReplyFrame>().single { it.intentId == "import-and-summarize" }.ok)
        val savedBlocks = repo.getLectureSnapshot(lecture.id).blocks
        assertEquals(listOf("Imported Word notes", "Summary: DBP.m4a", "Opening topic", "Closing topic"),
            savedBlocks.map { it.contentMd })
        assertEquals(savedBlocks.drop(1).map { it.id }, pickedNoteIds)
        assertEquals(listOf(0L, 0L, 120_000L, 242_300L), savedBlocks.map { it.audioEndMs })
        bridge.onRawMessage(encodeIntent(
            "seek-attachment", HostDomain.PLAYBACK, HostIntentOp.PLAYBACK_SEEK,
            buildJsonObject { put("lectureId", lecture.id); put("mediaId", picked.id); put("positionMs", 150_000L) },
        ))
        advanceUntilIdle()
        assertEquals("/audio/dbp.m4a", player.calls.last().audioPath)
        val attachmentPlayback = outbound.filterIsInstance<StatePatchFrame>().last { it.domain == HostDomain.PLAYBACK }
        assertEquals("242300", attachmentPlayback.patch["durationMs"]?.jsonPrimitive?.content)
        assertEquals(picked.id, attachmentPlayback.patch["mediaId"]?.jsonPrimitive?.content)
        assertEquals(66_000L, repo.getLectureSnapshot(lecture.id).lecture.durationMs)
        bridge.stopObserving()
    }

    @Test
    fun switchingLecturesStopsThePreviousAudioAndLoadsTheSelectedFile() = runTest {
        val dispatcher = StandardTestDispatcher(testScheduler)
        val repo = InMemoryNotebookRepository()
        val course = repo.createCourse("History", "#2563EB", "")
        val imported = repo.createLecture(course.id, "Imported lecture", "/audio/import.m4a")
        val recorded = repo.createLecture(course.id, "Recorded lecture", "/audio/recording.ogg")
        val player = RecordingMetadataLecturePlayer()
        val outbound = mutableListOf<HostLinkFrame>()
        val bridge = WebBridge(
            repository = repo,
            settingsRepository = FakeSettingsRepository(AppSettings()),
            aiPort = FakeAiCompletionPort(),
            player = player,
            captureController = FakeCaptureController(repo),
            sessionStateStore = SessionStateStore(InMemoryStorage()),
            platformActions = FakePlatformActions(),
            transport = BridgeTransport { raw -> outbound.add(HostLinkCodec.decodeAndValidate(raw)) },
            pipelineEvents = MutableSharedFlow(),
            scope = CoroutineScope(SupervisorJob() + dispatcher),
            ioDispatcher = dispatcher,
        )
        bridge.startObserving()

        fun select(intentId: String, lectureId: String) {
            bridge.onRawMessage(encodeIntent(
                intentId, HostDomain.NOTEBOOK, HostIntentOp.NOTEBOOK_SELECT_LECTURE,
                buildJsonObject { put("lectureId", lectureId) },
            ))
        }

        fun play(intentId: String, lectureId: String) {
            bridge.onRawMessage(encodeIntent(
                intentId, HostDomain.PLAYBACK, HostIntentOp.PLAYBACK_TOGGLE_PLAY_PAUSE,
                buildJsonObject { put("lectureId", lectureId) },
            ))
        }

        select("select-import", imported.id)
        play("play-import", imported.id)
        select("select-recorded", recorded.id)
        play("play-recorded", recorded.id)
        advanceUntilIdle()
        assertEquals(recorded.id, player.progressFlow.value.lectureId)
        assertEquals(recorded.audioPath, player.calls.last().audioPath)

        select("return-to-import", imported.id)
        advanceUntilIdle()
        assertNull(player.progressFlow.value.lectureId)
        assertFalse(player.progressFlow.value.isPlaying)
        val reset = outbound.filterIsInstance<StatePatchFrame>().last { it.domain == HostDomain.PLAYBACK }
        assertEquals(JsonNull, reset.patch["lectureId"])

        play("stale-recorded-button", recorded.id)
        bridge.onRawMessage(encodeIntent(
            "stale-recorded-timestamp", HostDomain.PLAYBACK, HostIntentOp.PLAYBACK_SEEK,
            buildJsonObject { put("lectureId", recorded.id); put("positionMs", 10_000L) },
        ))
        advanceUntilIdle()
        val replies = outbound.filterIsInstance<IntentReplyFrame>()
        assertEquals(HostErrorCode.CONFLICT, replies.last { it.intentId == "stale-recorded-button" }.error?.code)
        assertEquals(HostErrorCode.CONFLICT, replies.last { it.intentId == "stale-recorded-timestamp" }.error?.code)
        assertNull(player.progressFlow.value.lectureId)

        play("replay-import", imported.id)
        advanceUntilIdle()
        assertEquals(imported.id, player.progressFlow.value.lectureId)
        assertEquals(listOf(imported.audioPath, recorded.audioPath, imported.audioPath), player.calls.map { it.audioPath })
        bridge.stopObserving()
    }

    @Test
    fun playbackHostHandlerForwardsLectureAndCourseMetadataAndFallsBackGracefully() = runTest {
        val dispatcher = StandardTestDispatcher(testScheduler)
        val baseRepo = InMemoryNotebookRepository()
        val course = baseRepo.createCourse("Organic Chemistry", "#059669", "")
        val lec1 = baseRepo.createLecture(course.id, "Alkenes & Addition", "/files/lectures/alkenes.ogg")
        val lec2 = baseRepo.createLecture(course.id, "Stereochemistry", "/files/lectures/stereo.ogg")

        var failCourseLookup = false
        val repo = object : NotebookRepository by baseRepo {
            override suspend fun listCourses(): List<Course> {
                if (failCourseLookup) throw IllegalStateException("transient store error")
                return baseRepo.listCourses()
            }
        }
        val metadataPlayer = RecordingMetadataLecturePlayer()
        val outbound = mutableListOf<HostLinkFrame>()
        val workScope = CoroutineScope(SupervisorJob() + dispatcher)
        val bridge = WebBridge(
            repository = repo,
            settingsRepository = FakeSettingsRepository(AppSettings()),
            aiPort = FakeAiCompletionPort(),
            player = metadataPlayer,
            captureController = FakeCaptureController(baseRepo),
            sessionStateStore = SessionStateStore(InMemoryStorage()),
            platformActions = FakePlatformActions(),
            transport = BridgeTransport { raw -> outbound.add(HostLinkCodec.decodeAndValidate(raw)) },
            pipelineEvents = MutableSharedFlow(),
            scope = workScope,
            ioDispatcher = dispatcher,
        )
        bridge.startObserving()

        // 1. playback.seek forwards lecture title + course title
        bridge.onRawMessage(
            encodeIntent(
                "op_meta_seek",
                HostDomain.PLAYBACK,
                HostIntentOp.PLAYBACK_SEEK,
                buildJsonObject { put("lectureId", lec1.id); put("positionMs", 3_500L) },
            ),
        )
        advanceUntilIdle()
        assertTrue(outbound.filterIsInstance<IntentReplyFrame>().last { it.intentId == "op_meta_seek" }.ok)
        assertEquals(
            RecordedMetadataPlay(lec1.id, lec1.audioPath, 3_500L, "Alkenes & Addition", "Organic Chemistry"),
            metadataPlayer.calls.last(),
        )

        // 2. playback.togglePlayPause on a different lecture forwards metadata even if listCourses() throws
        failCourseLookup = true
        bridge.onRawMessage(
            encodeIntent(
                "op_meta_toggle_new",
                HostDomain.PLAYBACK,
                HostIntentOp.PLAYBACK_TOGGLE_PLAY_PAUSE,
                buildJsonObject { put("lectureId", lec2.id) },
            ),
        )
        advanceUntilIdle()
        assertTrue(outbound.filterIsInstance<IntentReplyFrame>().last { it.intentId == "op_meta_toggle_new" }.ok)
        assertEquals(
            RecordedMetadataPlay(lec2.id, lec2.audioPath, 0L, "Stereochemistry", null),
            metadataPlayer.calls.last(),
        )

        // 3. Toggle on active lecture delegates to togglePlayPause without reloading
        bridge.onRawMessage(
            encodeIntent(
                "op_meta_toggle_same",
                HostDomain.PLAYBACK,
                HostIntentOp.PLAYBACK_TOGGLE_PLAY_PAUSE,
                buildJsonObject { put("lectureId", lec2.id) },
            ),
        )
        advanceUntilIdle()
        assertEquals(2, metadataPlayer.calls.size)
        assertEquals(1, metadataPlayer.toggleCalls)
        bridge.stopObserving()
    }

    @Test
    fun refreshCaptureSourcesEmitsHotplugResetAndGatesBluetoothConnectOptInWithoutNagging() = runTest {
        val dispatcher = StandardTestDispatcher(testScheduler)
        val repo = InMemoryNotebookRepository()
        val course = repo.createCourse("Physics", "#2563EB", "")
        var availableSources = listOf(
            CaptureSourceOption("mic_default", "Built-in microphone", CaptureSourceKind.MIC),
            CaptureSourceOption("usb_9", "USB headset", CaptureSourceKind.MIC),
        )
        val selectedLog = mutableListOf<String>()
        val platform = FakePlatformActions().apply {
            bluetoothConnectGranted = false
        }
        val capture = FakeCaptureController(repo)
        val outbound = mutableListOf<HostLinkFrame>()
        val workScope = CoroutineScope(SupervisorJob() + dispatcher)
        val bridge = WebBridge(
            repository = repo,
            settingsRepository = FakeSettingsRepository(AppSettings()),
            aiPort = FakeAiCompletionPort(),
            player = FakeLecturePlayer(),
            captureController = capture,
            sessionStateStore = SessionStateStore(InMemoryStorage()),
            platformActions = platform,
            transport = BridgeTransport { raw -> outbound.add(HostLinkCodec.decodeAndValidate(raw)) },
            pipelineEvents = MutableSharedFlow(),
            scope = workScope,
            ioDispatcher = dispatcher,
            captureSourcesProvider = { availableSources },
            onSourceSelected = { selectedLog.add(it) },
        )
        bridge.startObserving()

        // Selecting built-in mic and USB headset NEVER prompts for BLUETOOTH_CONNECT
        bridge.onRawMessage(
            encodeIntent("sel_mic", HostDomain.CAPTURE, HostIntentOp.CAPTURE_SELECT_SOURCE, buildJsonObject { put("sourceId", "mic_default") }),
        )
        bridge.onRawMessage(
            encodeIntent("sel_usb", HostDomain.CAPTURE, HostIntentOp.CAPTURE_SELECT_SOURCE, buildJsonObject { put("sourceId", "usb_9") }),
        )
        advanceUntilIdle()
        assertTrue(outbound.filterIsInstance<IntentReplyFrame>().last { it.intentId == "sel_mic" }.ok)
        assertTrue(outbound.filterIsInstance<IntentReplyFrame>().last { it.intentId == "sel_usb" }.ok)
        assertTrue(platform.requestedPermissions.isEmpty())

        // Malformed Bluetooth-like IDs return VALIDATION_ERROR without prompting BLUETOOTH_CONNECT or resetting active usb_9 (M2)
        val malformedIds = listOf("ble_", "sco_", "ble_abc", "ble_0", "sco_-1", "ble_01", "ble_+1", " ble_42 ", "ble_42 ", "ble_99999999999999")
        for ((idx, badId) in malformedIds.withIndex()) {
            assertFalse(CaptureHostHandler.isBluetoothSourceId(badId), "Expected '$badId' to be rejected as malformed")
            bridge.onRawMessage(
                encodeIntent("sel_bad_$idx", HostDomain.CAPTURE, HostIntentOp.CAPTURE_SELECT_SOURCE, buildJsonObject { put("sourceId", badId) }),
            )
            bridge.onRawMessage(
                encodeIntent("start_bad_$idx", HostDomain.CAPTURE, HostIntentOp.CAPTURE_START, buildJsonObject { put("courseId", course.id); put("sourceId", badId) }),
            )
        }
        advanceUntilIdle()
        for (idx in malformedIds.indices) {
            val selReply = outbound.filterIsInstance<IntentReplyFrame>().last { it.intentId == "sel_bad_$idx" }
            assertFalse(selReply.ok)
            assertEquals(HostErrorCode.VALIDATION_ERROR, selReply.error?.code)
            val startReply = outbound.filterIsInstance<IntentReplyFrame>().last { it.intentId == "start_bad_$idx" }
            assertFalse(startReply.ok)
            assertEquals(HostErrorCode.VALIDATION_ERROR, startReply.error?.code)
        }
        assertTrue(platform.requestedPermissions.isEmpty(), "Malformed IDs must never trigger BLUETOOTH_CONNECT prompt")
        assertEquals("usb_9", selectedLog.last(), "Malformed IDs must not reset active usb_9 source")

        // Explicitly selecting Bluetooth source (ble_42 / sco_7) without BLUETOOTH_CONNECT requests opt-in permission & falls back to mic_default
        bridge.onRawMessage(
            encodeIntent("sel_ble_denied", HostDomain.CAPTURE, HostIntentOp.CAPTURE_SELECT_SOURCE, buildJsonObject { put("sourceId", "ble_42") }),
        )
        advanceUntilIdle()
        val bleDeniedReply = outbound.filterIsInstance<IntentReplyFrame>().last { it.intentId == "sel_ble_denied" }
        assertFalse(bleDeniedReply.ok)
        assertEquals(HostErrorCode.PERMISSION_DENIED, bleDeniedReply.error?.code)
        assertEquals(CaptureHostHandler.BLUETOOTH_PERMISSION_REQUIRED_MESSAGE, bleDeniedReply.error?.userMessage)
        assertEquals(listOf(PermissionKind.BLUETOOTH_CONNECT), platform.requestedPermissions)
        assertEquals("mic_default", selectedLog.last())

        val resetAfterDeny = outbound.filterIsInstance<StatePatchFrame>().last { it.domain == HostDomain.CAPTURE && it.kind == StatePatchKind.RESET }
        val projAfterDeny = strictJson.decodeFromJsonElement<CaptureProjection>(resetAfterDeny.patch)
        assertEquals("mic_default", projAfterDeny.activeSourceId)

        // Starting capture explicitly with sco_7 while permission still denied prompts & stays on mic_default without starting
        bridge.onRawMessage(
            encodeIntent(
                "start_sco_denied",
                HostDomain.CAPTURE,
                HostIntentOp.CAPTURE_START,
                buildJsonObject { put("courseId", course.id); put("sourceId", "sco_7") },
            ),
        )
        advanceUntilIdle()
        val scoDeniedReply = outbound.filterIsInstance<IntentReplyFrame>().last { it.intentId == "start_sco_denied" }
        assertFalse(scoDeniedReply.ok)
        assertEquals(HostErrorCode.PERMISSION_DENIED, scoDeniedReply.error?.code)
        assertEquals(2, platform.requestedPermissions.count { it == PermissionKind.BLUETOOTH_CONNECT })
        assertTrue(capture.startedCourses.isEmpty())

        // User denies Bluetooth and starts with default mic -> starts cleanly with NO extra Bluetooth prompt
        platform.requestedPermissions.clear()
        bridge.onRawMessage(
            encodeIntent("start_default_ok", HostDomain.CAPTURE, HostIntentOp.CAPTURE_START, buildJsonObject { put("courseId", course.id) }),
        )
        advanceUntilIdle()
        assertTrue(outbound.filterIsInstance<IntentReplyFrame>().last { it.intentId == "start_default_ok" }.ok)
        assertTrue(platform.requestedPermissions.isEmpty())
        assertEquals(1, capture.startedCourses.size)

        // User grants BLUETOOTH_CONNECT & headset hotplug fires refreshCaptureSources()
        platform.bluetoothConnectGranted = true
        availableSources = listOf(
            CaptureSourceOption("mic_default", "Built-in microphone", CaptureSourceKind.MIC),
            CaptureSourceOption("usb_9", "USB headset", CaptureSourceKind.MIC),
            CaptureSourceOption("ble_42", "Pixel Buds Pro", CaptureSourceKind.MIC),
        )
        outbound.clear()
        bridge.refreshCaptureSources()
        advanceUntilIdle()
        val hotplugReset = outbound.filterIsInstance<StatePatchFrame>().single { it.domain == HostDomain.CAPTURE && it.kind == StatePatchKind.RESET }
        val hotplugProj = strictJson.decodeFromJsonElement<CaptureProjection>(hotplugReset.patch)
        assertEquals(listOf("mic_default", "usb_9", "ble_42"), hotplugProj.captureSources.map { it.id })

        // Selecting ble_42 now succeeds with zero permission prompt
        bridge.onRawMessage(
            encodeIntent("sel_ble_ok", HostDomain.CAPTURE, HostIntentOp.CAPTURE_SELECT_SOURCE, buildJsonObject { put("sourceId", "ble_42") }),
        )
        advanceUntilIdle()
        assertTrue(outbound.filterIsInstance<IntentReplyFrame>().last { it.intentId == "sel_ble_ok" }.ok)
        assertTrue(platform.requestedPermissions.isEmpty())
        assertEquals("ble_42", selectedLog.last())

        // Bare prefixes are not treated as Bluetooth source IDs
        assertFalse(CaptureHostHandler.isBluetoothSourceId("ble_"))
        assertFalse(CaptureHostHandler.isBluetoothSourceId("sco_"))
        assertFalse(CaptureHostHandler.isBluetoothSourceId("usb_9"))
        assertFalse(CaptureHostHandler.isBluetoothSourceId("mic_default"))
        assertTrue(CaptureHostHandler.isBluetoothSourceId("ble_42"))
        assertTrue(CaptureHostHandler.isBluetoothSourceId("sco_7"))
        bridge.stopObserving()
    }

    @Test
    fun mainActivityLifecycleHotplugHelpersAndBluetoothApiGatingEnforcePolicy() {
        // Background playback preservation matrix
        assertFalse(MainActivity.shouldStopOnActivityDestroy(isFinishing = true, isPlaying = true))
        assertTrue(MainActivity.shouldStopOnActivityDestroy(isFinishing = true, isPlaying = false))
        assertFalse(MainActivity.shouldStopOnActivityDestroy(isFinishing = false, isPlaying = true))
        assertFalse(MainActivity.shouldStopOnActivityDestroy(isFinishing = false, isPlaying = false))

        // Headset device type filter
        assertTrue(MainActivity.isRelevantHeadsetDeviceType(AudioDeviceInfo.TYPE_USB_HEADSET, sdkInt = 29))
        assertTrue(MainActivity.isRelevantHeadsetDeviceType(AudioDeviceInfo.TYPE_BLUETOOTH_SCO, sdkInt = 29))
        assertFalse(MainActivity.isRelevantHeadsetDeviceType(AudioDeviceInfo.TYPE_BLE_HEADSET, sdkInt = 30))
        assertTrue(MainActivity.isRelevantHeadsetDeviceType(AudioDeviceInfo.TYPE_BLE_HEADSET, sdkInt = 31))
        assertFalse(MainActivity.isRelevantHeadsetDeviceType(AudioDeviceInfo.TYPE_BUILTIN_MIC, sdkInt = 35))
        assertFalse(MainActivity.isRelevantHeadsetDeviceType(AudioDeviceInfo.TYPE_BUILTIN_SPEAKER, sdkInt = 35))

        // Runtime BLUETOOTH_CONNECT is strictly Android 12+ (API 31+)
        assertFalse(PermissionHelper.requiresBluetoothConnectPermission(sdkInt = 29))
        assertFalse(PermissionHelper.requiresBluetoothConnectPermission(sdkInt = 30))
        assertTrue(PermissionHelper.requiresBluetoothConnectPermission(sdkInt = 31))
        assertTrue(PermissionHelper.requiresBluetoothConnectPermission(sdkInt = 36))
    }

    @Test
    fun allPhase3AndroidUserFacingStringsComplyWithCanonicalUxLexicon() {
        val uxFile = locateCanonicalUxRulesFile()
        assertTrue(uxFile.exists(), "Expected canonical ux-rules.json at ${uxFile.absolutePath}")
        val uxRoot = Json.parseToJsonElement(uxFile.readText(Charsets.UTF_8)).jsonObject
        val jargonEntries = uxRoot["bannedJargon"]!!.jsonArray
        assertTrue(jargonEntries.size >= 90, "Expected >= 90 canonical bannedJargon rules")
        val jargonPatterns = jargonEntries.map { entry ->
            val obj = entry.jsonObject
            val term = obj["term"]!!.jsonPrimitive.content
            val source = obj["source"]!!.jsonPrimitive.content
            val flags = if (obj["flags"]!!.jsonPrimitive.content.contains('i')) Pattern.CASE_INSENSITIVE else 0
            term to Pattern.compile(source, flags)
        }
        val emojiSource = uxRoot["bannedEmoji"]!!.jsonObject["source"]!!.jsonPrimitive.content
            .replace(Regex("""\\u\{([0-9A-Fa-f]+)\}""")) { "\\x{${it.groupValues[1]}}" }
        val emojiPattern = Pattern.compile(emojiSource)

        val userFacingStrings = listOf(
            CaptureHostHandler.BLUETOOTH_PERMISSION_REQUIRED_MESSAGE,
            PermissionHelper.BLUETOOTH_RATIONALE_TITLE,
            PermissionHelper.BLUETOOTH_RATIONALE_MESSAGE,
            PermissionHelper.BLUETOOTH_RATIONALE_ALLOW,
            PermissionHelper.BLUETOOTH_RATIONALE_DECLINE,
            PlaybackMediaMetadata.DEFAULT_TITLE,
            PlaybackMediaMetadata.DEFAULT_ARTIST,
            Media3LecturePlayer.ERROR_UNAVAILABLE,
        )
        for (copy in userFacingStrings) {
            assertTrue(copy.isNotBlank(), "User-facing copy must not be blank")
            for ((term, pattern) in jargonPatterns) {
                assertFalse(pattern.matcher(copy).find(), "Banned jargon '$term' found in: $copy")
            }
            assertFalse(emojiPattern.matcher(copy).find(), "Banned emoji found in: $copy")
        }
    }

    private fun locateCanonicalUxRulesFile(): File {
        val cwd = File(System.getProperty("user.dir") ?: ".")
        val candidates = listOf(
            File(cwd, "../../contracts/lexicon/ux-rules.json"),
            File(cwd, "../contracts/lexicon/ux-rules.json"),
            File(cwd, "contracts/lexicon/ux-rules.json"),
        )
        return candidates.firstOrNull { it.exists() } ?: candidates.first()
    }

    private data class RecordedMetadataPlay(
        val lectureId: String,
        val audioPath: String,
        val startMs: Long,
        val lectureTitle: String?,
        val courseTitle: String?,
    )

    private class RecordingMetadataLecturePlayer : MetadataAwareLecturePlayer {
        private val flow = MutableStateFlow(PlaybackProgress())
        override val progressFlow: StateFlow<PlaybackProgress> = flow
        val calls = mutableListOf<RecordedMetadataPlay>()
        var toggleCalls: Int = 0
            private set

        override fun playAt(lectureId: String, audioPath: String, startMs: Long) {
            playAt(lectureId, audioPath, startMs, null, null)
        }

        override fun playAt(
            lectureId: String,
            audioPath: String,
            startMs: Long,
            lectureTitle: String?,
            courseTitle: String?,
        ) {
            calls.add(RecordedMetadataPlay(lectureId, audioPath, startMs, lectureTitle, courseTitle))
            flow.value = flow.value.copy(lectureId = lectureId, positionMs = startMs, isPlaying = true)
        }

        override fun setMediaMetadata(lectureTitle: String?, courseTitle: String?) = Unit

        override fun togglePlayPause() {
            toggleCalls += 1
            flow.value = flow.value.copy(isPlaying = !flow.value.isPlaying)
        }

        override fun seekTo(ms: Long) {
            flow.value = flow.value.copy(positionMs = ms)
        }

        override fun setPlaybackSpeed(speed: Float) {
            flow.value = flow.value.copy(speed = speed)
        }

        override fun stop() {
            flow.value = PlaybackProgress(speed = flow.value.speed)
        }
    }

    @Test
    fun handlesNotebookRenameLectureParityAndErrors() = runTest {
        val dispatcher = StandardTestDispatcher(testScheduler)
        val delegateRepo = InMemoryNotebookRepository()
        var failRenameWithIoError = false
        val repo = object : NotebookRepository by delegateRepo {
            override suspend fun renameLecture(lectureId: String, title: String): Boolean {
                if (failRenameWithIoError) throw IllegalStateException("Simulated SQLite I/O error")
                return delegateRepo.renameLecture(lectureId, title)
            }
        }
        val settingsRepo = FakeSettingsRepository(AppSettings())
        val aiPort = FakeAiCompletionPort()
        val player = FakeLecturePlayer()
        val capture = FakeCaptureController(delegateRepo)
        val stateStore = SessionStateStore(InMemoryStorage())
        val platform = FakePlatformActions()
        val outbound = mutableListOf<HostLinkFrame>()
        val pipelineEvents = MutableSharedFlow<PipelineEvent>(extraBufferCapacity = 16)

        val workScope = CoroutineScope(SupervisorJob() + dispatcher)
        val bridge = WebBridge(
            repository = repo,
            settingsRepository = settingsRepo,
            aiPort = aiPort,
            player = player,
            captureController = capture,
            sessionStateStore = stateStore,
            platformActions = platform,
            transport = BridgeTransport { raw -> outbound.add(HostLinkCodec.decodeAndValidate(raw)) },
            pipelineEvents = pipelineEvents,
            scope = workScope,
            ioDispatcher = dispatcher,
        )
        bridge.startObserving()

        val course = delegateRepo.createCourse("Algorithms", "#2563EB", "")
        val lecture = delegateRepo.createLecture(course.id, "Original", "/tmp/lec.ogg")

        fun sendRename(intentId: String, lectureId: String, title: String) {
            bridge.onRawMessage(
                encodeIntent(
                    intentId,
                    HostDomain.NOTEBOOK,
                    HostIntentOp.NOTEBOOK_RENAME_LECTURE,
                    buildJsonObject {
                        put("lectureId", lectureId)
                        put("title", title)
                    },
                ),
            )
        }

        // 1. Valid rename: collapses whitespace, caps at 120 chars, trims trailing space after cap
        val longTitle = "  ${"a".repeat(119)}   trailing words  "
        sendRename("op_rename_ok", lecture.id, longTitle)
        advanceUntilIdle()
        val okReply = outbound.filterIsInstance<IntentReplyFrame>().last { it.intentId == "op_rename_ok" }
        assertTrue(okReply.ok)
        val resetPatch = outbound.filterIsInstance<StatePatchFrame>().last {
            it.domain == HostDomain.NOTEBOOK && it.kind == StatePatchKind.RESET
        }
        val doc = strictJson.decodeFromJsonElement<DocumentProjection>(resetPatch.patch)
        assertEquals("a".repeat(119), doc.lectures.single { it.id == lecture.id }.title)

        // 2. Blank title -> VALIDATION_ERROR
        sendRename("op_rename_blank", lecture.id, "   \t\n  ")
        advanceUntilIdle()
        val blankReply = outbound.filterIsInstance<IntentReplyFrame>().last { it.intentId == "op_rename_blank" }
        assertFalse(blankReply.ok)
        assertEquals(HostErrorCode.VALIDATION_ERROR, blankReply.error?.code)

        // 3. Unknown lectureId -> NOT_FOUND
        sendRename("op_rename_missing", "l_nonexistent", "Valid Title")
        advanceUntilIdle()
        val missingReply = outbound.filterIsInstance<IntentReplyFrame>().last { it.intentId == "op_rename_missing" }
        assertFalse(missingReply.ok)
        assertEquals(HostErrorCode.NOT_FOUND, missingReply.error?.code)

        // 4. Repository DB/IO exception -> INTERNAL_ERROR (never masked as NOT_FOUND)
        failRenameWithIoError = true
        sendRename("op_rename_io_err", lecture.id, "New Title")
        advanceUntilIdle()
        val ioErrReply = outbound.filterIsInstance<IntentReplyFrame>().last { it.intentId == "op_rename_io_err" }
        assertFalse(ioErrReply.ok)
        assertEquals(HostErrorCode.INTERNAL_ERROR, ioErrReply.error?.code)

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
        var bluetoothConnectGranted: Boolean = true
        val requestedPermissions = mutableListOf<PermissionKind>()
        val restoredAnchors = mutableListOf<String>()
        val exportedFiles = mutableListOf<Pair<String, String>>()
        var lastTheme: AppTheme? = null

        override fun currentPermissions(): PermissionStatus = permissions
        override fun isBluetoothConnectGranted(): Boolean = bluetoothConnectGranted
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
