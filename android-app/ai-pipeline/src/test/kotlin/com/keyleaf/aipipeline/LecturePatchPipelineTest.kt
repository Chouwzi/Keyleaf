package com.keyleaf.aipipeline

import com.keyleaf.core.model.AiRawResponse
import com.keyleaf.core.model.AppSettings
import com.keyleaf.core.model.BlockStatus
import com.keyleaf.core.model.BlockType
import com.keyleaf.core.model.CasCommitStatus
import com.keyleaf.core.model.LectureStatus
import com.keyleaf.core.model.SanitizedBlockMutation
import com.keyleaf.core.port.NotebookRepository
import com.keyleaf.core.testutil.FakeAiCompletionPort
import com.keyleaf.core.testutil.FakeSettingsRepository
import com.keyleaf.core.testutil.InMemoryNotebookRepository
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import okhttp3.OkHttpClient
import okhttp3.Protocol
import okhttp3.Response
import okhttp3.ResponseBody.Companion.toResponseBody
import okio.Buffer
import java.io.File
import java.nio.file.Files
import java.util.zip.ZipEntry
import java.util.zip.ZipOutputStream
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
    fun retriesTemporarySummaryErrorAndReplacesAudioOnlyBookmarksWithoutDuplicatingNotes() = runTest {
        val course = repo.createCourse("Lecture topics", "#2563EB", "")
        val master = File(tempDir, "master.ogg").apply { writeText("audio-fixture") }
        val lecture = repo.createLecture(course.id, "Lecture 1", master.absolutePath)
        repo.updateLectureStatus(lecture.id, LectureStatus.COMPLETED, 60_000L)
        repo.commitLivePatchBatch(lecture.id, listOf(
            SanitizedBlockMutation.AppendBlock(
                type = BlockType.AUDIO_BOOKMARK,
                contentMd = LecturePatchPipeline.AUDIO_BOOKMARK_TEXT,
                audioStartMs = 0L,
                audioEndMs = 60_000L,
                targetStatus = BlockStatus.STABLE,
            ),
        ), "")
        var requests = 0
        val pipeline = LecturePatchPipeline(
            repository = repo,
            settingsRepository = settingsRepo,
            aiPort = FakeAiCompletionPort(onAudio = { _, _, audio ->
                assertEquals("audio-fixture", audio.decodeToString())
                if (++requests == 1) {
                    throw AiAdapterException("Server had a temporary problem. Please try again.", 529)
                }
                AiRawResponse(
                    rawContent = """{"verbatim_heard":"Three parts","no_lecture_content":false,"ops":[{"op":"append_block","type":"paragraph","content_md":"Three parts: setup, practice, and review."}]}""",
                    model = "fixture-model",
                    latencyMs = 1,
                )
            }),
            oggCoalescer = { error("The saved recording should be used directly.") },
        )

        assertTrue(pipeline.summarizeSavedAudio(lecture.id))
        val blocks = repo.getLectureSnapshot(lecture.id).blocks.filter { it.status != BlockStatus.RETRACTED }
        assertEquals(listOf("Three parts: setup, practice, and review."), blocks.map { it.contentMd })
        assertFalse(pipeline.summarizeSavedAudio(lecture.id))
        assertEquals(2, requests)
        assertTrue(master.exists())
    }

    @Test
    fun summarizesWordDocumentTextWithoutChangingTheLecture() = runTest {
        val course = repo.createCourse("Project", "#2563EB", "")
        val lecture = repo.createLecture(course.id, "Meeting", "/saved-audio.ogg")
        val file = File(tempDir, "Đề xuất mua máy chủ.docx")
        ZipOutputStream(file.outputStream()).use { archive ->
            archive.putNextEntry(ZipEntry("word/document.xml"))
            archive.write(
                """<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
                    <w:body><w:p><w:r><w:t>Đề xuất mua máy chủ</w:t></w:r></w:p>
                    <w:tbl><w:tr><w:tc><w:p><w:r><w:t>Ngân sách:</w:t></w:r>
                    <w:r><w:tab/><w:t>48 triệu đồng.</w:t></w:r></w:p></w:tc></w:tr></w:tbl></w:body>
                    </w:document>""".encodeToByteArray(),
            )
            archive.closeEntry()
            archive.putNextEntry(ZipEntry("word/media/example.txt"))
            archive.write("Unrelated embedded file".encodeToByteArray())
            archive.closeEntry()
        }
        val client = OkHttpClient.Builder().addInterceptor { chain ->
            val request = chain.request()
            assertEquals("/v1beta/models/gemini-flash-lite-latest:generateContent", request.url.encodedPath)
            assertEquals("fixture-key", request.header("x-goog-api-key"))
            val bodyBytes = Buffer()
            request.body!!.writeTo(bodyBytes)
            val body = Json.parseToJsonElement(bodyBytes.readUtf8()).jsonObject
            val text = body.getValue("contents").jsonArray.single().jsonObject
                .getValue("parts").jsonArray.single().jsonObject.getValue("text").jsonPrimitive.content
            assertEquals("Đề xuất mua máy chủ\nNgân sách: 48 triệu đồng.", text)
            assertFalse("generationConfig" in body)
            Response.Builder().request(request).protocol(Protocol.HTTP_1_1).code(200).message("OK")
                .body("""{"candidates":[{"content":{"parts":[
                    {"text":"Đề xuất mua máy chủ với ngân sách 48 triệu đồng."}
                ]}}]}""".toResponseBody())
                .build()
        }.build()
        val pipeline = LecturePatchPipeline(
            repository = repo,
            settingsRepository = FakeSettingsRepository(AppSettings(
                baseUrl = "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions",
                apiKey = "fixture-key",
                consolidatorModel = "gemini-flash-lite-latest",
            )),
            aiPort = OkHttpAiAdapter(client),
            oggCoalescer = { error("A Word document does not have audio tracks.") },
        )

        assertEquals("Đề xuất mua máy chủ với ngân sách 48 triệu đồng.", pipeline.summarizeWordDocument(file))
        val original = repo.getLectureSnapshot(lecture.id)
        assertEquals(lecture.audioPath, original.lecture.audioPath)
        assertTrue(original.blocks.isEmpty())
    }

    @Test
    fun summarizesLargeSavedAudioOnePartAtATimeWithRecordingTimestamps() = runTest {
        val course = repo.createCourse("Lecture topics", "#2563EB", "")
        val master = File(tempDir, "long.ogg")
        java.io.RandomAccessFile(master, "rw").use { it.setLength(12_000_000L) }
        val lecture = repo.createLecture(course.id, "Long recording", master.absolutePath)
        repo.updateLectureStatus(lecture.id, LectureStatus.COMPLETED, 360_000L)
        val receivedParts = mutableListOf<String>()
        val pipeline = LecturePatchPipeline(
            repository = repo,
            settingsRepository = settingsRepo,
            aiPort = FakeAiCompletionPort(onAudio = { _, _, audio ->
                val topic = audio.decodeToString()
                receivedParts.add(topic)
                AiRawResponse(
                    rawContent = """{"ops":[{"op":"append_block","type":"paragraph","content_md":"$topic","audio_start_ms":1000,"audio_end_ms":4000}]}""",
                    model = "fixture-model",
                    latencyMs = 1,
                )
            }),
            oggCoalescer = { error("Saved audio should use the part reader.") },
            audioFileReader = { file ->
                check(file != master) { "The complete recording must not be loaded into memory." }
                file.readBytes()
            },
            readSavedAudioParts = { file, consume ->
                assertEquals(master, file)
                val first = File(tempDir, "first.ogg").apply { writeText("Introduction and definitions") }
                consume(SavedAudioPart(first, "audio/ogg", 0L, 180_000L))
                assertEquals(1, receivedParts.size)
                val second = File(tempDir, "second.ogg").apply { writeText("Exercises for the next class") }
                consume(SavedAudioPart(second, "audio/ogg", 180_000L, 360_000L))
            },
        )

        assertTrue(pipeline.summarizeSavedAudio(lecture.id))
        val blocks = repo.getLectureSnapshot(lecture.id).blocks
        assertEquals(receivedParts, blocks.map { it.contentMd })
        assertEquals(listOf(1_000L, 181_000L), blocks.map { it.audioStartMs })
        assertEquals(listOf(4_000L, 184_000L), blocks.map { it.audioEndMs })
        assertEquals(12_000_000L, master.length())
    }

    @Test
    fun resumesTheSummaryOfA70MinuteRecordingWithoutSendingCompletedPartsAgain() = runTest {
        val course = repo.createCourse("History", "#2563EB", "")
        val master = File(tempDir, "70-minute.ogg").apply { writeText("compressed recording") }
        val parts = (0..8).map { index ->
            val start = index * 480_000L
            val file = File(tempDir, "part-$index.ogg").apply { writeText("Section $index") }
            SavedAudioPart(file, "audio/ogg", start, minOf(start + 480_000L, 4_200_000L))
        }
        val received = mutableListOf<String>()
        var quotaReached = true
        val pipeline = LecturePatchPipeline(
            repository = repo,
            settingsRepository = settingsRepo,
            aiPort = FakeAiCompletionPort(onAudio = { _, _, payload ->
                val title = payload.decodeToString()
                received += title
                if (title == "Section 1" && quotaReached) {
                    throw AiAdapterException("Usage limit reached for this note mode.", 429)
                }
                AiRawResponse(
                    rawContent = """{"ops":[{"op":"append_block","type":"paragraph","content_md":"$title"}]}""",
                    model = "fixture",
                    latencyMs = 1,
                )
            }),
            oggCoalescer = { error("Recorded file should be read in parts.") },
            audioFileReader = { file ->
                check(file != master)
                file.readBytes()
            },
            savedAudioSummaryCacheDir = File(tempDir, "checkpoint"),
            readSavedAudioParts = { _, consume -> parts.forEach { consume(it) } },
        )

        assertTrue(runCatching {
            pipeline.summarizeImportedMedia(course.id, master, 4_200_000L)
        }.exceptionOrNull() is AiAdapterException)
        quotaReached = false
        val summary = pipeline.summarizeImportedMedia(course.id, master, 4_200_000L)
        assertEquals((0..8).map { "Section $it" }, summary.split("\n\n"))
        assertEquals(1, received.count { it == "Section 0" })
        assertEquals(2, received.count { it == "Section 1" })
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
        val ai = FakeAiCompletionPort(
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
        val ai = FakeAiCompletionPort(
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
        val ai = FakeAiCompletionPort(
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
        val ai = FakeAiCompletionPort(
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
        val conflictingAi = FakeAiCompletionPort(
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
        val ai = FakeAiCompletionPort(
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

        val ai = FakeAiCompletionPort(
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
        val ai = FakeAiCompletionPort(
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
        val ai = FakeAiCompletionPort(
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
        val ai = FakeAiCompletionPort(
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
}
