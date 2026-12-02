package com.voicenote.core.port

import com.voicenote.core.model.BlockType
import com.voicenote.core.model.CasCommitResult
import com.voicenote.core.model.ChunkOutboxItem
import com.voicenote.core.model.Course
import com.voicenote.core.model.Lecture
import com.voicenote.core.model.LectureSnapshot
import com.voicenote.core.model.LectureStatus
import com.voicenote.core.model.NoteBlock
import com.voicenote.core.model.PatchCommitResult
import com.voicenote.core.model.SanitizedBlockMutation
import com.voicenote.core.model.SearchHit

interface NotebookRepository {
    suspend fun createCourse(title: String, colorHex: String, glossaryHint: String): Course
    suspend fun updateCourse(course: Course)
    suspend fun deleteCourse(courseId: String)
    suspend fun listCourses(): List<Course>

    suspend fun createLecture(courseId: String, title: String, audioPath: String): Lecture
    suspend fun updateLectureStatus(lectureId: String, status: LectureStatus, durationMs: Long)
    suspend fun deleteLecture(lectureId: String)
    suspend fun listLectures(courseId: String): List<Lecture>
    suspend fun getLectureSnapshot(lectureId: String): LectureSnapshot

    suspend fun enqueueAudioChunk(
        lectureId: String,
        seq: Long,
        filePath: String,
        startMs: Long,
        endMs: Long,
        overlapMs: Int,
    )

    suspend fun listPendingChunks(lectureId: String): List<ChunkOutboxItem>
    suspend fun markChunksAcked(chunkIds: List<String>)
    suspend fun recordChunkFailure(chunkId: String, error: String): Int

    suspend fun commitLivePatchBatch(
        lectureId: String,
        ops: List<SanitizedBlockMutation>,
        rawTranscript: String,
    ): PatchCommitResult

    suspend fun tryConsolidateWithCas(
        lectureId: String,
        expectedRevisions: Map<String, Long>,
        consolidatedOps: List<SanitizedBlockMutation>,
    ): CasCommitResult

    suspend fun applyUserEdit(
        lectureId: String,
        blockId: String,
        newType: BlockType?,
        newContentMd: String,
        codeLang: String?,
        clearCodeLang: Boolean = false,
    ): NoteBlock

    suspend fun deleteUserBlock(lectureId: String, blockId: String)
    suspend fun searchBlocks(query: String): List<SearchHit>
    suspend fun exportLectureMarkdown(lectureId: String): String
}
