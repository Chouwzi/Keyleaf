package com.voicenote.app.capture

import com.voicenote.aipipeline.LecturePatchPipeline
import com.voicenote.aipipeline.PipelineClock
import com.voicenote.core.testutil.FakeAiCompletionPort
import com.voicenote.core.testutil.FakeSettingsRepository
import com.voicenote.core.testutil.InMemoryNotebookRepository
import com.voicenote.app.worker.OutboxDrainScheduler
import com.voicenote.core.model.AiRawResponse
import com.voicenote.core.model.AppSettings
import com.voicenote.core.model.AudioTelemetry
import com.voicenote.core.model.CaptureState
import com.voicenote.core.model.LectureStatus
import com.voicenote.core.model.MasterAudioSummary
import com.voicenote.core.model.SegmentReadyEvent
import com.voicenote.core.port.LectureAudioEngine
import com.voicenote.core.port.NotebookRepository
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.runTest
import java.io.File
import java.nio.file.Files
import java.util.concurrent.atomic.AtomicInteger
import kotlin.test.AfterTest
import kotlin.test.BeforeTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

@OptIn(ExperimentalCoroutinesApi::class)
class LectureCaptureCoordinatorTest {

    private lateinit var tempDir: File
    private lateinit var repo: InMemoryNotebookRepository
    private lateinit var settingsRepo: FakeSettingsRepository

    @BeforeTest
    fun setUp() {
        tempDir = Files.createTempDirectory("capture-coord-test").toFile()
        repo = InMemoryNotebookRepository()
        settingsRepo = FakeSettingsRepository(AppSettings())
    }

    @AfterTest
    fun tearDown() {
        tempDir.deleteRecursively()
    }

    @Test
    fun preAllocatesMasterPathPersistsSegmentsTriggersSilenceConsolidationAndSchedulesDrainOnStop() = runTest {
        val dispatcher = StandardTestDispatcher(testScheduler)
        val course = repo.createCourse("CS101", "#2563EB", "Binary Search")

        var currentTimeMs = 10_000L
        var consolidateCalls = 0
        var audioCalls = 0
        val ai = FakeAiCompletionPort(
            onAudio = { _, _, _ ->
                audioCalls++
                AiRawResponse(
                    rawContent = """{"verbatim_heard":"line $audioCalls","no_lecture_content":false,"ops":[{"op":"append_block","type":"paragraph","content_md":"Note $audioCalls"}]}""",
                    model = "gemini-4-hydrogen-low",
                    latencyMs = 10L,
                )
            },
            onConsolidate = { _, draftsJson ->
                consolidateCalls++
                val ids = Regex("\"id\":\"([^\"]+)\"").findAll(draftsJson).map { it.groupValues[1] }.toList()
                val firstId = ids.first()
                AiRawResponse(
                    rawContent = """{"ops":[{"op":"update_block","target_id":"$firstId","content_md":"Consolidated","target_status":"stable"}]}""",
                    model = "gemini-4-hydrogen-medium",
                    latencyMs = 15L,
                )
            },
        )
        val pipeline = LecturePatchPipeline(
            repository = repo,
            settingsRepository = settingsRepo,
            aiPort = ai,
            oggCoalescer = { ByteArray(0) },
            clock = object : PipelineClock {
                override fun nowMs(): Long = currentTimeMs
                override fun nanoTime(): Long = currentTimeMs * 1_000_000L
                override suspend fun delayMs(ms: Long) = Unit
            },
            jitterSource = { 0.0 },
        )

        val engine = FakeLectureAudioEngine()
        var serviceStartedCourse: String? = null
        var serviceStopped = false
        var drainScheduled = 0
        val workScope = kotlinx.coroutines.CoroutineScope(kotlinx.coroutines.SupervisorJob() + dispatcher)
        val coordinator = LectureCaptureCoordinator(
            repository = repo,
            audioEngine = engine,
            pipeline = pipeline,
            lecturesRootDir = File(tempDir, "lectures"),
            outboxDrainScheduler = OutboxDrainScheduler { drainScheduled++ },
            serviceHook = object : CaptureServiceHook {
                override fun startForegroundCapture(courseName: String) {
                    serviceStartedCourse = courseName
                }

                override fun stopForegroundCapture() {
                    serviceStopped = true
                }
            },
            appScope = workScope,
            ioDispatcher = dispatcher,
            clock = { currentTimeMs },
            folderIdGenerator = { "folder-fixed" },
        )

        val lecture = coordinator.startLecture(course.id, title = null)
        assertEquals("Lecture 1", lecture.title)
        assertEquals("CS101", serviceStartedCourse)
        assertEquals(
            File(tempDir, "lectures/folder-fixed/lecture_master.ogg").absolutePath,
            lecture.audioPath,
        )
        assertEquals(File(lecture.audioPath).parentFile?.absolutePath, engine.capturedOutputDir?.absolutePath)
        assertTrue(coordinator.isActivelyCapturing(lecture.id))

        // Emit 3 speech segments so 3 drafts exist
        for (seq in 0L..2L) {
            val chunkFile = File(engine.capturedOutputDir, "chunk_$seq.ogg").apply {
                writeBytes("chunk-$seq".encodeToByteArray())
            }
            engine.emitSegment(
                SegmentReadyEvent(
                    lectureId = lecture.id,
                    seq = seq,
                    filePath = chunkFile.absolutePath,
                    startMs = seq * 5_000L,
                    endMs = (seq + 1L) * 5_000L,
                    overlapMs = 0,
                    byteSize = chunkFile.length(),
                ),
            )
        }
        advanceUntilIdle()
        assertEquals(3, repo.getLectureSnapshot(lecture.id).blocks.size)

        // Track 5s silence -> triggers idle consolidator
        engine.emitTelemetry(
            AudioTelemetry(lecture.id, CaptureState.RECORDING, 15_000L, -50f, isSpeechActive = false, isSilenced = false),
        )
        currentTimeMs += 5_200L
        engine.emitTelemetry(
            AudioTelemetry(lecture.id, CaptureState.RECORDING, 20_200L, -52f, isSpeechActive = false, isSilenced = false),
        )
        advanceUntilIdle()
        assertEquals(1, consolidateCalls)

        // Silenced mic flag propagates
        engine.emitSilenced(true)
        assertTrue(coordinator.audioStatusFlow.value.isSilenced)

        // Pause & resume clears silenced
        coordinator.pauseLecture(lecture.id)
        assertEquals(CaptureState.PAUSED, coordinator.audioStatusFlow.value.captureState)
        coordinator.resumeLecture(lecture.id)
        assertEquals(CaptureState.RECORDING, coordinator.audioStatusFlow.value.captureState)
        assertFalse(coordinator.audioStatusFlow.value.isSilenced)

        // Stop flushes trailing segment emitted synchronously inside stopCapture() before checking pending/drafts
        engine.trailingSegmentOnStop = { lecId, dir ->
            val f = File(dir, "chunk_3.ogg").apply { writeBytes("trailing".encodeToByteArray()) }
            SegmentReadyEvent(lecId, 3L, f.absolutePath, 20_000L, 22_000L, 0, f.length())
        }
        coordinator.stopLecture(lecture.id)
        advanceUntilIdle()

        assertTrue(serviceStopped)
        assertFalse(coordinator.isActivelyCapturing(lecture.id))
        assertEquals(CaptureState.IDLE, coordinator.audioStatusFlow.value.captureState)
        assertEquals(LectureStatus.COMPLETED, repo.getLectureSnapshot(lecture.id).lecture.status)
        assertTrue(drainScheduled >= 1, "Expected background drain scheduler to be invoked on stop")
    }

    @Test
    fun stopLectureWaitsForInFlightCommitAndAckWithoutDuplicateBlocks() = runBlocking {
        val course = repo.createCourse("Algorithms", "#2563EB", "")
        val ackStarted = CompletableDeferred<Unit>()
        val delayedRepo = object : NotebookRepository by repo {
            override suspend fun markChunksAcked(chunkIds: List<String>) {
                ackStarted.complete(Unit)
                delay(150L)
                repo.markChunksAcked(chunkIds)
            }
        }
        val audioCalls = AtomicInteger(0)
        val ai = FakeAiCompletionPort(
            onAudio = { _, _, _ ->
                val callNum = audioCalls.incrementAndGet()
                AiRawResponse(
                    rawContent = """{"verbatim_heard":"line $callNum","no_lecture_content":false,"ops":[{"op":"append_block","type":"paragraph","content_md":"Unique block $callNum"}]}""",
                    model = "gemini-4-hydrogen-low",
                    latencyMs = 5L,
                )
            },
        )
        val pipeline = LecturePatchPipeline(
            repository = delayedRepo,
            settingsRepository = settingsRepo,
            aiPort = ai,
            oggCoalescer = { ByteArray(0) },
            clock = object : PipelineClock {
                override fun nowMs(): Long = 1_000L
                override fun nanoTime(): Long = 1_000_000L
                override suspend fun delayMs(ms: Long) = Unit
            },
            jitterSource = { 0.0 },
        )
        val engine = FakeLectureAudioEngine()
        val coordinator = LectureCaptureCoordinator(
            repository = delayedRepo,
            audioEngine = engine,
            pipeline = pipeline,
            lecturesRootDir = File(tempDir, "lectures"),
            outboxDrainScheduler = OutboxDrainScheduler { },
            serviceHook = object : CaptureServiceHook {
                override fun startForegroundCapture(courseName: String) = Unit
                override fun stopForegroundCapture() = Unit
            },
            appScope = this,
            ioDispatcher = Dispatchers.IO,
            folderIdGenerator = { "race-folder" },
        )

        val lecture = coordinator.startLecture(course.id, title = "Race Lecture")
        val chunkFile = File(engine.capturedOutputDir, "chunk_0.ogg").apply {
            writeBytes("chunk-0".encodeToByteArray())
        }
        engine.emitSegment(
            SegmentReadyEvent(lecture.id, 0L, chunkFile.absolutePath, 0L, 5_000L, 0, chunkFile.length()),
        )

        ackStarted.await()
        coordinator.stopLecture(lecture.id)
        delay(250L)

        val snapshot = repo.getLectureSnapshot(lecture.id)
        assertEquals(1, audioCalls.get())
        assertEquals(1, snapshot.blocks.size)
        assertEquals(0, repo.listPendingChunks(lecture.id).size)
    }

    @Test
    fun stopLectureCleansUpSessionAndServiceHookWhenStopCaptureThrows() = runTest {
        val dispatcher = StandardTestDispatcher(testScheduler)
        val course = repo.createCourse("OS", "#2563EB", "")
        val pipeline = LecturePatchPipeline(
            repository = repo,
            settingsRepository = settingsRepo,
            aiPort = FakeAiCompletionPort(),
            oggCoalescer = { ByteArray(0) },
        )
        val engine = FakeLectureAudioEngine().apply {
            throwOnStop = IllegalStateException("AudioRecord release failed")
        }
        var stopHookCalls = 0
        val coordinator = LectureCaptureCoordinator(
            repository = repo,
            audioEngine = engine,
            pipeline = pipeline,
            lecturesRootDir = File(tempDir, "lectures"),
            outboxDrainScheduler = OutboxDrainScheduler { },
            serviceHook = object : CaptureServiceHook {
                override fun startForegroundCapture(courseName: String) = Unit
                override fun stopForegroundCapture() {
                    stopHookCalls++
                }
            },
            appScope = kotlinx.coroutines.CoroutineScope(kotlinx.coroutines.SupervisorJob() + dispatcher),
            ioDispatcher = dispatcher,
        )

        val lec1 = coordinator.startLecture(course.id, "Lecture 1")
        assertFailsWith<IllegalStateException> {
            coordinator.stopLecture(lec1.id)
        }

        assertNull(coordinator.activeLectureId())
        assertEquals(CaptureState.IDLE, coordinator.audioStatusFlow.value.captureState)
        assertEquals(1, stopHookCalls)

        engine.throwOnStop = null
        val lec2 = coordinator.startLecture(course.id, "Lecture 2")
        assertEquals(lec2.id, coordinator.activeLectureId())
        coordinator.stopLecture(lec2.id)
        advanceUntilIdle()
    }

    @Test
    fun concurrentTelemetryAndPendingCountUpdatesDoNotLoseStateUpdates() = runBlocking {
        val course = repo.createCourse("Networks", "#2563EB", "")
        val pipeline = LecturePatchPipeline(
            repository = repo,
            settingsRepository = settingsRepo,
            aiPort = FakeAiCompletionPort(),
            oggCoalescer = { ByteArray(0) },
        )
        val engine = FakeLectureAudioEngine()
        val coordinator = LectureCaptureCoordinator(
            repository = repo,
            audioEngine = engine,
            pipeline = pipeline,
            lecturesRootDir = File(tempDir, "lectures"),
            outboxDrainScheduler = OutboxDrainScheduler { },
            serviceHook = object : CaptureServiceHook {
                override fun startForegroundCapture(courseName: String) = Unit
                override fun stopForegroundCapture() = Unit
            },
            appScope = this,
            ioDispatcher = Dispatchers.Default,
        )

        val lecture = coordinator.startLecture(course.id, "Concurrency")
        coroutineScope {
            val telemetryJob = launch(Dispatchers.Default) {
                repeat(200) { idx ->
                    engine.emitTelemetry(
                        AudioTelemetry(
                            lectureId = lecture.id,
                            captureState = CaptureState.RECORDING,
                            elapsedMs = (idx + 1) * 100L,
                            rmsDb = -22f,
                            isSpeechActive = true,
                            isSilenced = false,
                        ),
                    )
                }
            }
            val silencedJob = launch(Dispatchers.Default) {
                repeat(100) { idx ->
                    engine.emitSilenced(idx % 2 == 0)
                }
                engine.emitSilenced(true)
            }
            val segmentJob = launch(Dispatchers.Default) {
                repeat(10) { seq ->
                    val chunkFile = File(engine.capturedOutputDir, "c_$seq.ogg").apply {
                        writeBytes("x".encodeToByteArray())
                    }
                    engine.emitSegment(
                        SegmentReadyEvent(lecture.id, seq.toLong(), chunkFile.absolutePath, seq * 1_000L, (seq + 1) * 1_000L, 0, 1L),
                    )
                }
            }
            telemetryJob.join()
            silencedJob.join()
            segmentJob.join()
        }
        delay(100L)
        assertEquals(0, repo.listPendingChunks(lecture.id).size)
        assertEquals(0, coordinator.audioStatusFlow.value.pendingChunks)
        coordinator.stopLecture(lecture.id)
    }

    @Test
    fun silenceConsolidationRetriesAfterCooldownFollowingTransientFailure() = runTest {
        val dispatcher = StandardTestDispatcher(testScheduler)
        val course = repo.createCourse("Math", "#2563EB", "")
        var nowMs = 10_000L
        var consolidateCalls = 0
        val ai = FakeAiCompletionPort(
            onAudio = { _, _, _ ->
                AiRawResponse(
                    rawContent = """{"verbatim_heard":"spoken","no_lecture_content":false,"ops":[{"op":"append_block","type":"paragraph","content_md":"Draft"}]}""",
                    model = "gemini-4-hydrogen-low",
                    latencyMs = 5L,
                )
            },
            onConsolidate = { _, draftsJson ->
                consolidateCalls++
                if (consolidateCalls == 1) {
                    throw IllegalStateException("Transient consolidator outage")
                }
                val id = Regex("\"id\":\"([^\"]+)\"").find(draftsJson)!!.groupValues[1]
                AiRawResponse(
                    rawContent = """{"ops":[{"op":"update_block","target_id":"$id","content_md":"Consolidated note","target_status":"stable"}]}""",
                    model = "gemini-4-hydrogen-medium",
                    latencyMs = 5L,
                )
            },
        )
        val pipeline = LecturePatchPipeline(
            repository = repo,
            settingsRepository = settingsRepo,
            aiPort = ai,
            oggCoalescer = { ByteArray(0) },
            clock = object : PipelineClock {
                override fun nowMs(): Long = nowMs
                override fun nanoTime(): Long = nowMs * 1_000_000L
                override suspend fun delayMs(ms: Long) = Unit
            },
            jitterSource = { 0.0 },
        )
        val engine = FakeLectureAudioEngine()
        val coordinator = LectureCaptureCoordinator(
            repository = repo,
            audioEngine = engine,
            pipeline = pipeline,
            lecturesRootDir = File(tempDir, "lectures"),
            outboxDrainScheduler = OutboxDrainScheduler { },
            serviceHook = object : CaptureServiceHook {
                override fun startForegroundCapture(courseName: String) = Unit
                override fun stopForegroundCapture() = Unit
            },
            appScope = kotlinx.coroutines.CoroutineScope(kotlinx.coroutines.SupervisorJob() + dispatcher),
            ioDispatcher = dispatcher,
            clock = { nowMs },
        )

        val lecture = coordinator.startLecture(course.id, "Lecture 1")
        for (seq in 0L..2L) {
            val f = File(engine.capturedOutputDir, "chunk_$seq.ogg").apply { writeBytes("c$seq".encodeToByteArray()) }
            engine.emitSegment(SegmentReadyEvent(lecture.id, seq, f.absolutePath, seq * 1_000L, (seq + 1) * 1_000L, 0, f.length()))
        }
        advanceUntilIdle()

        // First 5s silence triggers attempt #1 (fails)
        engine.emitTelemetry(AudioTelemetry(lecture.id, CaptureState.RECORDING, 10_000L, -50f, isSpeechActive = false, isSilenced = false))
        nowMs += 5_200L
        engine.emitTelemetry(AudioTelemetry(lecture.id, CaptureState.RECORDING, 15_200L, -50f, isSpeechActive = false, isSilenced = false))
        advanceUntilIdle()
        assertEquals(1, consolidateCalls)

        // Before 10s cooldown elapses, retry is suppressed
        nowMs += 4_800L
        engine.emitTelemetry(AudioTelemetry(lecture.id, CaptureState.RECORDING, 20_000L, -50f, isSpeechActive = false, isSilenced = false))
        advanceUntilIdle()
        assertEquals(1, consolidateCalls)

        // After >= 10s cooldown during continued silence, consolidation retries and succeeds
        nowMs += 5_500L
        engine.emitTelemetry(AudioTelemetry(lecture.id, CaptureState.RECORDING, 25_500L, -50f, isSpeechActive = false, isSilenced = false))
        advanceUntilIdle()
        assertEquals(2, consolidateCalls)
        assertTrue(repo.getLectureSnapshot(lecture.id).blocks.any { it.contentMd == "Consolidated note" })

        // Once consolidated in silence, does not repeat needlessly
        nowMs += 11_000L
        engine.emitTelemetry(AudioTelemetry(lecture.id, CaptureState.RECORDING, 36_500L, -50f, isSpeechActive = false, isSilenced = false))
        advanceUntilIdle()
        assertEquals(2, consolidateCalls)

        coordinator.stopLecture(lecture.id)
        advanceUntilIdle()
    }

    private class FakeLectureAudioEngine : LectureAudioEngine {
        var capturedOutputDir: File? = null
        private var lectureId: String = ""
        private var onSegment: ((SegmentReadyEvent) -> Unit)? = null
        private var onTelemetry: ((AudioTelemetry) -> Unit)? = null
        private var onSilenced: ((Boolean) -> Unit)? = null
        var trailingSegmentOnStop: ((String, File) -> SegmentReadyEvent)? = null
        var throwOnStop: Throwable? = null

        override fun startCapture(
            lectureId: String,
            outputDir: File,
            onSegmentReady: (SegmentReadyEvent) -> Unit,
            onTelemetry: (AudioTelemetry) -> Unit,
            onSilencedChanged: (Boolean) -> Unit,
        ) {
            this.lectureId = lectureId
            this.capturedOutputDir = outputDir
            this.onSegment = onSegmentReady
            this.onTelemetry = onTelemetry
            this.onSilenced = onSilencedChanged
        }

        fun emitSegment(event: SegmentReadyEvent) {
            onSegment?.invoke(event)
        }

        fun emitTelemetry(telemetry: AudioTelemetry) {
            onTelemetry?.invoke(telemetry)
        }

        fun emitSilenced(silenced: Boolean) {
            onSilenced?.invoke(silenced)
        }

        override suspend fun pauseCapture() = Unit
        override suspend fun resumeCapture() = Unit

        override suspend fun stopCapture(): MasterAudioSummary {
            throwOnStop?.let { throw it }
            val dir = capturedOutputDir!!
            trailingSegmentOnStop?.invoke(lectureId, dir)?.let { onSegment?.invoke(it) }
            val master = File(dir, "lecture_master.ogg").apply { writeBytes("master".encodeToByteArray()) }
            return MasterAudioSummary(
                lectureId = lectureId,
                masterFilePath = master.absolutePath,
                totalDurationMs = 22_000L,
                totalBytes = master.length(),
                segmentsEmitted = 4L,
            )
        }
    }
}
