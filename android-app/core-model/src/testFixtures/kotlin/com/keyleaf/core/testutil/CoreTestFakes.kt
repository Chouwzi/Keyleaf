package com.keyleaf.core.testutil

import com.keyleaf.core.model.AiRawResponse
import com.keyleaf.core.model.AppSettings
import com.keyleaf.core.model.BlockDelta
import com.keyleaf.core.model.BlockStatus
import com.keyleaf.core.model.BlockType
import com.keyleaf.core.model.CasCommitResult
import com.keyleaf.core.model.CasCommitStatus
import com.keyleaf.core.model.ChunkOutboxItem
import com.keyleaf.core.model.ChunkStatus
import com.keyleaf.core.model.Course
import com.keyleaf.core.model.EndpointHealth
import com.keyleaf.core.model.Lecture
import com.keyleaf.core.model.LectureSnapshot
import com.keyleaf.core.model.LectureStatus
import com.keyleaf.core.model.NoteBlock
import com.keyleaf.core.model.PatchCommitResult
import com.keyleaf.core.model.PlaybackProgress
import com.keyleaf.core.model.SanitizedBlockMutation
import com.keyleaf.core.model.SearchHit
import com.keyleaf.core.port.AiCompletionPort
import com.keyleaf.core.port.LecturePlayer
import com.keyleaf.core.port.NotebookRepository
import com.keyleaf.core.port.SettingsRepository
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow

class FakeSettingsRepository(initial: AppSettings = AppSettings()) : SettingsRepository {
    private val flow = MutableStateFlow(initial)
    var resetVaultCalls = 0
    override fun observeSettings(): Flow<AppSettings> = flow
    override suspend fun getSettings(): AppSettings = flow.value
    override suspend fun saveSettings(settings: AppSettings) {
        flow.value = settings
    }

    override suspend fun resetVault(): AppSettings {
        resetVaultCalls += 1
        val cleared = flow.value.copy(
            apiKey = "",
            cfAccessClientSecret = "",
            hasApiKey = false,
            hasCfAccess = false,
            vaultStatus = com.keyleaf.core.model.VaultStatus.OK,
            clearApiKey = null,
            clearCfAccessSecret = null,
        )
        flow.value = cleared
        return cleared
    }
}

class FakeAiCompletionPort(
    private val onAudio: suspend (String, String, ByteArray) -> AiRawResponse = { _, _, _ ->
        AiRawResponse("""{"verbatim_heard":"","no_lecture_content":true,"ops":[]}""", "m", 1L)
    },
    private val onConsolidate: suspend (String, String) -> AiRawResponse = { _, _ ->
        AiRawResponse("""{"ops":[]}""", "m", 1L)
    },
    private val onTest: suspend (AppSettings) -> EndpointHealth = { settings ->
        EndpointHealth(ok = true, latencyMs = 1L, model = settings.liveModel)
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

    override suspend fun testConnection(settings: AppSettings): EndpointHealth = onTest(settings)
}

class FakeLecturePlayer : LecturePlayer {
    private val flow = MutableStateFlow(PlaybackProgress())
    override val progressFlow: StateFlow<PlaybackProgress> = flow
    val playAtCalls = mutableListOf<Triple<String, String, Long>>()
    var stopCalls = 0
    var toggleCalls = 0

    override fun playAt(lectureId: String, audioPath: String, startMs: Long) {
        playAtCalls.add(Triple(lectureId, audioPath, startMs))
        flow.value = flow.value.copy(
            lectureId = lectureId,
            positionMs = startMs,
            durationMs = 60_000L,
            isPlaying = true,
        )
    }

    override fun togglePlayPause() {
        toggleCalls++
        flow.value = flow.value.copy(isPlaying = !flow.value.isPlaying)
    }

    override fun seekTo(ms: Long) {
        flow.value = flow.value.copy(positionMs = ms)
    }

    override fun setPlaybackSpeed(speed: Float) {
        flow.value = flow.value.copy(speed = speed)
    }

    override fun stop() {
        stopCalls++
        flow.value = PlaybackProgress(
            lectureId = null,
            positionMs = 0L,
            durationMs = 0L,
            isPlaying = false,
            speed = flow.value.speed,
        )
    }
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

    override suspend fun updateCourse(course: Course) {
        courses[course.id] = course
    }

    override suspend fun deleteCourse(courseId: String) {
        courses.remove(courseId)
        val lecIds = lectures.values.filter { it.courseId == courseId }.map { it.id }
        lecIds.forEach {
            lectures.remove(it)
            blocksByLecture.remove(it)
            revisionsByLecture.remove(it)
            outboxByLecture.remove(it)
        }
    }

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
        lectures[lectureId] = l.copy(
            status = status,
            durationMs = durationMs,
            endedAt = if (status == LectureStatus.COMPLETED) (l.endedAt ?: 2L) else null,
        )
    }

    override suspend fun renameLecture(lectureId: String, title: String): Boolean {
        val l = lectures[lectureId] ?: return false
        lectures[lectureId] = l.copy(title = title)
        return true
    }

    override suspend fun deleteLecture(lectureId: String) {
        lectures.remove(lectureId)
        blocksByLecture.remove(lectureId)
        revisionsByLecture.remove(lectureId)
        outboxByLecture.remove(lectureId)
    }

    override suspend fun listLectures(courseId: String): List<Lecture> =
        lectures.values.filter { it.courseId == courseId }

    override suspend fun getLectureSnapshot(lectureId: String, includeReplacementHistory: Boolean): LectureSnapshot {
        val lecture = lectures.getValue(lectureId)
        val blocks = blocksByLecture.getValue(lectureId)
            .filter { it.status != BlockStatus.RETRACTED || (includeReplacementHistory && it.supersededBy != null) }
            .map { if (it.status == BlockStatus.RETRACTED) it.copy(contentMd = "") else it }
            .sortedBy { it.sortKey }
        val pending = listPendingChunks(lectureId).size
        return LectureSnapshot(lecture, blocks, revisionsByLecture.getValue(lectureId), pending)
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
            ),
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
        val newRev = revisionsByLecture.getValue(lectureId) + 1L

        for (op in ops) {
            when (op) {
                is SanitizedBlockMutation.AppendBlock -> {
                    val newId = "blk-${nextId++}"
                    op.tempId?.let { idMap[it] = newId }
                    val sortKey = "%08d".format(blocks.size + 1)
                    val nb = NoteBlock(newId, lectureId, sortKey, op.type, op.contentMd, op.codeLang, op.calloutKind, op.audioStartMs, op.audioEndMs, op.targetStatus, null, newRev, 1L)
                    blocks.add(nb)
                    deltas.add(BlockDelta.Insert(nb))
                }
                is SanitizedBlockMutation.InsertAfter -> {
                    val newId = "blk-${nextId++}"
                    op.tempId?.let { idMap[it] = newId }
                    val idx = blocks.indexOfFirst { it.id == op.afterBlockId }
                    val sortKey = if (idx >= 0) "${blocks[idx].sortKey}.5" else "%08d".format(blocks.size + 1)
                    val nb = NoteBlock(newId, lectureId, sortKey, op.type, op.contentMd, op.codeLang, op.calloutKind, op.audioStartMs, op.audioEndMs, op.targetStatus, null, newRev, 1L)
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
                            val updated = b.copy(contentMd = b.contentMd + "\n" + op.appendedMd, audioEndMs = maxOf(b.audioEndMs, op.audioEndMs), revision = newRev)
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
                            val updated = b.copy(type = op.type ?: b.type, contentMd = op.contentMd, codeLang = op.codeLang ?: b.codeLang, calloutKind = op.calloutKind ?: b.calloutKind, status = op.targetStatus ?: b.status, revision = newRev)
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
                                val nb = NoteBlock(newId, lectureId, b.sortKey + "a", rep.type, rep.contentMd, rep.codeLang, rep.calloutKind, rep.audioStartMs, rep.audioEndMs, rep.targetStatus, null, newRev, 1L)
                                blocks[idx] = b.copy(status = BlockStatus.RETRACTED, supersededBy = newId, revision = newRev)
                                blocks.add(nb)
                                deltas.add(BlockDelta.Replace(b.id, op.reason, nb))
                            } else {
                                blocks[idx] = b.copy(status = BlockStatus.RETRACTED, revision = newRev)
                                deltas.add(BlockDelta.Retract(b.id, op.reason))
                            }
                        }
                    }
                }
            }
        }
        revisionsByLecture[lectureId] = newRev
        return PatchCommitResult(lectureId, newRev, deltas, idMap, skipped)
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
        val blocks = blocksByLecture[lectureId]
            ?: throw IllegalArgumentException("Lecture not found: $lectureId")
        val idx = blocks.indexOfFirst { it.id == blockId }
        if (idx < 0) {
            throw IllegalArgumentException("Block not found: $blockId")
        }
        val existing = blocks[idx]
        require(existing.status != BlockStatus.RETRACTED) {
            "Cannot edit retracted block: $blockId"
        }
        val newRev = revisionsByLecture.getValue(lectureId) + 1L
        revisionsByLecture[lectureId] = newRev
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
            revision = newRev,
        )
        blocks[idx] = updated
        return updated
    }

    override suspend fun deleteUserBlock(lectureId: String, blockId: String) {
        val blocks = blocksByLecture.getValue(lectureId)
        val idx = blocks.indexOfFirst { it.id == blockId }
        if (idx >= 0) {
            val newRev = revisionsByLecture.getValue(lectureId) + 1L
            revisionsByLecture[lectureId] = newRev
            blocks[idx] = blocks[idx].copy(status = BlockStatus.RETRACTED, revision = newRev)
        }
    }

    override suspend fun searchBlocks(query: String): List<SearchHit> {
        val q = query.trim().lowercase()
        if (q.isBlank()) return emptyList()
        return searchMatchingBlocks { it.contentMd.lowercase().contains(q) }
    }

    private fun searchMatchingBlocks(matches: (NoteBlock) -> Boolean): List<SearchHit> {
        val hits = mutableListOf<SearchHit>()
        for ((lecId, blocks) in blocksByLecture) {
            val lec = lectures[lecId] ?: continue
            val course = courses[lec.courseId] ?: continue
            for (b in blocks) {
                if (b.status != BlockStatus.RETRACTED && matches(b)) {
                    hits.add(
                        SearchHit(
                            blockId = b.id,
                            lectureId = lecId,
                            courseId = course.id,
                            lectureTitle = lec.title,
                            courseTitle = course.title,
                            blockType = b.type,
                            snippet = b.contentMd,
                            audioStartMs = b.audioStartMs,
                            rank = -1.0,
                        ),
                    )
                }
            }
        }
        return hits
    }

    override suspend fun searchTaskBlocks(): List<SearchHit> {
        val taskTypes = setOf(BlockType.PARAGRAPH, BlockType.BULLET, BlockType.CALLOUT)
        val marker = Regex("""\[[ xX]\]|&#91;[ xX]&#93;""")
        return searchMatchingBlocks { block ->
            block.type in taskTypes && marker.containsMatchIn(block.contentMd)
        }.take(200)
    }

    override suspend fun exportLectureMarkdown(lectureId: String): String {
        val snap = getLectureSnapshot(lectureId)
        return "# ${snap.lecture.title}\n\n" + snap.blocks.joinToString("\n\n") { it.contentMd }
    }
}
