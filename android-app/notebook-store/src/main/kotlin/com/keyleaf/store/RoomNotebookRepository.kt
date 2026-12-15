package com.keyleaf.store

import androidx.room.Transactor
import androidx.room.useReaderConnection
import androidx.room.useWriterConnection
import com.keyleaf.core.model.BlockStatus
import com.keyleaf.core.model.BlockType
import com.keyleaf.core.model.CasCommitResult
import com.keyleaf.core.model.CasCommitStatus
import com.keyleaf.core.model.ChunkOutboxItem
import com.keyleaf.core.model.ChunkStatus
import com.keyleaf.core.model.Course
import com.keyleaf.core.model.Lecture
import com.keyleaf.core.model.LectureSnapshot
import com.keyleaf.core.model.LectureStatus
import com.keyleaf.core.model.NoteBlock
import com.keyleaf.core.model.PatchCommitResult
import com.keyleaf.core.model.SanitizedBlockMutation
import com.keyleaf.core.model.SearchHit
import com.keyleaf.core.port.NotebookRepository
import com.keyleaf.store.db.ChunkOutboxEntity
import com.keyleaf.store.db.CourseEntity
import com.keyleaf.store.db.LectureEntity
import com.keyleaf.store.db.NotebookDatabase
import com.keyleaf.store.logic.Fts5QueryBuilder
import com.keyleaf.store.logic.MarkdownExporter
import com.keyleaf.store.logic.PatchApplier
import java.util.UUID

class RoomNotebookRepository(
    private val database: NotebookDatabase,
    private val clock: () -> Long = { System.currentTimeMillis() },
    private val idGenerator: () -> String = { UUID.randomUUID().toString() },
) : NotebookRepository {

    private val dao = database.notebookDao()

    override suspend fun createCourse(title: String, colorHex: String, glossaryHint: String): Course {
        val now = clock()
        val course = Course(
            id = idGenerator(),
            title = title,
            colorHex = colorHex,
            glossaryHint = glossaryHint,
            createdAt = now,
            updatedAt = now,
        )
        database.useWriterConnection { transactor ->
            transactor.withTransaction(Transactor.SQLiteTransactionType.IMMEDIATE) {
                dao.insertCourse(CourseEntity.fromDomain(course))
            }
        }
        return course
    }

    override suspend fun updateCourse(course: Course) {
        database.useWriterConnection { transactor ->
            transactor.withTransaction(Transactor.SQLiteTransactionType.IMMEDIATE) {
                dao.updateCourse(CourseEntity.fromDomain(course))
            }
        }
    }

    override suspend fun deleteCourse(courseId: String) {
        database.useWriterConnection { transactor ->
            transactor.withTransaction(Transactor.SQLiteTransactionType.IMMEDIATE) {
                // Delete child blocks explicitly so FTS5 AFTER DELETE triggers fire reliably
                dao.deleteBlocksForCourse(courseId)
                dao.deleteCourseById(courseId)
            }
        }
    }

    override suspend fun listCourses(): List<Course> =
        dao.listCourses().map { it.toDomain() }

    override suspend fun createLecture(courseId: String, title: String, audioPath: String): Lecture {
        val now = clock()
        val entity = LectureEntity(
            id = idGenerator(),
            courseId = courseId,
            title = title,
            startedAt = now,
            endedAt = null,
            durationMs = 0L,
            audioPath = audioPath,
            status = LectureStatus.RECORDING.name,
            latestRevision = 0L,
        )
        database.useWriterConnection { transactor ->
            transactor.withTransaction(Transactor.SQLiteTransactionType.IMMEDIATE) {
                dao.insertLecture(entity)
            }
        }
        return entity.toDomain()
    }

    override suspend fun updateLectureStatus(lectureId: String, status: LectureStatus, durationMs: Long) {
        database.useWriterConnection { transactor ->
            transactor.withTransaction(Transactor.SQLiteTransactionType.IMMEDIATE) {
                val existing = dao.getLectureById(lectureId)
                    ?: throw IllegalArgumentException("Lecture not found: $lectureId")
                val endedAt = if (status == LectureStatus.COMPLETED) {
                    existing.endedAt ?: maxOf(clock(), existing.startedAt)
                } else {
                    null
                }
                dao.updateLectureStatus(
                    lectureId = lectureId,
                    status = status.name,
                    durationMs = durationMs.coerceAtLeast(0L),
                    endedAt = endedAt,
                )
            }
        }
    }

    override suspend fun renameLecture(lectureId: String, title: String): Boolean {
        val existing = dao.getLectureById(lectureId) ?: return false
        database.useWriterConnection { transactor ->
            transactor.withTransaction(Transactor.SQLiteTransactionType.IMMEDIATE) {
                dao.updateLectureTitle(lectureId = existing.id, title = title)
            }
        }
        return true
    }

    override suspend fun deleteLecture(lectureId: String) {
        database.useWriterConnection { transactor ->
            transactor.withTransaction(Transactor.SQLiteTransactionType.IMMEDIATE) {
                dao.deleteBlocksForLecture(lectureId)
                dao.deleteLectureById(lectureId)
            }
        }
    }

    override suspend fun listLectures(courseId: String): List<Lecture> =
        dao.listLecturesByCourse(courseId).map { it.toDomain() }

    override suspend fun getLectureSnapshot(lectureId: String, includeReplacementHistory: Boolean): LectureSnapshot =
        database.useReaderConnection {
            val lecture = dao.getLectureById(lectureId)
                ?: throw IllegalArgumentException("Lecture not found: $lectureId")
            val rows = if (includeReplacementHistory) {
                dao.listBlocksWithReplacementHistory(lectureId)
            } else {
                dao.listActiveBlocksForLecture(lectureId)
            }
            val blocks = rows.map { row ->
                val block = row.toDomain()
                if (block.status == BlockStatus.RETRACTED) block.copy(contentMd = "") else block
            }
            val pendingCount = dao.countPendingChunks(lectureId)
            LectureSnapshot(
                lecture = lecture.toDomain(),
                blocks = blocks,
                latestRevision = lecture.latestRevision,
                pendingOutboxCount = pendingCount,
            )
        }

    override suspend fun enqueueAudioChunk(
        lectureId: String,
        seq: Long,
        filePath: String,
        startMs: Long,
        endMs: Long,
        overlapMs: Int,
    ) {
        val entity = ChunkOutboxEntity(
            id = idGenerator(),
            lectureId = lectureId,
            seq = seq,
            filePath = filePath,
            startMs = startMs.coerceAtLeast(0L),
            endMs = maxOf(startMs.coerceAtLeast(0L), endMs),
            overlapMs = overlapMs.coerceAtLeast(0),
            rawTranscript = null,
            retryCount = 0,
            lastError = null,
            status = ChunkStatus.PENDING.name,
            createdAt = clock(),
        )
        database.useWriterConnection { transactor ->
            transactor.withTransaction(Transactor.SQLiteTransactionType.IMMEDIATE) {
                dao.insertOutboxChunk(entity)
            }
        }
    }

    override suspend fun listPendingChunks(lectureId: String): List<ChunkOutboxItem> =
        dao.listPendingChunks(lectureId).map { it.toDomain() }

    override suspend fun markChunksAcked(chunkIds: List<String>) {
        if (chunkIds.isEmpty()) return
        database.useWriterConnection { transactor ->
            transactor.withTransaction(Transactor.SQLiteTransactionType.IMMEDIATE) {
                dao.markChunksAcked(chunkIds)
            }
        }
    }

    override suspend fun recordChunkFailure(chunkId: String, error: String): Int =
        database.useWriterConnection { transactor ->
            transactor.withTransaction(Transactor.SQLiteTransactionType.IMMEDIATE) {
                val existing = dao.getOutboxChunkById(chunkId)
                    ?: throw IllegalArgumentException("Chunk not found: $chunkId")
                val nextRetryCount = existing.retryCount + 1
                val nextStatus = if (nextRetryCount >= MAX_CHUNK_RETRIES) {
                    ChunkStatus.BOOKMARKED.name
                } else {
                    ChunkStatus.PENDING.name
                }
                dao.updateChunkFailure(
                    chunkId = chunkId,
                    retryCount = nextRetryCount,
                    error = error,
                    status = nextStatus,
                )
                nextRetryCount
            }
        }

    override suspend fun commitLivePatchBatch(
        lectureId: String,
        ops: List<SanitizedBlockMutation>,
        rawTranscript: String,
    ): PatchCommitResult =
        database.useWriterConnection { transactor ->
            transactor.withTransaction(Transactor.SQLiteTransactionType.IMMEDIATE) {
                val lecture = dao.getLectureById(lectureId)
                    ?: throw IllegalArgumentException("Lecture not found: $lectureId")
                if (ops.isEmpty()) {
                    return@withTransaction PatchCommitResult(
                        lectureId = lectureId,
                        newRevision = lecture.latestRevision,
                        deltas = emptyList(),
                    )
                }

                val existingBlocks = dao.listAllBlocksForLecture(lectureId)
                val newRevision = lecture.latestRevision + 1L
                val applier = PatchApplier(
                    lectureId = lectureId,
                    initialBlocks = existingBlocks,
                    newRevision = newRevision,
                    nowMs = clock(),
                    idGenerator = idGenerator,
                )
                val output = applier.applyAll(ops)
                if (output.blocksToUpsert.isNotEmpty()) {
                    dao.upsertBlocks(output.blocksToUpsert)
                }
                dao.updateLectureRevision(lectureId, newRevision)

                PatchCommitResult(
                    lectureId = lectureId,
                    newRevision = newRevision,
                    deltas = output.deltas,
                    idMappings = output.idMappings,
                    skippedUserLockedIds = output.skippedUserLockedIds,
                )
            }
        }

    override suspend fun tryConsolidateWithCas(
        lectureId: String,
        expectedRevisions: Map<String, Long>,
        consolidatedOps: List<SanitizedBlockMutation>,
    ): CasCommitResult =
        database.useWriterConnection { transactor ->
            transactor.withTransaction(Transactor.SQLiteTransactionType.IMMEDIATE) {
                val lecture = dao.getLectureById(lectureId)
                    ?: throw IllegalArgumentException("Lecture not found: $lectureId")
                if (expectedRevisions.isEmpty()) {
                    return@withTransaction CasCommitResult(
                        status = CasCommitStatus.ABORTED_CONFLICT,
                        lectureId = lectureId,
                        newRevision = null,
                        deltas = emptyList(),
                        conflictingBlockIds = emptyList(),
                    )
                }
                val existingBlocks = dao.listAllBlocksForLecture(lectureId)
                val newRevision = lecture.latestRevision + 1L
                val applier = PatchApplier(
                    lectureId = lectureId,
                    initialBlocks = existingBlocks,
                    newRevision = newRevision,
                    nowMs = clock(),
                    idGenerator = idGenerator,
                )

                val conflicts = applier.findCasConflicts(expectedRevisions, consolidatedOps)
                if (conflicts.isNotEmpty()) {
                    return@withTransaction CasCommitResult(
                        status = CasCommitStatus.ABORTED_CONFLICT,
                        lectureId = lectureId,
                        newRevision = null,
                        deltas = emptyList(),
                        conflictingBlockIds = conflicts,
                    )
                }

                val output = applier.applyAll(consolidatedOps)
                if (output.blocksToUpsert.isNotEmpty()) {
                    dao.upsertBlocks(output.blocksToUpsert)
                }
                dao.updateLectureRevision(lectureId, newRevision)

                CasCommitResult(
                    status = CasCommitStatus.COMMITTED,
                    lectureId = lectureId,
                    newRevision = newRevision,
                    deltas = output.deltas,
                    conflictingBlockIds = emptyList(),
                )
            }
        }

    override suspend fun applyUserEdit(
        lectureId: String,
        blockId: String,
        newType: BlockType?,
        newContentMd: String,
        codeLang: String?,
        clearCodeLang: Boolean,
    ): NoteBlock =
        database.useWriterConnection { transactor ->
            transactor.withTransaction(Transactor.SQLiteTransactionType.IMMEDIATE) {
                val lecture = dao.getLectureById(lectureId)
                    ?: throw IllegalArgumentException("Lecture not found: $lectureId")
                val existing = dao.getBlock(lectureId, blockId)
                    ?: throw IllegalArgumentException("Block not found: $blockId")
                require(existing.status != BlockStatus.RETRACTED.wireName) {
                    "Cannot edit retracted block: $blockId"
                }

                val newRevision = lecture.latestRevision + 1L
                val resolvedType = newType?.wireName ?: existing.type
                val normalizedIncomingLang = codeLang?.trim()?.takeIf {
                    it.isNotEmpty() && !it.equals("plaintext", ignoreCase = true)
                }
                val resolvedCodeLang = when {
                    resolvedType != BlockType.CODE.wireName -> null
                    clearCodeLang -> null
                    codeLang != null -> normalizedIncomingLang
                    else -> existing.codeLang
                }
                val updated = existing.copy(
                    type = resolvedType,
                    contentMd = newContentMd,
                    codeLang = resolvedCodeLang,
                    status = BlockStatus.USER_LOCKED.wireName,
                    revision = newRevision,
                    updatedAt = clock(),
                )
                dao.upsertBlock(updated)
                dao.updateLectureRevision(lectureId, newRevision)
                updated.toDomain()
            }
        }

    override suspend fun deleteUserBlock(lectureId: String, blockId: String) {
        database.useWriterConnection { transactor ->
            transactor.withTransaction(Transactor.SQLiteTransactionType.IMMEDIATE) {
                val lecture = dao.getLectureById(lectureId) ?: return@withTransaction
                val existing = dao.getBlock(lectureId, blockId) ?: return@withTransaction
                if (existing.status == BlockStatus.RETRACTED.wireName) return@withTransaction

                val newRevision = lecture.latestRevision + 1L
                val retracted = existing.copy(
                    status = BlockStatus.RETRACTED.wireName,
                    supersededBy = null,
                    revision = newRevision,
                    updatedAt = clock(),
                )
                dao.upsertBlock(retracted)
                dao.updateLectureRevision(lectureId, newRevision)
            }
        }
    }

    override suspend fun searchBlocks(query: String): List<SearchHit> {
        val ftsQuery = Fts5QueryBuilder.buildMatchQuery(query) ?: return emptyList()
        return querySearchHits(FTS5_SEARCH_SQL, ftsQuery)
    }

    override suspend fun searchTaskBlocks(): List<SearchHit> = querySearchHits(TASK_SEARCH_SQL)

    private suspend fun querySearchHits(sql: String, query: String? = null): List<SearchHit> {
        return database.useReaderConnection { connection ->
            connection.usePrepared(sql) { stmt ->
                if (query != null) stmt.bindText(1, query)
                val hits = mutableListOf<SearchHit>()
                while (stmt.step()) {
                    val blockId = stmt.getText(0)
                    val lectureId = stmt.getText(1)
                    val courseId = stmt.getText(2)
                    val lectureTitle = stmt.getText(3)
                    val courseTitle = stmt.getText(4)
                    val blockType = BlockType.fromWire(stmt.getText(5))
                    val snippet = stmt.getText(6)
                    val audioStartMs = stmt.getLong(7).coerceAtLeast(0L)
                    val rawRank = stmt.getDouble(8)
                    val safeRank = if (rawRank.isFinite()) rawRank else 0.0
                    if (blockId.isNotBlank() && lectureId.isNotBlank() && courseId.isNotBlank()) {
                        hits.add(
                            SearchHit(
                                blockId = blockId,
                                lectureId = lectureId,
                                courseId = courseId,
                                lectureTitle = lectureTitle,
                                courseTitle = courseTitle,
                                blockType = blockType,
                                snippet = snippet,
                                audioStartMs = audioStartMs,
                                rank = safeRank,
                            ),
                        )
                    }
                }
                hits
            }
        }
    }

    override suspend fun exportLectureMarkdown(lectureId: String): String {
        val snapshot = getLectureSnapshot(lectureId)
        return MarkdownExporter.export(snapshot.lecture.title, snapshot.blocks)
    }

    companion object {
        private const val MAX_CHUNK_RETRIES = 3
        private const val TASK_SEARCH_SQL = """
            SELECT b.id, b.lecture_id, l.course_id, l.title, c.title, b.type,
                   b.content_md, b.audio_start_ms, 0
            FROM blocks b
            INNER JOIN lectures l ON l.id = b.lecture_id
            INNER JOIN courses c ON c.id = l.course_id
            WHERE b.status != 'retracted' AND b.type IN ('paragraph', 'bullet', 'callout')
                AND (b.content_md LIKE '%[ ]%' OR b.content_md LIKE '%[x]%'
                     OR b.content_md LIKE '%&#91; &#93;%'
                     OR b.content_md LIKE '%&#91;x&#93;%'
                     OR b.content_md LIKE '%&#91;X&#93;%')
            ORDER BY b.updated_at DESC, b.id
            LIMIT 200
        """

        private val FTS5_SEARCH_SQL = """
            SELECT b.id, b.lecture_id, l.course_id, l.title AS lecture_title, c.title AS course_title,
                   b.type, snippet(blocks_fts, -1, '', '', '…', 16) AS snippet,
                   b.audio_start_ms, bm25(blocks_fts, 0.0, 0.0, 2.0, 1.0) AS rank
            FROM blocks_fts
            JOIN blocks b ON b.id = blocks_fts.block_id
            JOIN lectures l ON l.id = b.lecture_id
            JOIN courses c ON c.id = l.course_id
            WHERE blocks_fts MATCH ? AND b.status != 'retracted'
            ORDER BY rank ASC, b.updated_at DESC
            LIMIT 50
        """.trimIndent()
    }
}
