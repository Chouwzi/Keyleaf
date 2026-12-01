package com.voicenote.store

import android.content.Context
import android.content.ContextWrapper
import com.voicenote.core.model.BlockStatus
import com.voicenote.core.model.BlockType
import com.voicenote.core.model.Course
import com.voicenote.core.model.LectureStatus
import com.voicenote.core.model.SanitizedBlockMutation
import com.voicenote.store.db.NotebookDatabase
import kotlinx.coroutines.test.runTest
import org.junit.Rule
import org.junit.rules.TemporaryFolder
import java.io.File
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertTrue

internal class TestDatabaseContext(private val dbDir: File) : ContextWrapper(null) {
    override fun getApplicationContext(): Context = this
    override fun getDatabasePath(name: String): File = File(dbDir, name)
}

class RoomNotebookRepositoryCrudTest {

    @get:Rule
    val tempFolder = TemporaryFolder()

    @Test
    fun courseCrudCreateListUpdateAndCascadeDelete() = runTest {
        val db = NotebookDatabase.openInMemory()
        try {
            val repo = RoomNotebookRepository(db)
            val c1 = repo.createCourse("Algorithms", "#2563EB", "DFS, BFS, Dijkstra")
            val c2 = repo.createCourse("Operating Systems", "#16A34A", "mutex, semaphore")

            val listed = repo.listCourses()
            assertEquals(2, listed.size)
            assertEquals(setOf(c1.id, c2.id), listed.map { it.id }.toSet())

            val updated = Course(
                id = c1.id,
                title = "Algorithms & Data Structures",
                colorHex = "#1D4ED8",
                glossaryHint = "dynamic programming",
                createdAt = c1.createdAt,
                updatedAt = c1.updatedAt + 100L,
            )
            repo.updateCourse(updated)
            assertEquals("Algorithms & Data Structures", repo.listCourses().first { it.id == c1.id }.title)

            val lec = repo.createLecture(c1.id, "Week 1", "/data/w1.ogg")
            repo.enqueueAudioChunk(lec.id, 0L, "/data/c0.ogg", 0L, 5000L, 0)
            repo.commitLivePatchBatch(
                lectureId = lec.id,
                ops = listOf(
                    SanitizedBlockMutation.AppendBlock(
                        type = BlockType.PARAGRAPH,
                        contentMd = "UniqueSearchTokenDijkstra",
                        audioStartMs = 0L,
                        audioEndMs = 2000L,
                    ),
                ),
                rawTranscript = "Dijkstra",
            )
            assertEquals(1, repo.searchBlocks("UniqueSearchTokenDijkstra").size)

            repo.deleteCourse(c1.id)
            assertEquals(listOf(c2.id), repo.listCourses().map { it.id })
            assertTrue(repo.listLectures(c1.id).isEmpty())
            assertTrue(repo.listPendingChunks(lec.id).isEmpty())
            assertTrue(repo.searchBlocks("UniqueSearchTokenDijkstra").isEmpty())
        } finally {
            db.close()
        }
    }

    @Test
    fun lectureCrudAndStatusTransitionsWorkAndCascadeDeleteBlocks() = runTest {
        val db = NotebookDatabase.openInMemory()
        try {
            val repo = RoomNotebookRepository(db)
            val course = repo.createCourse("Compilers", "#9333EA", "AST, LL(1)")
            val lec = repo.createLecture(course.id, "Lexing", "/data/lex.ogg")

            assertEquals(LectureStatus.RECORDING, lec.status)
            assertEquals(listOf(lec.id), repo.listLectures(course.id).map { it.id })

            repo.updateLectureStatus(lec.id, LectureStatus.PAUSED, 12_500L)
            val paused = repo.getLectureSnapshot(lec.id).lecture
            assertEquals(LectureStatus.PAUSED, paused.status)
            assertEquals(12_500L, paused.durationMs)

            repo.updateLectureStatus(lec.id, LectureStatus.COMPLETED, 45_000L)
            val completed = repo.getLectureSnapshot(lec.id).lecture
            assertEquals(LectureStatus.COMPLETED, completed.status)
            assertEquals(45_000L, completed.durationMs)
            assertNotNull(completed.endedAt)
            assertTrue(completed.endedAt!! >= completed.startedAt)

            repo.commitLivePatchBatch(
                lectureId = lec.id,
                ops = listOf(
                    SanitizedBlockMutation.AppendBlock(
                        type = BlockType.PARAGRAPH,
                        contentMd = "TokenLexemeCascade",
                        audioStartMs = 0L,
                        audioEndMs = 1000L,
                    ),
                ),
                rawTranscript = "lexeme",
            )
            repo.deleteLecture(lec.id)
            assertTrue(repo.listLectures(course.id).isEmpty())
            assertTrue(repo.searchBlocks("TokenLexemeCascade").isEmpty())
        } finally {
            db.close()
        }
    }

    @Test
    fun outboxEnqueuePendingAckAndThreeRetryBookmarkTransition() = runTest {
        val db = NotebookDatabase.openInMemory()
        try {
            val repo = RoomNotebookRepository(db)
            val course = repo.createCourse("Networks", "#0EA5E9", "TCP")
            val lec = repo.createLecture(course.id, "TCP Basics", "/data/tcp.ogg")

            repo.enqueueAudioChunk(lec.id, 2L, "/data/c2.ogg", 10_000L, 15_000L, 0)
            repo.enqueueAudioChunk(lec.id, 0L, "/data/c0.ogg", 0L, 5_000L, 0)
            repo.enqueueAudioChunk(lec.id, 1L, "/data/c1.ogg", 5_000L, 10_000L, 500)

            val pending = repo.listPendingChunks(lec.id)
            assertEquals(listOf(0L, 1L, 2L), pending.map { it.seq })
            assertEquals(3, repo.getLectureSnapshot(lec.id).pendingOutboxCount)

            repo.markChunksAcked(listOf(pending[0].id))
            assertEquals(listOf(1L, 2L), repo.listPendingChunks(lec.id).map { it.seq })
            assertEquals(2, repo.getLectureSnapshot(lec.id).pendingOutboxCount)

            val failingId = pending[1].id
            assertEquals(1, repo.recordChunkFailure(failingId, "timeout 1"))
            assertEquals(2, repo.recordChunkFailure(failingId, "timeout 2"))
            assertTrue(repo.listPendingChunks(lec.id).any { it.id == failingId })

            // 3rd failure marks chunk BOOKMARKED and removes it from active pending queue
            assertEquals(3, repo.recordChunkFailure(failingId, "timeout 3"))
            assertFalse(repo.listPendingChunks(lec.id).any { it.id == failingId })
            assertEquals(1, repo.getLectureSnapshot(lec.id).pendingOutboxCount)
        } finally {
            db.close()
        }
    }

    @Test
    fun snapshotExcludesRetractedAndFileBackedWalPersistsAcrossReopen() = runTest {
        val dbDir = tempFolder.newFolder("wal_db")
        val ctx = TestDatabaseContext(dbDir)

        val db1 = NotebookDatabase.openFile(ctx, "voicenote_test.db")
        val lectureId: String
        try {
            val repo1 = RoomNotebookRepository(db1)
            val course = repo1.createCourse("Databases", "#F59E0B", "WAL, B-Tree")
            val lec = repo1.createLecture(course.id, "Write Ahead Log", "/data/wal.ogg")
            lectureId = lec.id

            val commit = repo1.commitLivePatchBatch(
                lectureId = lec.id,
                ops = listOf(
                    SanitizedBlockMutation.AppendBlock(
                        tempId = "t1",
                        type = BlockType.H1,
                        contentMd = "WAL Overview",
                        audioStartMs = 0L,
                        audioEndMs = 1000L,
                        targetStatus = BlockStatus.STABLE,
                    ),
                    SanitizedBlockMutation.AppendBlock(
                        tempId = "t2",
                        type = BlockType.PARAGRAPH,
                        contentMd = "Temporary draft",
                        audioStartMs = 1000L,
                        audioEndMs = 2000L,
                    ),
                    SanitizedBlockMutation.RetractBlock(
                        targetBlockId = "t2",
                        reason = "noise",
                    ),
                ),
                rawTranscript = "WAL overview",
            )
            assertEquals(1L, commit.newRevision)
        } finally {
            db1.close()
        }

        // Reopen real WAL file database from disk
        val db2 = NotebookDatabase.openFile(ctx, "voicenote_test.db")
        try {
            val repo2 = RoomNotebookRepository(db2)
            val snapshot = repo2.getLectureSnapshot(lectureId)
            assertEquals(1, snapshot.blocks.size)
            assertEquals("WAL Overview", snapshot.blocks.single().contentMd)
            assertEquals(1L, snapshot.latestRevision)
            assertEquals(1, repo2.searchBlocks("WAL Overview").size)

            val exported = repo2.exportLectureMarkdown(lectureId)
            assertTrue(exported.contains("# Write Ahead Log"))
            assertTrue(exported.contains("# WAL Overview"))
            assertFalse(exported.contains("Temporary draft"))
        } finally {
            db2.close()
        }
    }
}
