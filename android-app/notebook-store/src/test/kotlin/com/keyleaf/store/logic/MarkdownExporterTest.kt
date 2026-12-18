package com.keyleaf.store.logic

import com.keyleaf.core.model.BlockStatus
import com.keyleaf.core.model.BlockType
import com.keyleaf.core.model.CalloutKind
import com.keyleaf.core.model.NoteBlock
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

    @Test
    fun stripsLeadingHashesFromHeadingsWithoutDuplication() {
        val blocks = listOf(
            block("h1", "a1", BlockType.H1, "# Intro"),
            block("h2", "a2", BlockType.H2, "## Details"),
            block("h3", "a3", BlockType.H3, "### Edge Cases"),
        )

        val md = MarkdownExporter.export(lectureTitle = "", blocks = blocks)

        assertTrue(md.contains("# Intro"))
        assertTrue(md.contains("## Details"))
        assertTrue(md.contains("### Edge Cases"))
        assertFalse(md.contains("# #"))
        assertFalse(md.contains("## ##"))
        assertFalse(md.contains("### ###"))
    }

    @Test
    fun exportsNestedMixedListsMultiLineBareBulletsAndDepthCapCleanly() {
        val deepBullet = listOf(
            "- L1",
            "  - L2",
            "    - L3",
            "      - L4",
            "        - L5",
            "          - L6",
            "            - L7",
        ).joinToString("\n")
        val blocks = listOf(
            block(
                "b1",
                "a1",
                BlockType.BULLET,
                "- Parent\n  - Child A\n    - Grandchild\n  - Child B\n- Sibling",
            ),
            block(
                "b2",
                "a2",
                BlockType.BULLET,
                "Alpha\nBeta",
            ),
            block(
                "b3",
                "a3",
                BlockType.BULLET,
                "• Unicode parent\n    • Deep child\n  • Mid child",
            ),
            block(
                "b4",
                "a4",
                BlockType.NUMBERED,
                "1) Step one\n  - Sub-bullet note\n  - Second note\n2) Step two",
            ),
            block("b5", "a5", BlockType.BULLET, deepBullet),
        )

        val md = MarkdownExporter.export(lectureTitle = "", blocks = blocks)

        assertTrue(
            md.contains("- Parent\n  - Child A\n    - Grandchild\n  - Child B\n- Sibling"),
            "Nested bullet hierarchy corrupted:\n$md",
        )
        assertTrue(
            md.contains("- Alpha\n- Beta"),
            "Multi-line bare bullets must export as sibling bullets:\n$md",
        )
        assertTrue(
            md.contains("- Unicode parent\n  - Deep child\n  - Mid child"),
            "Unicode bullets and dedent-to-intermediate failed:\n$md",
        )
        assertTrue(
            md.contains("1. Step one\n  - Sub-bullet note\n  - Second note\n2. Step two"),
            "Mixed ordered + nested bullet failed:\n$md",
        )
        // Depth 7 clamped at MAX_LIST_NESTING_DEPTH = 6 (max indent = 5 * 2 = 10 spaces)
        assertTrue(
            md.contains("          - L6\n          - L7"),
            "Depth cap at 6 not enforced:\n$md",
        )
    }

    @Test
    fun continuesNumberedListsAcrossConsecutiveBlocksAndResetsAfterHeading() {
        val blocks = listOf(
            block("n1", "a1", BlockType.NUMBERED, "1. Init\n2. Parse"),
            block("n2", "a2", BlockType.NUMBERED, "1. Verify\n  - Check bounds"),
            block("n3", "a3", BlockType.NUMBERED, "1. Emit"),
            block("h2", "a4", BlockType.H2, "## Next Section"),
            block("n4", "a5", BlockType.NUMBERED, "4. Resume from four"),
            block("n5", "a6", BlockType.NUMBERED, "1. Continue to five"),
        )

        val md = MarkdownExporter.export(lectureTitle = "", blocks = blocks)

        assertTrue(md.contains("1. Init\n2. Parse"), "First numbered block failed:\n$md")
        assertTrue(md.contains("3. Verify\n  - Check bounds"), "Continuous numbering after multi-item block failed:\n$md")
        assertTrue(md.contains("4. Emit"), "Nested sub-bullet must not inflate top-level numbering:\n$md")
        assertTrue(md.contains("## Next Section"), "Heading failed:\n$md")
        assertTrue(md.contains("4. Resume from four"), "Explicit non-1 start after heading failed:\n$md")
        assertTrue(md.contains("5. Continue to five"), "Continuation after explicit start failed:\n$md")
    }

    @Test
    fun dr09CollapsesMultilineHeadingsAndSkipsDegenerateHashOnlyHeadings() {
        val blocks = listOf(
            block("h_ml", "a1", BlockType.H2, "## Line 1\nLine 2"),
            block("h_empty", "a2", BlockType.H2, "##   "),
            block("p1", "a3", BlockType.PARAGRAPH, "Body text"),
        )

        val md = MarkdownExporter.export(lectureTitle = "", blocks = blocks)

        assertTrue(md.contains("## Line 1 Line 2"), "Multiline heading must collapse newlines:\n$md")
        assertFalse(md.contains("## Line 1\nLine 2"), "Heading newline breakout detected:\n$md")
        assertFalse(md.contains("## ##"), "Degenerate ## heading must not duplicate hashes:\n$md")
        assertFalse(md.lines().any { it.trim() == "##" }, "Blank degenerate heading must be omitted:\n$md")
        assertTrue(md.contains("Body text"))
    }

    @Test
    fun handlesBareCrAndUnicodeLineTerminatorsInHeadingsAndLists() {
        val blocks = listOf(
            block("h_u", "a1", BlockType.H2, "## First\rSecond\u0085Third\u2028Fourth"),
            block("l_u", "a2", BlockType.NUMBERED, "1. Step A\r  - Sub A\u20282. Step B\u20293. Step C"),
        )

        val md = MarkdownExporter.export(lectureTitle = "", blocks = blocks)

        assertTrue(md.contains("## First Second Third Fourth"), md)
        assertTrue(md.contains("1. Step A\n  - Sub A\n2. Step B\n3. Step C"), md)
        assertFalse(md.contains('\r'))
    }

    @Test
    fun dr4ExportsEmptyParentListMarkersAndUnicodeSeparatedHeadingsWithoutDuplication() {
        val blocks = listOf(
            block("h_u1", "a1", BlockType.H2, "##\u2028Title"),
            block("h_u2", "a2", BlockType.H2, "\u2028## Leading"),
            block("h_u3", "a3", BlockType.H3, "\u0085###\u2029Sub"),
            block("h_blank", "a4", BlockType.H2, "##\u2028"),
            block("b_empty_parent", "a5", BlockType.BULLET, "- \n  - Child"),
            block("n_empty_parent", "a6", BlockType.NUMBERED, "5. \n  - Sub"),
            block("p_sep", "a7", BlockType.PARAGRAPH, "Break"),
            block("n_one_empty", "a8", BlockType.NUMBERED, "1. \n  - Nested"),
        )

        val md = MarkdownExporter.export(lectureTitle = "", blocks = blocks)

        assertTrue(md.contains("## Title"), md)
        assertTrue(md.contains("## Leading"), md)
        assertTrue(md.contains("### Sub"), md)
        assertFalse(md.contains("## ##"), md)
        assertFalse(md.contains("### ###"), md)
        assertFalse(md.lines().any { it.trim() == "##" }, md)
        assertTrue(md.contains("- \n  - Child"), md)
        assertFalse(md.contains("- -"), md)
        assertTrue(md.contains("5. \n  - Sub"), md)
        assertFalse(md.contains("1. 5."), md)
        assertTrue(md.contains("1. \n  - Nested"), md)
        assertFalse(md.contains("1. 1."), md)
    }
}
