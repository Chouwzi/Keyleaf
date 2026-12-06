package com.voicenote.app.worker

import com.voicenote.aipipeline.LecturePatchPipeline
import com.voicenote.aipipeline.PipelineClock
import com.voicenote.core.testutil.FakeAiCompletionPort
import com.voicenote.core.testutil.FakeSettingsRepository
import com.voicenote.core.testutil.InMemoryNotebookRepository
import com.voicenote.core.model.AiRawResponse
import com.voicenote.core.model.AppSettings
import com.voicenote.core.model.BlockStatus
import com.voicenote.core.model.BlockType
import com.voicenote.core.model.LectureStatus
import com.voicenote.core.model.SanitizedBlockMutation
import kotlinx.coroutines.test.runTest
import java.io.File
import java.nio.file.Files
import kotlin.test.AfterTest
import kotlin.test.BeforeTest
import kotlin.test.Test
import kotlin.test.assertEquals

class OutboxDrainCoordinatorTest {

    private lateinit var tempDir: File
    private lateinit var repo: InMemoryNotebookRepository
    private lateinit var settingsRepo: FakeSettingsRepository

    @BeforeTest
    fun setUp() {
        tempDir = Files.createTempDirectory("outbox-coord-test").toFile()
        repo = InMemoryNotebookRepository()
        settingsRepo = FakeSettingsRepository(AppSettings())
    }

    @AfterTest
    fun tearDown() {
        tempDir.deleteRecursively()
    }

    @Test
    fun drainsPendingLecturesSkipsActiveCaptureAndFinalizesCompletedDrafts() = runTest {
        val course = repo.createCourse("Algorithms", "#2563EB", "BST")
        val completedWithPending = repo.createLecture(course.id, "Lecture 1", File(tempDir, "m1.ogg").absolutePath)
        val activeCapture = repo.createLecture(course.id, "Lecture 2", File(tempDir, "m2.ogg").absolutePath)
        val completedDraftOnly = repo.createLecture(course.id, "Lecture 3", File(tempDir, "m3.ogg").absolutePath)

        repo.updateLectureStatus(completedWithPending.id, LectureStatus.COMPLETED, 10_000L)
        repo.updateLectureStatus(completedDraftOnly.id, LectureStatus.COMPLETED, 8_000L)

        val f1 = File(tempDir, "c1.ogg").apply { writeBytes("audio-1".encodeToByteArray()) }
        val f2 = File(tempDir, "c2.ogg").apply { writeBytes("audio-2".encodeToByteArray()) }
        repo.enqueueAudioChunk(completedWithPending.id, 0L, f1.absolutePath, 0L, 5_000L, 0)
        repo.enqueueAudioChunk(activeCapture.id, 0L, f2.absolutePath, 0L, 5_000L, 0)

        repo.commitLivePatchBatch(
            completedDraftOnly.id,
            listOf(
                SanitizedBlockMutation.AppendBlock(
                    type = BlockType.PARAGRAPH,
                    contentMd = "Draft note",
                    audioStartMs = 0L,
                    audioEndMs = 2_000L,
                    targetStatus = BlockStatus.DRAFT,
                ),
            ),
            "Draft note",
        )

        val consolidatedLectureIds = mutableListOf<String>()
        val ai = FakeAiCompletionPort(
            onAudio = { _, _, _ ->
                AiRawResponse(
                    rawContent = """{"verbatim_heard":"ok","no_lecture_content":false,"ops":[{"op":"append_block","type":"paragraph","content_md":"Note"}]}""",
                    model = "gemini-4-hydrogen-low",
                    latencyMs = 10L,
                )
            },
            onConsolidate = { _, draftsJson ->
                val id = Regex("\"id\":\"([^\"]+)\"").find(draftsJson)!!.groupValues[1]
                consolidatedLectureIds.add(id)
                AiRawResponse(
                    rawContent = """{"ops":[{"op":"update_block","target_id":"$id","content_md":"Clean","target_status":"stable"}]}""",
                    model = "gemini-4-hydrogen-medium",
                    latencyMs = 10L,
                )
            },
        )
        val pipeline = LecturePatchPipeline(
            repository = repo,
            settingsRepository = settingsRepo,
            aiPort = ai,
            oggCoalescer = { ByteArray(0) },
            clock = NoDelayClock,
            jitterSource = { 0.0 },
        )

        val coordinator = OutboxDrainCoordinator(
            repository = repo,
            pipeline = pipeline,
            isActivelyCapturing = { it == activeCapture.id },
        )

        val outcome = coordinator.drainAllPending()
        assertEquals(DrainOutcome.SUCCESS, outcome)
        assertEquals(0, repo.listPendingChunks(completedWithPending.id).size)
        assertEquals(1, repo.listPendingChunks(activeCapture.id).size)
        assertEquals(2, consolidatedLectureIds.size)
        assertEquals(BlockStatus.STABLE, repo.getLectureSnapshot(completedDraftOnly.id).blocks.single().status)
    }

    @Test
    fun returnsRetryWhenPendingChunksRemainAfterTransientPipelineFailure() = runTest {
        val course = repo.createCourse("Compilers", "#2563EB", "")
        val lecture = repo.createLecture(course.id, "Lecture 1", File(tempDir, "m.ogg").absolutePath)
        val f1 = File(tempDir, "c1.ogg").apply { writeBytes("audio".encodeToByteArray()) }
        repo.enqueueAudioChunk(lecture.id, 0L, f1.absolutePath, 0L, 5_000L, 0)

        val failingSettingsRepo = object : com.voicenote.core.port.SettingsRepository {
            override fun observeSettings() = settingsRepo.observeSettings()
            override suspend fun getSettings(): AppSettings = throw IllegalStateException("transient read error")
            override suspend fun saveSettings(settings: AppSettings) = Unit
        }
        val pipeline = LecturePatchPipeline(
            repository = repo,
            settingsRepository = failingSettingsRepo,
            aiPort = FakeAiCompletionPort(),
            oggCoalescer = { ByteArray(0) },
            clock = NoDelayClock,
            jitterSource = { 0.0 },
        )

        val outcome = OutboxDrainCoordinator(repo, pipeline) { false }.drainAllPending()
        assertEquals(DrainOutcome.RETRY, outcome)
        assertEquals(1, repo.listPendingChunks(lecture.id).size)
    }

    @Test
    fun returnsRetryWhenCompletedLectureHasZeroPendingChunksButDraftConsolidationFails() = runTest {
        val course = repo.createCourse("Compilers", "#2563EB", "")
        val lecture = repo.createLecture(course.id, "Lecture 1", File(tempDir, "m.ogg").absolutePath)
        repo.updateLectureStatus(lecture.id, LectureStatus.COMPLETED, 5_000L)
        repo.commitLivePatchBatch(
            lecture.id,
            listOf(
                SanitizedBlockMutation.AppendBlock(
                    type = BlockType.PARAGRAPH,
                    contentMd = "Unconsolidated draft",
                    audioStartMs = 0L,
                    audioEndMs = 2_000L,
                    targetStatus = BlockStatus.DRAFT,
                ),
            ),
            "Unconsolidated draft",
        )

        var shouldFail = true
        val ai = FakeAiCompletionPort(
            onConsolidate = { _, draftsJson ->
                if (shouldFail) throw IllegalStateException("Server busy")
                val id = Regex("\"id\":\"([^\"]+)\"").find(draftsJson)!!.groupValues[1]
                AiRawResponse(
                    rawContent = """{"ops":[{"op":"update_block","target_id":"$id","content_md":"Clean note","target_status":"stable"}]}""",
                    model = "gemini-4-hydrogen-medium",
                    latencyMs = 10L,
                )
            },
        )
        val pipeline = LecturePatchPipeline(
            repository = repo,
            settingsRepository = settingsRepo,
            aiPort = ai,
            oggCoalescer = { ByteArray(0) },
            clock = NoDelayClock,
            jitterSource = { 0.0 },
        )

        val coordinator = OutboxDrainCoordinator(repo, pipeline) { false }
        assertEquals(DrainOutcome.RETRY, coordinator.drainAllPending())
        assertEquals(BlockStatus.DRAFT, repo.getLectureSnapshot(lecture.id).blocks.single().status)

        shouldFail = false
        assertEquals(DrainOutcome.SUCCESS, coordinator.drainAllPending())
        assertEquals(BlockStatus.STABLE, repo.getLectureSnapshot(lecture.id).blocks.single().status)
    }

    private object NoDelayClock : PipelineClock {
        override fun nowMs(): Long = 1_000L
        override fun nanoTime(): Long = 1_000_000L
        override suspend fun delayMs(ms: Long) = Unit
    }
}
