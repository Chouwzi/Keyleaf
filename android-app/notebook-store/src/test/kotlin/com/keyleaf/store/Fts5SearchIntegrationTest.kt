package com.keyleaf.store

import com.keyleaf.core.model.BlockType
import com.keyleaf.core.model.SanitizedBlockMutation
import com.keyleaf.store.db.NotebookDatabase
import kotlinx.coroutines.test.runTest
import org.junit.Rule
import org.junit.rules.TemporaryFolder
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue

class Fts5SearchIntegrationTest {

    @get:Rule
    val tempFolder = TemporaryFolder()

    @Test
    fun taskSearchReturnsFullMarkdownFromEditableNoteBlocks() = runTest {
        val db = NotebookDatabase.openInMemory()
        try {
            val repo = RoomNotebookRepository(db)
            val course = repo.createCourse("Study", "#2563EB", "")
            val lecture = repo.createLecture(course.id, "Lecture", "/data/lecture.ogg")
            val markdown = "Introduction " + "text ".repeat(50) + "\n- [ ] Review notes\n- [X] Set deadline"
            fun append(id: String, type: BlockType, content: String) =
                SanitizedBlockMutation.AppendBlock(id, type, content, audioStartMs = 0L, audioEndMs = 0L)
            val result = repo.commitLivePatchBatch(
                lecture.id,
                listOf(
                    append("task", BlockType.PARAGRAPH, markdown),
                    append("false-positive-numeric", BlockType.PARAGRAPH, "Escaped marker &#91;1&#93; is not a task"),
                    append("false-positive-letter", BlockType.PARAGRAPH, "Escaped marker &#91;a&#93; is not a task"),
                    append("code", BlockType.CODE, "- [ ] Example"),
                    append("retracted", BlockType.PARAGRAPH, "- [ ] Removed"),
                    SanitizedBlockMutation.RetractBlock(targetBlockId = "retracted"),
                ),
                "",
            )
            val hit = repo.searchTaskBlocks().single()
            assertEquals(result.idMappings.getValue("task"), hit.blockId)
            assertEquals(markdown, hit.snippet)
        } finally {
            db.close()
        }
    }

    @Test
    fun searchesVietnameseAccentedAndUnaccentedIncludingDStrokeWithBm25Ranking() = runTest {
        val db = NotebookDatabase.openInMemory()
        try {
            val repo = RoomNotebookRepository(db)
            val course = repo.createCourse("Giải thuật", "#2563EB", "đệ quy, quy hoạch động")
            val lec = repo.createLecture(course.id, "Bài 2: Đệ quy", "/data/lec2.ogg")

            val res = repo.commitLivePatchBatch(
                lec.id,
                listOf(
                    SanitizedBlockMutation.AppendBlock(
                        tempId = "weak",
                        type = BlockType.PARAGRAPH,
                        contentMd = "Giới thiệu khái niệm cơ bản về giải thuật đệ quy.",
                        audioStartMs = 1000L,
                        audioEndMs = 3000L,
                    ),
                    SanitizedBlockMutation.AppendBlock(
                        tempId = "strong",
                        type = BlockType.H2,
                        contentMd = "Đệ quy và đệ quy đuôi: định nghĩa đệ quy",
                        audioStartMs = 5000L,
                        audioEndMs = 8000L,
                    ),
                    SanitizedBlockMutation.AppendBlock(
                        tempId = "retracted",
                        type = BlockType.PARAGRAPH,
                        contentMd = "Đệ quy bị xóa bỏ",
                        audioStartMs = 8000L,
                        audioEndMs = 9000L,
                    ),
                    SanitizedBlockMutation.RetractBlock(targetBlockId = "retracted"),
                ),
                "đệ quy",
            )
            val strongId = res.idMappings.getValue("strong")
            val weakId = res.idMappings.getValue("weak")

            // Unaccented ASCII search with đ -> d folding
            val hitsAscii = repo.searchBlocks("de quy")
            assertEquals(2, hitsAscii.size)
            assertEquals(strongId, hitsAscii[0].blockId)
            assertEquals(weakId, hitsAscii[1].blockId)
            assertTrue(hitsAscii.all { it.blockId.isNotBlank() && it.lectureId.isNotBlank() && it.courseId.isNotBlank() })
            assertTrue(hitsAscii.all { it.rank.isFinite() })

            // Accented search
            val hitsAccented = repo.searchBlocks("đệ quy")
            assertEquals(2, hitsAccented.size)
            assertEquals(strongId, hitsAccented[0].blockId)

            // Capital Đ search
            val hitsDinh = repo.searchBlocks("Định nghĩa")
            assertEquals(listOf(strongId), hitsDinh.map { it.blockId })
        } finally {
            db.close()
        }
    }

    @Test
    fun searchesTechnicalNotationAndSurvivesPathologicalQueriesOnFileBackedWalDb() = runTest {
        val dbDir = tempFolder.newFolder("fts_wal")
        val db = NotebookDatabase.openFile(TestDatabaseContext(dbDir), "fts_wal.db")
        try {
            val repo = RoomNotebookRepository(db)
            val course = repo.createCourse("C++ & Algorithms", "#16A34A", "std::vector, nullptr")
            val lec = repo.createLecture(course.id, "Pointers & Complexity", "/data/cpp.ogg")

            val init = repo.commitLivePatchBatch(
                lec.id,
                listOf(
                    SanitizedBlockMutation.AppendBlock(
                        tempId = "bigO",
                        type = BlockType.PARAGRAPH,
                        contentMd = "Binary search runs in O(log n) time.",
                        audioStartMs = 1000L,
                        audioEndMs = 2000L,
                    ),
                    SanitizedBlockMutation.AppendBlock(
                        tempId = "cpp",
                        type = BlockType.CODE,
                        contentMd = "std::vector<int>* ptr = nullptr; // C++ note",
                        codeLang = "cpp",
                        audioStartMs = 2000L,
                        audioEndMs = 4000L,
                    ),
                ),
                "O(log n) std::vector nullptr C++",
            )
            val bigOId = init.idMappings.getValue("bigO")
            val cppId = init.idMappings.getValue("cpp")

            assertEquals(listOf(bigOId), repo.searchBlocks("O(log n)").map { it.blockId })
            assertEquals(listOf(cppId), repo.searchBlocks("std::vector").map { it.blockId })
            assertEquals(listOf(cppId), repo.searchBlocks("nullptr").map { it.blockId })
            assertEquals(listOf(cppId), repo.searchBlocks("C++").map { it.blockId })

            // Pathological FTS5 syntax inputs must return empty list without throwing
            for (bad in listOf("", "   ", "---", "=", "\"\"", "()", "AND OR NOT", "\u0000\u0001")) {
                assertTrue(repo.searchBlocks(bad).isEmpty(), "Expected empty for '$bad'")
            }

            // NUL control char inside alphanumeric query must not throw SQLException
            assertTrue(repo.searchBlocks("abc\u0000def").isEmpty())
            assertEquals(listOf(cppId), repo.searchBlocks("null\u0000ptr").map { it.blockId })

            // User edit updates FTS5 and removes old term
            repo.applyUserEdit(lec.id, bigOId, null, "Heap sort runs in O(n log n) time.", null)
            assertTrue(repo.searchBlocks("Binary search").isEmpty())
            assertEquals(listOf(bigOId), repo.searchBlocks("Heap sort").map { it.blockId })
        } finally {
            db.close()
        }
    }
}
