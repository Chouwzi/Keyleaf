package com.voicenote.aipipeline

import com.voicenote.core.model.AiRawResponse
import com.voicenote.core.model.AppSettings
import com.voicenote.core.model.BlockDelta
import com.voicenote.core.model.BlockStatus
import com.voicenote.core.model.BlockType
import com.voicenote.core.model.CasCommitResult
import com.voicenote.core.model.CasCommitStatus
import com.voicenote.core.model.ChunkOutboxItem
import com.voicenote.core.model.ChunkStatus
import com.voicenote.core.model.Course
import com.voicenote.core.model.EndpointHealth
import com.voicenote.core.model.Lecture
import com.voicenote.core.model.LectureSnapshot
import com.voicenote.core.model.LectureStatus
import com.voicenote.core.model.NoteBlock
import com.voicenote.core.model.PatchCommitResult
import com.voicenote.core.model.SanitizedBlockMutation
import com.voicenote.core.model.SearchHit
import com.voicenote.core.port.AiCompletionPort
import com.voicenote.core.port.NotebookRepository
import com.voicenote.core.port.SettingsRepository
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.take
import kotlinx.coroutines.flow.toList
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.runTest
import java.io.File
import java.nio.file.Files
import kotlin.test.AfterTest
import kotlin.test.BeforeTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

class LecturePatchPipelineTest {
    private lateinit var tempDir: File
    private lateinit var repo: InMemoryNotebookRepository
    private lateinit var settingsRepo: FakeSettingsRepository
    private lateinit var fakeClock: FakePipelineClock

    @BeforeTest
    fun setUp() {
        tempDir = Files.createTempDirectory("pipeline-test").toFile()
        repo = InMemoryNotebookRepository()
        settingsRepo = FakeSettingsRepository(AppSettings())
        fakeClock = FakePipelineClock()
    }

    @AfterTest
    fun tearDown() {
        tempDir.deleteRecursively()
    }

    @Test
    fun drainsOutboxInStrictFifoOrderAndBypassesCoalescerFor4OrFewerChunks() = runTest {
        val course = repo.createCourse("Algorithms", "#2563EB", "BST, AVL")
        val lecture = repo.createLecture(course.id, "Lecture 1", File(tempDir, "master.ogg").absolutePath)

        val chunkFiles = (0L..2L).map { seq ->
            File(tempDir, "chunk_$seq.ogg").apply { writeBytes("ogg-$seq".encodeToByteArray()) }
        }
        chunkFiles.forEachIndexed { idx, file ->
            repo.enqueueAudioChunk(lecture.id, idx.toLong(), file.absolutePath, idx * 5000L, (idx + 1) * 5000L, 0)
        }

        val seenAudioPayloads = mutableListOf<String>()
        var coalescerCalls = 0
        val ai = FakeAiPort(
            onAudio = { _, _, audio ->
                val text = audio.decodeToString()
                seenAudioPayloads.add(text)
                AiRawResponse(
                    rawContent = """{"verbatim_heard":"heard $text","no_lecture_content":false,"ops":[{"op":"append_block","type":"paragraph","content_md":"Note for $text"}]}""",
                    model = "gemini-4-hydrogen-low",
                    latencyMs = 15L,
                )
            }
        )

        val pipeline = LecturePatchPipeline(
            repository = repo,
            settingsRepository = settingsRepo,
            aiPort = ai,
            oggCoalescer = { coalescerCalls++; ByteArray(0) },
            clock = fakeClock,
            jitterSource = { 0.0 },
        )

        val result = pipeline.drainOutboxOnce(lecture.id)
        assertEquals(3, result.processedChunks)
        assertEquals(3, result.ackedChunkIds.size)
        assertEquals(0, coalescerCalls)
        assertEquals(listOf("ogg-0", "ogg-1", "ogg-2"), seenAudioPayloads)
        assertEquals(0, repo.listPendingChunks(lecture.id).size)
        assertEquals(3, repo.getLectureSnapshot(lecture.id).blocks.size)
        assertEquals(SyncState.IDLE, pipeline.syncState.value)
    }

    @Test
    fun coalescesMoreThan4PendingChunksUpTo30sAndRespectsSeqGaps() = runTest {
        val course = repo.createCourse("OS", "#2563EB", "")
        val lecture = repo.createLecture(course.id, "Lecture 2", File(tempDir, "master.ogg").absolutePath)

        // Chunks seq 0..4 (each 6s = 30s contiguous), gap at seq 5, chunk seq 6 (6s)
        // Total = 6 pending chunks (> 4)
        for (seq in 0L..4L) {
            val f = File(tempDir, "chunk_$seq.ogg").apply { writeBytes("c$seq".encodeToByteArray()) }
            repo.enqueueAudioChunk(lecture.id, seq, f.absolutePath, seq * 6000L, (seq + 1) * 6000L, 0)
        }
        val f6 = File(tempDir, "chunk_6.ogg").apply { writeBytes("c6".encodeToByteArray()) }
        repo.enqueueAudioChunk(lecture.id, 6L, f6.absolutePath, 40_000L, 46_000L, 0)

        val coalescedBatches = mutableListOf<List<String>>()
        val audioCalls = mutableListOf<String>()
        val ai = FakeAiPort(
            onAudio = { _, _, bytes ->
                val tag = bytes.decodeToString()
                audioCalls.add(tag)
                AiRawResponse(
                    rawContent = """{"verbatim_heard":"$tag","no_lecture_content":false,"ops":[{"op":"append_block","type":"paragraph","content_md":"$tag"}]}""",
                    model = "gemini-4-hydrogen-low",
                    latencyMs = 10L,
                )
            }
        )

        val pipeline = LecturePatchPipeline(
            repository = repo,
            settingsRepository = settingsRepo,
            aiPort = ai,
            oggCoalescer = { files ->
                coalescedBatches.add(files.map { it.name })
                ("COALESCED:" + files.joinToString("+") { it.name }).encodeToByteArray()
            },
            clock = fakeClock,
            jitterSource = { 0.0 },
        )

        val result = pipeline.drainOutboxOnce(lecture.id)
        assertEquals(6, result.processedChunks)
        assertEquals(listOf(listOf("chunk_0.ogg", "chunk_1.ogg", "chunk_2.ogg", "chunk_3.ogg", "chunk_4.ogg")), coalescedBatches)
        assertEquals(listOf("COALESCED:chunk_0.ogg+chunk_1.ogg+chunk_2.ogg+chunk_3.ogg+chunk_4.ogg", "c6"), audioCalls)
        assertEquals(0, repo.listPendingChunks(lecture.id).size)
    }

    @OptIn(ExperimentalCoroutinesApi::class)
    @Test
    fun retriesThreeTimesWith1s2s4sJitteredBackoffInsertsAudioBookmarkAndContinuesToNextSeq() = runTest {
        val course = repo.createCourse("Networks", "#2563EB", "")
        val lecture = repo.createLecture(course.id, "Lecture 3", File(tempDir, "master.ogg").absolutePath)

        val f0 = File(tempDir, "chunk_0.ogg").apply { writeBytes("bad-0".encodeToByteArray()) }
        val f1 = File(tempDir, "chunk_1.ogg").apply { writeBytes("good-1".encodeToByteArray()) }
        repo.enqueueAudioChunk(lecture.id, 0L, f0.absolutePath, 14_000L, 20_000L, 0)
        repo.enqueueAudioChunk(lecture.id, 1L, f1.absolutePath, 20_000L, 25_000L, 0)

        var seq0Calls = 0
        val ai = FakeAiPort(
            onAudio = { _, _, bytes ->
                val payload = bytes.decodeToString()
                if (payload == "bad-0") {
                    seq0Calls++
                    throw IllegalStateException("upstream error")
                }
                AiRawResponse(
                    rawContent = """{"verbatim_heard":"next chunk ok","no_lecture_content":false,"ops":[{"op":"append_block","type":"paragraph","content_md":"Recovered note"}]}""",
                    model = "gemini-4-hydrogen-low",
                    latencyMs = 10L,
                )
            }
        )

        val collectedEvents = mutableListOf<PipelineEvent>()
        val pipeline = LecturePatchPipeline(
            repository = repo,
            settingsRepository = settingsRepo,
            aiPort = ai,
            oggCoalescer = { ByteArray(0) },
            clock = fakeClock,
            jitterSource = { 0.10 }, // +10% deterministic jitter
        )
        val collectorJob = launch(start = CoroutineStart.UNDISPATCHED) {
            pipeline.events.collect { collectedEvents.add(it) }
        }

        val drain = pipeline.drainOutboxOnce(lecture.id)
        advanceUntilIdle()
        collectorJob.cancel()

        assertEquals(4, seq0Calls, "Initial attempt + 3 retries = 4 calls")
        assertEquals(listOf(1_100L, 2_200L, 4_400L), fakeClock.recordedDelaysMs)
        assertEquals(1, drain.bookmarkedChunkIds.size)
        assertEquals(1, drain.ackedChunkIds.size)

        val blocks = repo.getLectureSnapshot(lecture.id).blocks
        assertEquals(2, blocks.size)
        val bookmark = blocks[0]
        assertEquals(BlockType.AUDIO_BOOKMARK, bookmark.type)
        assertEquals(BlockStatus.STABLE, bookmark.status)
        assertEquals("Audio saved — tap to listen", bookmark.contentMd)
        assertEquals(14_000L, bookmark.audioStartMs)
        assertEquals(20_000L, bookmark.audioEndMs)

        assertEquals("Recovered note", blocks[1].contentMd)
        assertTrue(collectedEvents.any { it is PipelineEvent.ChunkBookmarked })
    }

    @Test
    fun idleConsolidatorTriggersOnlyAt5sSilenceAnd3DraftsAndAbortsCleanlyOnCasConflict() = runTest {
        val course = repo.createCourse("Compilers", "#2563EB", "")
        val lecture = repo.createLecture(course.id, "Lecture 4", File(tempDir, "master.ogg").absolutePath)

        repo.commitLivePatchBatch(
            lecture.id,
            listOf(
                SanitizedBlockMutation.AppendBlock(type = BlockType.PARAGRAPH, contentMd = "Draft 1", audioStartMs = 0L, audioEndMs = 1000L),
                SanitizedBlockMutation.AppendBlock(type = BlockType.PARAGRAPH, contentMd = "Draft 2", audioStartMs = 1000L, audioEndMs = 2000L),
            ),
            "d1 d2",
        )

        var consolidateCalls = 0
        val ai = FakeAiPort(
            onConsolidate = { _, draftsJson ->
                consolidateCalls++
                // Extract first block id dynamically from draftsJson
                val idMatch = Regex("\"id\":\"([^\"]+)\"").findAll(draftsJson).map { it.groupValues[1] }.toList()
                val firstId = idMatch.first()
                AiRawResponse(
                    rawContent = """{"ops":[{"op":"update_block","target_id":"$firstId","content_md":"Clean Draft 1","target_status":"stable"}]}""",
                    model = "gemini-4-hydrogen-medium",
                    latencyMs = 50L,
                )
            }
        )

        val pipeline = LecturePatchPipeline(
            repository = repo,
            settingsRepository = settingsRepo,
            aiPort = ai,
            oggCoalescer = { ByteArray(0) },
            clock = fakeClock,
            jitterSource = { 0.0 },
        )

        // < 3 drafts -> does not run even at 6000ms
        assertFalse(pipeline.onSilenceDetected(lecture.id, 6_000L).committed)
        assertEquals(0, consolidateCalls)

        // Add 3rd draft
        repo.commitLivePatchBatch(
            lecture.id,
            listOf(
                SanitizedBlockMutation.AppendBlock(type = BlockType.PARAGRAPH, contentMd = "Draft 3", audioStartMs = 2000L, audioEndMs = 3000L),
            ),
            "d3",
        )

        // < 5000ms silence -> does not run
        assertFalse(pipeline.onSilenceDetected(lecture.id, 4_999L).committed)
        assertEquals(0, consolidateCalls)

        // >= 5000ms & >= 3 drafts -> runs & commits CAS
        val res = pipeline.onSilenceDetected(lecture.id, 5_000L)
        assertTrue(res.committed)
        assertEquals(CasCommitStatus.COMMITTED, res.status)
        assertEquals(1, consolidateCalls)

        // Simulate concurrent user edit conflict during consolidation
        val conflictingAi = FakeAiPort(
            onConsolidate = { _, draftsJson ->
                val id = Regex("\"id\":\"([^\"]+)\"").findAll(draftsJson).map { it.groupValues[1] }.first()
                // Concurrent user edit bumps block revision before CAS commit!
                repo.applyUserEdit(lecture.id, id, null, "User concurrent edit", null)
                AiRawResponse(
                    rawContent = """{"ops":[{"op":"update_block","target_id":"$id","content_md":"Stale consolidation","target_status":"stable"}]}""",
                    model = "gemini-4-hydrogen-medium",
                    latencyMs = 50L,
                )
            }
        )
        // Ensure 3 drafts exist again
        repo.commitLivePatchBatch(
            lecture.id,
            listOf(
                SanitizedBlockMutation.AppendBlock(type = BlockType.PARAGRAPH, contentMd = "Draft 4", audioStartMs = 3000L, audioEndMs = 4000L),
            ),
            "d4",
        )
        val conflictPipeline = LecturePatchPipeline(
            repository = repo,
            settingsRepository = settingsRepo,
            aiPort = conflictingAi,
            oggCoalescer = { ByteArray(0) },
            clock = fakeClock,
            jitterSource = { 0.0 },
        )
        val conflictRes = conflictPipeline.onSilenceDetected(lecture.id, 5_500L)
        assertFalse(conflictRes.committed)
        assertEquals(CasCommitStatus.ABORTED_CONFLICT, conflictRes.status)
        assertTrue(
            repo.getLectureSnapshot(lecture.id).blocks.any { it.contentMd == "User concurrent edit" },
            "User concurrent edit must remain intact on CAS abort"
        )
    }

    @Test
    fun finalizeLectureDrainsPendingChunksBeforeConsolidatingRemainingDrafts() = runTest {
        val course = repo.createCourse("Math", "#2563EB", "")
        val lecture = repo.createLecture(course.id, "Lecture 5", File(tempDir, "master.ogg").absolutePath)

        val f0 = File(tempDir, "chunk_0.ogg").apply { writeBytes("final-0".encodeToByteArray()) }
        repo.enqueueAudioChunk(lecture.id, 0L, f0.absolutePath, 0L, 4000L, 0)

        val callOrder = mutableListOf<String>()
        val ai = FakeAiPort(
            onAudio = { _, _, _ ->
                callOrder.add("audio")
                AiRawResponse(
                    rawContent = """{"verbatim_heard":"final sentence","no_lecture_content":false,"ops":[{"op":"append_block","type":"paragraph","content_md":"Final draft"}]}""",
                    model = "gemini-4-hydrogen-low",
                    latencyMs = 10L,
                )
            },
            onConsolidate = { _, draftsJson ->
                callOrder.add("consolidate")
                val id = Regex("\"id\":\"([^\"]+)\"").find(draftsJson)!!.groupValues[1]
                AiRawResponse(
                    rawContent = """{"ops":[{"op":"update_block","target_id":"$id","content_md":"Final clean note","target_status":"stable"}]}""",
                    model = "gemini-4-hydrogen-medium",
                    latencyMs = 20L,
                )
            }
        )

        val pipeline = LecturePatchPipeline(
            repository = repo,
            settingsRepository = settingsRepo,
            aiPort = ai,
            oggCoalescer = { ByteArray(0) },
            clock = fakeClock,
            jitterSource = { 0.0 },
        )

        val res = pipeline.finalizeLecture(lecture.id)
        assertEquals(listOf("audio", "consolidate"), callOrder)
        assertTrue(res.committed)
        assertEquals("Final clean note", repo.getLectureSnapshot(lecture.id).blocks.single().contentMd)
    }

    @OptIn(ExperimentalCoroutinesApi::class)
    @Test
    fun mixedRetryCountCoalescedBatchFailureTransitionsAllChunksToBookmarked() = runTest {
        val course = repo.createCourse("Systems", "#2563EB", "")
        val lecture = repo.createLecture(course.id, "Lecture 6", File(tempDir, "master.ogg").absolutePath)

        val f0 = File(tempDir, "chunk_0.ogg").apply { writeBytes("c0".encodeToByteArray()) }
        repo.enqueueAudioChunk(lecture.id, 0L, f0.absolutePath, 0L, 6_000L, 0)
        val chunk0Id = repo.listPendingChunks(lecture.id).single().id
        assertEquals(1, repo.recordChunkFailure(chunk0Id, "prior transient error 1"))
        assertEquals(2, repo.recordChunkFailure(chunk0Id, "prior transient error 2"))

        for (seq in 1L..4L) {
            val f = File(tempDir, "chunk_$seq.ogg").apply { writeBytes("c$seq".encodeToByteArray()) }
            repo.enqueueAudioChunk(lecture.id, seq, f.absolutePath, seq * 6_000L, (seq + 1L) * 6_000L, 0)
        }

        val ai = FakeAiPort(
            onAudio = { _, _, _ -> throw IllegalStateException("upstream error") },
        )

        val pipeline = LecturePatchPipeline(
            repository = repo,
            settingsRepository = settingsRepo,
            aiPort = ai,
            oggCoalescer = { "COALESCED".encodeToByteArray() },
            clock = fakeClock,
            jitterSource = { 0.0 },
        )

        val drain = pipeline.drainOutboxOnce(lecture.id)
        assertEquals(5, drain.bookmarkedChunkIds.size)
        assertEquals(0, drain.skippedOrDeferredCount)
        assertTrue(
            repo.listPendingChunks(lecture.id).isEmpty(),
            "All chunks in failed mixed-retryCount batch must reach BOOKMARKED and leave 0 pending chunks",
        )

        // Simulate app/worker restart with fresh in-memory state
        val restartedPipeline = LecturePatchPipeline(
            repository = repo,
            settingsRepository = settingsRepo,
            aiPort = ai,
            oggCoalescer = { "COALESCED".encodeToByteArray() },
            clock = fakeClock,
            jitterSource = { 0.0 },
        )
        val restartedDrain = restartedPipeline.drainOutboxOnce(lecture.id)
        assertEquals(0, restartedDrain.processedChunks)
        assertEquals(0, restartedDrain.bookmarkedChunkIds.size)
    }

    @Test
    fun cancellationDuringCommitAckSequenceStillCompletesMarkChunksAckedAndUpdatesSyncState() = runTest {
        val course = repo.createCourse("Systems", "#2563EB", "")
        val lecture = repo.createLecture(course.id, "Lecture 7", File(tempDir, "master.ogg").absolutePath)
        val f0 = File(tempDir, "chunk_0.ogg").apply { writeBytes("c0".encodeToByteArray()) }
        repo.enqueueAudioChunk(lecture.id, 0L, f0.absolutePath, 0L, 5_000L, 0)

        val ackStarted = CompletableDeferred<Unit>()
        val releaseAck = CompletableDeferred<Unit>()
        val suspendingRepo = object : NotebookRepository by repo {
            override suspend fun markChunksAcked(chunkIds: List<String>) {
                ackStarted.complete(Unit)
                releaseAck.await()
                repo.markChunksAcked(chunkIds)
            }
        }
        val ai = FakeAiPort(
            onAudio = { _, _, _ ->
                AiRawResponse(
                    rawContent = """{"verbatim_heard":"hello","no_lecture_content":false,"ops":[{"op":"append_block","type":"paragraph","content_md":"Committed block"}]}""",
                    model = "gemini-4-hydrogen-low",
                    latencyMs = 10L,
                )
            },
        )
        val pipeline = LecturePatchPipeline(
            repository = suspendingRepo,
            settingsRepository = settingsRepo,
            aiPort = ai,
            oggCoalescer = { ByteArray(0) },
            clock = fakeClock,
            jitterSource = { 0.0 },
        )

        val drainJob = launch {
            pipeline.drainOutboxOnce(lecture.id)
        }
        ackStarted.await()
        // Cancel drainJob while markChunksAcked is suspended after commitLivePatchBatch
        drainJob.cancel()
        releaseAck.complete(Unit)
        drainJob.join()

        assertEquals(1, repo.getLectureSnapshot(lecture.id).blocks.size)
        assertEquals(0, repo.listPendingChunks(lecture.id).size)
        assertEquals(SyncState.IDLE, pipeline.syncState.value)
    }

    @OptIn(ExperimentalCoroutinesApi::class)
    @Test
    fun mixedRetryCountCoalescedBatchBoundsRetriesEmitsSingleBookmarkAndSplitsOver30sBoundary() = runTest {
        val course = repo.createCourse("Algorithms", "#2563EB", "")
        val lecture = repo.createLecture(course.id, "Lecture 8", File(tempDir, "master.ogg").absolutePath)

        // 6 chunks x 6s = 36s -> first batch coalesces seq 0..4 (30s), seq 5 waits separately
        val f0 = File(tempDir, "chunk_0.ogg").apply { writeBytes("c0".encodeToByteArray()) }
        repo.enqueueAudioChunk(lecture.id, 0L, f0.absolutePath, 0L, 6_000L, 0)
        val c0Id = repo.listPendingChunks(lecture.id).single().id
        assertEquals(1, repo.recordChunkFailure(c0Id, "err1"))
        assertEquals(2, repo.recordChunkFailure(c0Id, "err2"))

        for (seq in 1L..5L) {
            val f = File(tempDir, "chunk_$seq.ogg").apply { writeBytes("c$seq".encodeToByteArray()) }
            repo.enqueueAudioChunk(lecture.id, seq, f.absolutePath, seq * 6_000L, (seq + 1L) * 6_000L, 0)
        }

        var batch1Calls = 0
        val ai = FakeAiPort(
            onAudio = { _, _, bytes ->
                val tag = bytes.decodeToString()
                if (tag.startsWith("COAL5:")) {
                    batch1Calls++
                    throw IllegalStateException("fail coalesced batch")
                }
                AiRawResponse(
                    rawContent = """{"verbatim_heard":"seq 5 ok","no_lecture_content":false,"ops":[{"op":"append_block","type":"paragraph","content_md":"Seq 5 note"}]}""",
                    model = "gemini-4-hydrogen-low",
                    latencyMs = 10L,
                )
            }
        )

        val pipeline = LecturePatchPipeline(
            repository = repo,
            settingsRepository = settingsRepo,
            aiPort = ai,
            oggCoalescer = { files -> "COAL${files.size}:${files.joinToString("+") { it.name }}".encodeToByteArray() },
            clock = fakeClock,
            jitterSource = { 0.0 },
        )

        val drain = pipeline.drainOutboxOnce(lecture.id)
        // max(retryCount) = 2 -> initial attempt (idx 2) + 1 retry (idx 3) = 2 AI calls total
        assertEquals(2, batch1Calls)
        assertEquals(5, drain.bookmarkedChunkIds.size)
        assertEquals(listOf("chunk_5.ogg").size, drain.ackedChunkIds.size)

        val blocks = repo.getLectureSnapshot(lecture.id).blocks
        val bookmarks = blocks.filter { it.type == BlockType.AUDIO_BOOKMARK }
        assertEquals(1, bookmarks.size)
        assertEquals(0L, bookmarks.single().audioStartMs)
        assertEquals(30_000L, bookmarks.single().audioEndMs)
        assertTrue(blocks.any { it.contentMd == "Seq 5 note" })
    }

    @Test
    fun finalizeLectureAbortsCleanlyWithoutCrashWhenLectureIsDeletedMidFlight() = runTest {
        val course = repo.createCourse("OS", "#2563EB", "")
        val lecture = repo.createLecture(course.id, "To Delete", File(tempDir, "master.ogg").absolutePath)
        val f0 = File(tempDir, "chunk_del.ogg").apply { writeBytes("c0".encodeToByteArray()) }
        repo.enqueueAudioChunk(lecture.id, 0L, f0.absolutePath, 0L, 5_000L, 0)

        val aiStarted = CompletableDeferred<Unit>()
        val allowAiFinish = CompletableDeferred<Unit>()
        val ai = FakeAiPort(
            onAudio = { _, _, _ ->
                aiStarted.complete(Unit)
                allowAiFinish.await()
                AiRawResponse(
                    rawContent = """{"verbatim_heard":"late","no_lecture_content":false,"ops":[{"op":"append_block","type":"paragraph","content_md":"Late block"}]}""",
                    model = "gemini-4-hydrogen-low",
                    latencyMs = 10L,
                )
            }
        )
        val pipeline = LecturePatchPipeline(
            repository = repo,
            settingsRepository = settingsRepo,
            aiPort = ai,
            oggCoalescer = { ByteArray(0) },
            clock = fakeClock,
            jitterSource = { 0.0 },
        )

        val finalizeJob = launch {
            val res = pipeline.finalizeLecture(lecture.id)
            assertFalse(res.committed)
        }
        aiStarted.await()
        repo.deleteLecture(lecture.id)
        allowAiFinish.complete(Unit)
        finalizeJob.join()

        assertTrue(repo.listLectures(course.id).isEmpty())
        assertEquals(SyncState.IDLE, pipeline.syncState.value)
    }

    private class FakeSettingsRepository(initial: AppSettings) : SettingsRepository {
        private val flow = MutableStateFlow(initial)
        override fun observeSettings(): Flow<AppSettings> = flow
        override suspend fun getSettings(): AppSettings = flow.value
        override suspend fun saveSettings(settings: AppSettings) {
            flow.value = settings
        }
    }

    private class FakePipelineClock : PipelineClock {
        private var now = 1_000_000L
        val recordedDelaysMs = mutableListOf<Long>()
        override fun nowMs(): Long = now
        override fun nanoTime(): Long = now * 1_000_000L
        override suspend fun delayMs(ms: Long) {
            recordedDelaysMs.add(ms)
            now += ms
        }
    }

    private class FakeAiPort(
        private val onAudio: suspend (String, String, ByteArray) -> AiRawResponse = { _, _, _ ->
            AiRawResponse("""{"verbatim_heard":"","no_lecture_content":true,"ops":[]}""", "m", 1L)
        },
        private val onConsolidate: suspend (String, String) -> AiRawResponse = { _, _ ->
            AiRawResponse("""{"ops":[]}""", "m", 1L)
        },
    ) : AiCompletionPort {
        override suspend fun completeAudioChunk(
            settings: AppSettings,
            systemPrompt: String,
            userContext: String,
            audioOggBytes: ByteArray,
        ): AiRawResponse = onAudio(systemPrompt, userContext, audioOggBytes)

        override suspend fun consolidateDrafts(
            settings: AppSettings,
            systemPrompt: String,
            draftsJson: String,
        ): AiRawResponse = onConsolidate(systemPrompt, draftsJson)

        override suspend fun testConnection(settings: AppSettings): EndpointHealth =
            EndpointHealth(ok = true, latencyMs = 1L, model = settings.liveModel)
    }

    class InMemoryNotebookRepository : NotebookRepository {
        private val courses = linkedMapOf<String, Course>()
        private val lectures = linkedMapOf<String, Lecture>()
        private val blocksByLecture = linkedMapOf<String, MutableList<NoteBlock>>()
        private val revisionsByLecture = linkedMapOf<String, Long>()
        private val outboxByLecture = linkedMapOf<String, MutableList<ChunkOutboxItem>>()
        private var nextId = 1

        override suspend fun createCourse(title: String, colorHex: String, glossaryHint: String): Course {
            val id = "course-${nextId++}"
            val course = Course(id, title, colorHex, glossaryHint, 1L, 1L)
            courses[id] = course
            return course
        }

        override suspend fun updateCourse(course: Course) { courses[course.id] = course }
        override suspend fun deleteCourse(courseId: String) { courses.remove(courseId) }
        override suspend fun listCourses(): List<Course> = courses.values.toList()

        override suspend fun createLecture(courseId: String, title: String, audioPath: String): Lecture {
            val id = "lec-${nextId++}"
            val lecture = Lecture(id, courseId, title, 1L, null, 0L, audioPath, LectureStatus.RECORDING)
            lectures[id] = lecture
            blocksByLecture[id] = mutableListOf()
            revisionsByLecture[id] = 0L
            outboxByLecture[id] = mutableListOf()
            return lecture
        }

        override suspend fun updateLectureStatus(lectureId: String, status: LectureStatus, durationMs: Long) {
            val l = lectures[lectureId] ?: return
            lectures[lectureId] = l.copy(status = status, durationMs = durationMs)
        }

        override suspend fun deleteLecture(lectureId: String) { lectures.remove(lectureId) }
        override suspend fun listLectures(courseId: String): List<Lecture> =
            lectures.values.filter { it.courseId == courseId }

        override suspend fun getLectureSnapshot(lectureId: String): LectureSnapshot {
            val lecture = lectures.getValue(lectureId)
            val active = blocksByLecture.getValue(lectureId)
                .filter { it.status != BlockStatus.RETRACTED }
                .sortedBy { it.sortKey }
            val pending = listPendingChunks(lectureId).size
            return LectureSnapshot(lecture, active, revisionsByLecture.getValue(lectureId), pending)
        }

        override suspend fun enqueueAudioChunk(
            lectureId: String,
            seq: Long,
            filePath: String,
            startMs: Long,
            endMs: Long,
            overlapMs: Int,
        ) {
            outboxByLecture.getValue(lectureId).add(
                ChunkOutboxItem(
                    id = "chunk-${nextId++}",
                    lectureId = lectureId,
                    seq = seq,
                    filePath = filePath,
                    startMs = startMs,
                    endMs = endMs,
                    overlapMs = overlapMs,
                    createdAt = seq,
                )
            )
        }

        override suspend fun listPendingChunks(lectureId: String): List<ChunkOutboxItem> =
            outboxByLecture.getValue(lectureId)
                .filter { it.status == ChunkStatus.PENDING || it.status == ChunkStatus.IN_FLIGHT }
                .sortedBy { it.seq }

        override suspend fun markChunksAcked(chunkIds: List<String>) {
            val set = chunkIds.toSet()
            outboxByLecture.values.forEach { list ->
                for (i in list.indices) {
                    if (list[i].id in set) list[i] = list[i].copy(status = ChunkStatus.DONE)
                }
            }
        }

        override suspend fun recordChunkFailure(chunkId: String, error: String): Int {
            outboxByLecture.values.forEach { list ->
                for (i in list.indices) {
                    if (list[i].id == chunkId) {
                        val nextRetry = list[i].retryCount + 1
                        val nextStatus = if (nextRetry >= 3) ChunkStatus.BOOKMARKED else ChunkStatus.PENDING
                        list[i] = list[i].copy(retryCount = nextRetry, lastError = error, status = nextStatus)
                        return nextRetry
                    }
                }
            }
            return 0
        }

        override suspend fun commitLivePatchBatch(
            lectureId: String,
            ops: List<SanitizedBlockMutation>,
            rawTranscript: String,
        ): PatchCommitResult {
            val blocks = blocksByLecture.getValue(lectureId)
            val deltas = mutableListOf<BlockDelta>()
            val skipped = mutableListOf<String>()
            val idMap = mutableMapOf<String, String>()

            for (op in ops) {
                when (op) {
                    is SanitizedBlockMutation.AppendBlock -> {
                        val newId = "blk-${nextId++}"
                        op.tempId?.let { idMap[it] = newId }
                        val sortKey = "%08d".format(blocks.size + 1)
                        val nb = NoteBlock(newId, lectureId, sortKey, op.type, op.contentMd, op.codeLang, op.calloutKind, op.audioStartMs, op.audioEndMs, op.targetStatus, null, 1L, 1L)
                        blocks.add(nb)
                        deltas.add(BlockDelta.Insert(nb))
                    }
                    is SanitizedBlockMutation.InsertAfter -> {
                        val newId = "blk-${nextId++}"
                        op.tempId?.let { idMap[it] = newId }
                        val idx = blocks.indexOfFirst { it.id == op.afterBlockId }
                        val sortKey = if (idx >= 0) "${blocks[idx].sortKey}.5" else "%08d".format(blocks.size + 1)
                        val nb = NoteBlock(newId, lectureId, sortKey, op.type, op.contentMd, op.codeLang, op.calloutKind, op.audioStartMs, op.audioEndMs, op.targetStatus, null, 1L, 1L)
                        blocks.add(nb)
                        deltas.add(BlockDelta.Insert(nb, op.afterBlockId))
                    }
                    is SanitizedBlockMutation.AppendLines -> {
                        val idx = blocks.indexOfFirst { it.id == op.targetBlockId }
                        if (idx >= 0) {
                            val b = blocks[idx]
                            if (b.status == BlockStatus.USER_LOCKED) {
                                skipped.add(b.id)
                            } else {
                                val updated = b.copy(contentMd = b.contentMd + "\n" + op.appendedMd, audioEndMs = maxOf(b.audioEndMs, op.audioEndMs), revision = b.revision + 1L)
                                blocks[idx] = updated
                                deltas.add(BlockDelta.Update(updated))
                            }
                        }
                    }
                    is SanitizedBlockMutation.UpdateBlock -> {
                        val idx = blocks.indexOfFirst { it.id == op.targetBlockId }
                        if (idx >= 0) {
                            val b = blocks[idx]
                            if (b.status == BlockStatus.USER_LOCKED) {
                                skipped.add(b.id)
                            } else {
                                val updated = b.copy(type = op.type ?: b.type, contentMd = op.contentMd, codeLang = op.codeLang ?: b.codeLang, calloutKind = op.calloutKind ?: b.calloutKind, status = op.targetStatus ?: b.status, revision = b.revision + 1L)
                                blocks[idx] = updated
                                deltas.add(BlockDelta.Update(updated))
                            }
                        }
                    }
                    is SanitizedBlockMutation.RetractBlock -> {
                        val idx = blocks.indexOfFirst { it.id == op.targetBlockId }
                        if (idx >= 0) {
                            val b = blocks[idx]
                            if (b.status == BlockStatus.USER_LOCKED) {
                                skipped.add(b.id)
                            } else {
                                val rep = op.replacement
                                if (rep != null) {
                                    val newId = "blk-${nextId++}"
                                    val nb = NoteBlock(newId, lectureId, b.sortKey + "a", rep.type, rep.contentMd, rep.codeLang, rep.calloutKind, rep.audioStartMs, rep.audioEndMs, rep.targetStatus, null, 1L, 1L)
                                    blocks[idx] = b.copy(status = BlockStatus.RETRACTED, supersededBy = newId, revision = b.revision + 1L)
                                    blocks.add(nb)
                                    deltas.add(BlockDelta.Replace(b.id, op.reason, nb))
                                } else {
                                    blocks[idx] = b.copy(status = BlockStatus.RETRACTED, revision = b.revision + 1L)
                                    deltas.add(BlockDelta.Retract(b.id, op.reason))
                                }
                            }
                        }
                    }
                }
            }
            val rev = revisionsByLecture.getValue(lectureId) + 1L
            revisionsByLecture[lectureId] = rev
            return PatchCommitResult(lectureId, rev, deltas, idMap, skipped)
        }

        override suspend fun tryConsolidateWithCas(
            lectureId: String,
            expectedRevisions: Map<String, Long>,
            consolidatedOps: List<SanitizedBlockMutation>,
        ): CasCommitResult {
            val blocks = blocksByLecture.getValue(lectureId)
            val conflicts = expectedRevisions.entries.mapNotNull { (id, expRev) ->
                val cur = blocks.firstOrNull { it.id == id }
                if (cur == null || cur.revision != expRev || cur.status != BlockStatus.DRAFT) id else null
            }
            if (conflicts.isNotEmpty()) {
                return CasCommitResult(CasCommitStatus.ABORTED_CONFLICT, lectureId, null, emptyList(), conflicts)
            }
            val patch = commitLivePatchBatch(lectureId, consolidatedOps, "")
            return CasCommitResult(CasCommitStatus.COMMITTED, lectureId, patch.newRevision, patch.deltas)
        }

        override suspend fun applyUserEdit(
            lectureId: String,
            blockId: String,
            newType: BlockType?,
            newContentMd: String,
            codeLang: String?,
            clearCodeLang: Boolean,
        ): NoteBlock {
            val blocks = blocksByLecture.getValue(lectureId)
            val idx = blocks.indexOfFirst { it.id == blockId }
            val existing = blocks[idx]
            val resolvedType = newType ?: existing.type
            val normalizedIncomingLang = codeLang?.trim()?.takeIf {
                it.isNotEmpty() && !it.equals("plaintext", ignoreCase = true)
            }
            val resolvedCodeLang = when {
                resolvedType != BlockType.CODE -> null
                clearCodeLang -> null
                codeLang != null -> normalizedIncomingLang
                else -> existing.codeLang
            }
            val updated = existing.copy(
                type = resolvedType,
                contentMd = newContentMd,
                codeLang = resolvedCodeLang,
                status = BlockStatus.USER_LOCKED,
                revision = existing.revision + 1L,
            )
            blocks[idx] = updated
            return updated
        }

        override suspend fun deleteUserBlock(lectureId: String, blockId: String) {
            blocksByLecture.getValue(lectureId).removeIf { it.id == blockId }
        }

        override suspend fun searchBlocks(query: String): List<SearchHit> = emptyList()
        override suspend fun exportLectureMarkdown(lectureId: String): String = ""
    }
}
