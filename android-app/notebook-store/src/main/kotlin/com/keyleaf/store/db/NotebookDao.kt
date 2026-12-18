package com.keyleaf.store.db

import androidx.room.Dao
import androidx.room.Insert
import androidx.room.OnConflictStrategy
import androidx.room.Query
import androidx.room.Update

@Dao
internal interface NotebookDao {
    // Courses
    @Insert(onConflict = OnConflictStrategy.ABORT)
    suspend fun insertCourse(course: CourseEntity)

    @Update
    suspend fun updateCourse(course: CourseEntity)

    @Query("DELETE FROM courses WHERE id = :courseId")
    suspend fun deleteCourseById(courseId: String)

    @Query("SELECT * FROM courses ORDER BY created_at ASC, id ASC")
    suspend fun listCourses(): List<CourseEntity>

    // Lectures
    @Insert(onConflict = OnConflictStrategy.ABORT)
    suspend fun insertLecture(lecture: LectureEntity)

    @Query("SELECT * FROM lectures WHERE id = :lectureId LIMIT 1")
    suspend fun getLectureById(lectureId: String): LectureEntity?

    @Query("SELECT * FROM lectures WHERE course_id = :courseId ORDER BY started_at ASC, id ASC")
    suspend fun listLecturesByCourse(courseId: String): List<LectureEntity>

    @Query("UPDATE lectures SET status = :status, duration_ms = :durationMs, ended_at = :endedAt WHERE id = :lectureId")
    suspend fun updateLectureStatus(lectureId: String, status: String, durationMs: Long, endedAt: Long?)

    @Query("UPDATE lectures SET title = :title WHERE id = :lectureId")
    suspend fun updateLectureTitle(lectureId: String, title: String): Int

    @Query("UPDATE lectures SET latest_revision = :revision WHERE id = :lectureId")
    suspend fun updateLectureRevision(lectureId: String, revision: Long)

    @Query("DELETE FROM lectures WHERE id = :lectureId")
    suspend fun deleteLectureById(lectureId: String)

    // Blocks
    @Query("SELECT * FROM blocks WHERE lecture_id = :lectureId ORDER BY sort_key ASC, id ASC")
    suspend fun listAllBlocksForLecture(lectureId: String): List<BlockEntity>

    @Query("SELECT * FROM blocks WHERE lecture_id = :lectureId AND status != 'retracted' ORDER BY sort_key ASC, id ASC")
    suspend fun listActiveBlocksForLecture(lectureId: String): List<BlockEntity>

    @Query("""
        SELECT * FROM blocks
        WHERE lecture_id = :lectureId AND (status != 'retracted' OR superseded_by IS NOT NULL)
        ORDER BY sort_key ASC, id ASC
    """)
    suspend fun listBlocksWithReplacementHistory(lectureId: String): List<BlockEntity>

    @Query("SELECT * FROM blocks WHERE id = :blockId AND lecture_id = :lectureId LIMIT 1")
    suspend fun getBlock(lectureId: String, blockId: String): BlockEntity?

    @Insert(onConflict = OnConflictStrategy.REPLACE)
    suspend fun upsertBlock(block: BlockEntity)

    @Insert(onConflict = OnConflictStrategy.REPLACE)
    suspend fun upsertBlocks(blocks: List<BlockEntity>)

    @Query("DELETE FROM blocks WHERE lecture_id = :lectureId")
    suspend fun deleteBlocksForLecture(lectureId: String)

    @Query("DELETE FROM blocks WHERE lecture_id IN (SELECT id FROM lectures WHERE course_id = :courseId)")
    suspend fun deleteBlocksForCourse(courseId: String)

    // Outbox
    @Insert(onConflict = OnConflictStrategy.REPLACE)
    suspend fun insertOutboxChunk(chunk: ChunkOutboxEntity)

    @Query("SELECT * FROM chunk_outbox WHERE lecture_id = :lectureId AND status IN ('PENDING', 'IN_FLIGHT') ORDER BY seq ASC")
    suspend fun listPendingChunks(lectureId: String): List<ChunkOutboxEntity>

    @Query("SELECT COUNT(*) FROM chunk_outbox WHERE lecture_id = :lectureId AND status IN ('PENDING', 'IN_FLIGHT')")
    suspend fun countPendingChunks(lectureId: String): Int

    @Query("SELECT * FROM chunk_outbox WHERE id = :chunkId LIMIT 1")
    suspend fun getOutboxChunkById(chunkId: String): ChunkOutboxEntity?

    @Query("UPDATE chunk_outbox SET status = 'DONE' WHERE id IN (:chunkIds)")
    suspend fun markChunksAcked(chunkIds: List<String>)

    @Query("UPDATE chunk_outbox SET retry_count = :retryCount, last_error = :error, status = :status WHERE id = :chunkId")
    suspend fun updateChunkFailure(chunkId: String, retryCount: Int, error: String, status: String)
}
