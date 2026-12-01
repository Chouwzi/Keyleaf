package com.voicenote.store.logic

import com.voicenote.core.model.BlockStatus
import com.voicenote.core.model.BlockType
import com.voicenote.core.model.CalloutKind
import com.voicenote.core.model.NoteBlock
import kotlin.test.Test
import kotlin.test.assertFalse
import kotlin.test.assertTrue

class MarkdownExporterTest {

    private fun block(
        id: String,
        sortKey: String,
        type: BlockType,
        contentMd: String,
        codeLang: String? = null,
        calloutKind: CalloutKind? = null,
        audioStartMs: Long = 0L,
        audioEndMs: Long = 1_000L,
        status: BlockStatus = BlockStatus.STABLE,
    ) = NoteBlock(
        id = id,
        lectureId = "lec_1",
        sortKey = sortKey,
        type = type,
        contentMd = contentMd,
        codeLang = codeLang,
        calloutKind = calloutKind,
        audioStartMs = audioStartMs,
        audioEndMs = audioEndMs,
        status = status,
        updatedAt = 1_000L,
    )

    @Test
    fun exportsHeadingsParagraphsListsCalloutsCodeMathDividersAndBookmarks() {
        val blocks = listOf(
            block("b1", "a1", BlockType.H1, "Algorithms"),
            block("b2", "a2", BlockType.H2, "Asymptotic Bounds"),
            block("b3", "a3", BlockType.H3, "Big-O Notation"),
            block("b4", "a4", BlockType.PARAGRAPH, "Use **binary search** with `O(log n)` and [notes](https://example.com)."),
            block("b5", "a5", BlockType.BULLET, "First item"),
            block("b6", "a6", BlockType.NUMBERED, "Step one"),
            block("b7", "a7", BlockType.CALLOUT, "Upper bound on growth.", calloutKind = CalloutKind.DEFINITION),
            block("b8", "a8", BlockType.CALLOUT, "Watch off-by-one.", calloutKind = CalloutKind.WARNING),
            block("b9", "a9", BlockType.CALLOUT, "Memorize recurrence.", calloutKind = CalloutKind.EXAM_TIP),
            block("b10", "b1", BlockType.CALLOUT, "Check base case.", calloutKind = CalloutKind.NOTE),
            block("b11", "b2", BlockType.CODE, "fun fib(n: Int) = n", codeLang = "kotlin"),
            block("b12", "b3", BlockType.MATH, "T(n) = 2T(n/2) + O(n)"),
            block("b13", "b4", BlockType.DIVIDER, "---"),
            block("b14", "b5", BlockType.AUDIO_BOOKMARK, "Missed formula here", audioStartMs = 65_000L, audioEndMs = 70_000L),
        )

        val md = MarkdownExporter.export(lectureTitle = "Lecture 1", blocks = blocks)

        assertTrue(md.contains("# Lecture 1"))
        assertTrue(md.contains("# Algorithms"))
        assertTrue(md.contains("## Asymptotic Bounds"))
        assertTrue(md.contains("### Big-O Notation"))
        assertTrue(md.contains("Use **binary search** with `O(log n)` and [notes](https://example.com)."))
        assertTrue(md.contains("- First item"))
        assertTrue(md.contains("1. Step one"))
        assertTrue(md.contains("> **Definition:** Upper bound on growth."))
        assertTrue(md.contains("> **Warning:** Watch off-by-one."))
        assertTrue(md.contains("> **Exam Tip:** Memorize recurrence."))
        assertTrue(md.contains("> **Note:** Check base case."))
        assertTrue(md.contains("```kotlin\nfun fib(n: Int) = n\n```"))
        assertTrue(md.contains("$$\nT(n) = 2T(n/2) + O(n)\n$$"))
        assertTrue(md.contains("---"))
        assertTrue(md.contains("[01:05]"))
        assertTrue(md.contains("Missed formula here"))
    }

    @Test
    fun excludesRetractedBlocksFromExportedMarkdown() {
        val blocks = listOf(
            block("b1", "a1", BlockType.PARAGRAPH, "Visible line", status = BlockStatus.DRAFT),
            block("b2", "a2", BlockType.PARAGRAPH, "Retracted mistake", status = BlockStatus.RETRACTED),
            block("b3", "a3", BlockType.PARAGRAPH, "User locked line", status = BlockStatus.USER_LOCKED),
        )

        val md = MarkdownExporter.export(lectureTitle = "CS101", blocks = blocks)

        assertTrue(md.contains("Visible line"))
        assertTrue(md.contains("User locked line"))
        assertFalse(md.contains("Retracted mistake"))
    }

    @Test
    fun handlesCodeWithoutLangAndAlreadyFencedMathWithoutDoubleWrapping() {
        val blocks = listOf(
            block("b1", "a1", BlockType.CODE, "echo hi", codeLang = null),
            block("b2", "a2", BlockType.MATH, "$$\nx^2 + y^2 = z^2\n$$"),
            block("b3", "a3", BlockType.MATH, "\$a + b\$"),
        )

        val md = MarkdownExporter.export(lectureTitle = "Math", blocks = blocks)

        assertTrue(md.contains("```\necho hi\n```"))
        assertFalse(md.contains("$$\n$$"))
        assertTrue(md.contains("\$a + b\$"))
    }

    @Test
    fun usesDynamicBacktickFenceLongerThanNestedBackticksInCodeBlock() {
        val blocks = listOf(
            block("b1", "a1", BlockType.CODE, "```kotlin\nval x = 1\n```", codeLang = "markdown"),
        )

        val md = MarkdownExporter.export(lectureTitle = "", blocks = blocks)

        assertTrue(md.contains("````markdown\n```kotlin\nval x = 1\n```\n````"))
    }

    @Test
    fun doesNotEmitBrokenBareDollarFenceForEmptyMathMarkers() {
        val blocks = listOf(
            block("b1", "a1", BlockType.MATH, "$$"),
            block("b2", "a2", BlockType.MATH, "$"),
            block("b3", "a3", BlockType.MATH, "\$x\$"),
            block("b4", "a4", BlockType.MATH, "$\$y$$"),
        )

        val md = MarkdownExporter.export(lectureTitle = "Math Edge", blocks = blocks)

        assertFalse(md.lines().any { it.trim() == "$$" || it.trim() == "$" })
        assertTrue(md.contains("\$x\$"))
        assertTrue(md.contains("$\$y$$"))
    }

    @Test
    fun ignoresWhitespaceFencedAndRepeatedDollarMathAndSanitizesCodeLang() {
        val degenerateMath = listOf(
            block("m1", "a1", BlockType.MATH, "$ $"),
            block("m2", "a2", BlockType.MATH, "$\$   $$"),
            block("m3", "a3", BlockType.MATH, "$$$"),
            block("m4", "a4", BlockType.MATH, "$$$$"),
            block("m5", "a5", BlockType.MATH, "$\n\t $"),
            block("m6", "a6", BlockType.MATH, "$$\n   \n$$"),
        )
        assertTrue(MarkdownExporter.export(lectureTitle = "", blocks = degenerateMath).isEmpty())

        val codeBlocks = listOf(
            block("c1", "a1", BlockType.CODE, "x = 1", codeLang = "kotlin\n```"),
            block("c2", "a2", BlockType.CODE, "y = 2", codeLang = "  ``py\r\n```ignored"),
        )
        val md = MarkdownExporter.export(lectureTitle = "", blocks = codeBlocks)
        assertTrue(md.contains("```kotlin\nx = 1\n```"))
        assertTrue(md.contains("```py\ny = 2\n```"))
        assertFalse(md.contains("```kotlin\n```\nx = 1"))
        assertFalse(md.contains("ignored"))
    }
}
