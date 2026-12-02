package com.voicenote.aipipeline

import com.voicenote.core.model.BlockStatus
import com.voicenote.core.model.BlockType
import com.voicenote.core.model.CalloutKind
import com.voicenote.core.model.SanitizedBlockMutation
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertIs
import kotlin.test.assertTrue

class JsonRepairParserTest {
    private val parser = JsonRepairParser()

    @Test
    fun parsesCanonicalLiveResponseWithAllFiveOpTypes() {
        val raw = """
            {
              "verbatim_heard": "Binary search runs in O of log n time.",
              "no_lecture_content": false,
              "ops": [
                {
                  "op": "append_block",
                  "temp_id": "t1",
                  "type": "h2",
                  "content_md": "Binary Search"
                },
                {
                  "op": "insert_after",
                  "after_id": "b1",
                  "type": "callout",
                  "callout_kind": "exam_tip",
                  "content_md": "Always check sorted precondition."
                },
                {
                  "op": "append_lines",
                  "target_id": "b2",
                  "content_md": "return -1;\n}"
                },
                {
                  "op": "update_block",
                  "target_id": "b3",
                  "type": "math",
                  "content_md": "${'$'}${'$'}O(\\log n)${'$'}${'$'}"
                },
                {
                  "op": "retract_block",
                  "target_id": "b4",
                  "reason": "misspoke",
                  "replacement": {
                    "type": "paragraph",
                    "content_md": "Average case is O(log n).",
                    "audio_start_ms": 1200,
                    "audio_end_ms": 4800
                  }
                }
              ]
            }
        """.trimIndent()

        val parsed = parser.parsePatchResponse(raw)
        assertEquals("Binary search runs in O of log n time.", parsed.verbatimHeard)
        assertFalse(parsed.noLectureContent)
        assertEquals(5, parsed.ops.size)

        val mutations = parsed.toSanitizedMutations(defaultStartMs = 5000L, defaultEndMs = 9000L)
        assertEquals(5, mutations.size)

        val m0 = assertIs<SanitizedBlockMutation.AppendBlock>(mutations[0])
        assertEquals("t1", m0.tempId)
        assertEquals(BlockType.H2, m0.type)
        assertEquals(5000L, m0.audioStartMs)
        assertEquals(9000L, m0.audioEndMs)

        val m1 = assertIs<SanitizedBlockMutation.InsertAfter>(mutations[1])
        assertEquals("b1", m1.afterBlockId)
        assertEquals(BlockType.CALLOUT, m1.type)
        assertEquals(CalloutKind.EXAM_TIP, m1.calloutKind)

        val m2 = assertIs<SanitizedBlockMutation.AppendLines>(mutations[2])
        assertEquals("b2", m2.targetBlockId)
        assertEquals("return -1;\n}", m2.appendedMd)
        assertEquals(9000L, m2.audioEndMs)

        val m3 = assertIs<SanitizedBlockMutation.UpdateBlock>(mutations[3])
        assertEquals("b3", m3.targetBlockId)
        assertEquals(BlockType.MATH, m3.type)

        val m4 = assertIs<SanitizedBlockMutation.RetractBlock>(mutations[4])
        assertEquals("b4", m4.targetBlockId)
        assertEquals("misspoke", m4.reason)
        assertEquals(1200L, m4.replacement?.audioStartMs)
        assertEquals(4800L, m4.replacement?.audioEndMs)
    }

    @Test
    fun stripsThinkBlocksMarkdownFencesAndTrailingCommasOutsideStrings() {
        val raw = """
            <think>
            Let me analyze the audio { "fake": true } carefully.
            </think>
            Here is the structured output:
            ```json
            {
              "raw_transcript": "Array contains [a, ] and // not a comment",
              "no_lecture_content": false,
              "ops": [
                {
                  "op": "append_block",
                  "type": "code",
                  "lang": "cpp",
                  "md": "int arr[] = {1, 2, }; // comment",
                }, // inline trailing comment
              ],
            }
            ```
            Done!
        """.trimIndent()

        val parsed = parser.parsePatchResponse(raw)
        assertEquals("Array contains [a, ] and // not a comment", parsed.verbatimHeard)
        assertEquals(1, parsed.ops.size)
        val mutation = assertIs<SanitizedBlockMutation.AppendBlock>(
            parsed.toSanitizedMutations(1000L, 2000L).single()
        )
        assertEquals(BlockType.CODE, mutation.type)
        assertEquals("cpp", mutation.codeLang)
        assertEquals("int arr[] = {1, 2, }; // comment", mutation.contentMd)
    }

    @Test
    fun consolidationResponseDefaultsMissingVerbatimAndNoLectureContent() {
        val raw = """
            {
              "ops": [
                {
                  "op": "update_block",
                  "id": "b10",
                  "type": "bullet",
                  "content_md": "Consolidated summary point",
                  "status": "stable"
                },
                {
                  "op": "retract_block",
                  "block_id": "b11",
                  "reason": "merged"
                }
              ]
            }
        """.trimIndent()

        val parsed = parser.parsePatchResponse(raw)
        assertEquals("", parsed.verbatimHeard)
        assertFalse(parsed.noLectureContent)
        val mutations = parsed.toSanitizedMutations(0L, 1000L, defaultStatus = BlockStatus.STABLE)
        assertEquals(2, mutations.size)
        val update = assertIs<SanitizedBlockMutation.UpdateBlock>(mutations[0])
        assertEquals("b10", update.targetBlockId)
        assertEquals(BlockType.BULLET, update.type)
        assertEquals(BlockStatus.STABLE, update.targetStatus)
        val retract = assertIs<SanitizedBlockMutation.RetractBlock>(mutations[1])
        assertEquals("b11", retract.targetBlockId)
    }

    @Test
    fun repairsTruncatedJsonWithOpenQuoteAndMissingClosingBrackets() {
        val raw = """
            {
              "verbatim_heard": "Binary trees",
              "no_lecture_content": false,
              "ops": [
                {
                  "op": "append_block",
                  "type": "paragraph",
                  "content_md": "Trees have nodes and edges
        """.trimIndent()

        val parsed = parser.parsePatchResponse(raw)
        assertEquals("Binary trees", parsed.verbatimHeard)
        assertEquals(1, parsed.ops.size)
        assertEquals("Trees have nodes and edges", parsed.ops[0].contentMd)
    }

    @Test
    fun skipsInvalidIndividualOpsAndClampsNegativeOrReversedTimestamps() {
        val raw = """
            {
              "verbatim_heard": "Test",
              "no_lecture_content": true,
              "ops": [
                {
                  "op": "invented_unknown_op",
                  "type": "paragraph",
                  "content_md": "Should be skipped"
                },
                "not_an_object",
                {
                  "op": "append_block",
                  "type": "latex",
                  "content_md": "x^2",
                  "audio_start_ms": -500,
                  "audio_end_ms": -900
                },
                {
                  "op": "update_block",
                  "target_id": "",
                  "content_md": "Missing target id skipped during sanitize"
                }
              ]
            }
        """.trimIndent()

        val parsed = parser.parsePatchResponse(raw)
        assertTrue(parsed.noLectureContent)
        val mutations = parsed.toSanitizedMutations(defaultStartMs = -100L, defaultEndMs = -200L)
        assertEquals(1, mutations.size)
        val append = assertIs<SanitizedBlockMutation.AppendBlock>(mutations.single())
        assertEquals(BlockType.MATH, append.type)
        assertEquals(0L, append.audioStartMs)
        assertEquals(0L, append.audioEndMs)
    }

    @Test
    fun preservesInlineJsonFenceAndThinkTagsInsideJsonStringLiterals() {
        val rawWithInlineFence = """
            {
              "verbatim_heard": "Here is an embedded JSON snippet.",
              "no_lecture_content": false,
              "ops": [
                {
                  "op": "append_block",
                  "type": "paragraph",
                  "content_md": "Example:\n```json\n{\"nested\": 1}\n```"
                }
              ]
            }
        """.trimIndent()

        val parsedFence = parser.parsePatchResponse(rawWithInlineFence)
        assertEquals("Here is an embedded JSON snippet.", parsedFence.verbatimHeard)
        assertEquals(1, parsedFence.ops.size)
        assertEquals("Example:\n```json\n{\"nested\": 1}\n```", parsedFence.ops.single().contentMd)

        val rawWithThinkInString = """
            {
              "verbatim_heard": "teacher said <think>hmm</think> aloud",
              "no_lecture_content": false,
              "ops": [
                {
                  "op": "append_block",
                  "type": "paragraph",
                  "content_md": "Keep <think>inline</think> intact"
                }
              ]
            }
        """.trimIndent()

        val parsedThink = parser.parsePatchResponse(rawWithThinkInString)
        assertEquals("teacher said <think>hmm</think> aloud", parsedThink.verbatimHeard)
        assertEquals(1, parsedThink.ops.size)
        assertEquals("Keep <think>inline</think> intact", parsedThink.ops.single().contentMd)

        val wrappedWithNestedFenceAndThink = """
            <think>Analyze { "ignore": true } first</think>
            Here is the JSON:
            ```json
            {
              "verbatim_heard": "Nested <think>kept</think> text",
              "no_lecture_content": false,
              "ops": [
                {
                  "op": "append_block",
                  "type": "paragraph",
                  "content_md": "Snippet:\n```json\n{\"k\": 2}\n```"
                }
              ]
            }
            ```
        """.trimIndent()

        val parsedWrapped = parser.parsePatchResponse(wrappedWithNestedFenceAndThink)
        assertEquals("Nested <think>kept</think> text", parsedWrapped.verbatimHeard)
        assertEquals(1, parsedWrapped.ops.size)
        assertEquals("Snippet:\n```json\n{\"k\": 2}\n```", parsedWrapped.ops.single().contentMd)
    }

    @Test
    fun repairsSingleBackslashLatexIncludingJsonEscapePrefixCommands() {
        val raw = """
            {
              "verbatim_heard": "Formula with sum, frac, text, binom, right, nabla",
              "no_lecture_content": false,
              "ops": [
                {
                  "op": "append_block",
                  "type": "math",
                  "content_md": "$\sum_{i=1}^n \alpha_i + \sqrt{x} + \frac{1}{2} + \text{ok} + \binom{n}{k} + \left(x\right) + \nabla f$"
                }
              ]
            }
        """.trimIndent()

        val parsed = parser.parsePatchResponse(raw)
        assertEquals("Formula with sum, frac, text, binom, right, nabla", parsed.verbatimHeard)
        assertEquals(1, parsed.ops.size)
        val md = parsed.ops.single().contentMd!!
        assertTrue(md.contains("\\sum"), "Expected \\sum preserved, got: $md")
        assertTrue(md.contains("\\alpha"), "Expected \\alpha preserved, got: $md")
        assertTrue(md.contains("\\sqrt{x}"), "Expected \\sqrt{x} preserved, got: $md")
        assertTrue(md.contains("\\frac{1}{2}"), "Expected \\frac{1}{2} preserved (not <FF>rac), got: $md")
        assertTrue(md.contains("\\text{ok}"), "Expected \\text{ok} preserved (not <TAB>ext), got: $md")
        assertTrue(md.contains("\\binom{n}{k}"), "Expected \\binom{n}{k} preserved (not <BS>inom), got: $md")
        assertTrue(md.contains("\\right)"), "Expected \\right) preserved (not <CR>ight), got: $md")
        assertTrue(md.contains("\\nabla"), "Expected \\nabla preserved (not <NL>abla), got: $md")

        // Real JSON \n and \t outside LaTeX must still decode cleanly
        val rawWithRealEscapes = """
            {
              "verbatim_heard": "Line1\nLine2",
              "no_lecture_content": false,
              "ops": [
                {
                  "op": "append_block",
                  "type": "code",
                  "code_lang": "python",
                  "content_md": "if True:\n\treturn 1"
                }
              ]
            }
        """.trimIndent()
        val parsedEscapes = parser.parsePatchResponse(rawWithRealEscapes)
        assertEquals("Line1\nLine2", parsedEscapes.verbatimHeard)
        assertEquals("if True:\n\treturn 1", parsedEscapes.ops.single().contentMd)
    }

    @Test
    fun preservesVerbatimHeardAndPartialFieldsOnMidKeyAndTruncatedBooleanInFirstOp() {
        val midKeyRaw = """{"verbatim_heard":"Trees","ops":[{"op":"append_block","type":"paragraph","content_md""""
        val parsedMidKey = parser.parsePatchResponse(midKeyRaw)
        assertEquals("Trees", parsedMidKey.verbatimHeard)
        assertEquals(1, parsedMidKey.ops.size)
        assertEquals("append_block", parsedMidKey.ops.single().op)

        val midKeyOpenQuoteRaw = """{"verbatim_heard":"Trees","ops":[{"op":"append_block","content_"""
        val parsedOpenKey = parser.parsePatchResponse(midKeyOpenQuoteRaw)
        assertEquals("Trees", parsedOpenKey.verbatimHeard)
        assertEquals(1, parsedOpenKey.ops.size)

        val truncBoolRaw = """{"verbatim_heard":"Trees","no_lecture_content": tr"""
        val parsedTruncBool = parser.parsePatchResponse(truncBoolRaw)
        assertEquals("Trees", parsedTruncBool.verbatimHeard)
        assertTrue(parsedTruncBool.noLectureContent)

        val truncBoolFalseRaw = """{"verbatim_heard":"Trees","no_lecture_content": fa"""
        val parsedTruncFalse = parser.parsePatchResponse(truncBoolFalseRaw)
        assertEquals("Trees", parsedTruncFalse.verbatimHeard)
        assertFalse(parsedTruncFalse.noLectureContent)

        // Replacement without explicit target_status in Live Mode settles to STABLE per schema contract
        val replaceRaw = """
            {
              "verbatim_heard": "Actually O(log n)",
              "no_lecture_content": false,
              "ops": [
                {
                  "op": "retract_block",
                  "target_id": "b1",
                  "replacement": {
                    "type": "paragraph",
                    "content_md": "Runs in O(log n)."
                  }
                }
              ]
            }
        """.trimIndent()
        val mutations = parser.parsePatchResponse(replaceRaw)
            .toSanitizedMutations(defaultStartMs = 0L, defaultEndMs = 1000L, defaultStatus = BlockStatus.DRAFT)
        val retract = assertIs<SanitizedBlockMutation.RetractBlock>(mutations.single())
        assertEquals(BlockStatus.STABLE, retract.replacement?.targetStatus)
    }

    @Test
    fun fallbackTrimIgnoresBracesInsideStringsAndWalksBackToLastValidOp() {
        val raw = """{"verbatim_heard":"Trees","ops":[{"op":"append_block","type":"paragraph","content_md":"op1"},{"op":"append_block","bad":"a" "b","content_md":"x}y"""
        val parsed = parser.parsePatchResponse(raw)
        assertEquals("Trees", parsed.verbatimHeard)
        assertEquals(1, parsed.ops.size)
        assertEquals("op1", parsed.ops.single().contentMd)

        val latexInFirstOpRaw = """{"verbatim_heard":"Math","ops":[{"op":"append_block","type":"math","content_md":"$\frac{1}{2}$"},{"op":"append_block","bad":"a" "b","content_md":"\frac{3}{4}"""
        val parsedLatex = parser.parsePatchResponse(latexInFirstOpRaw)
        assertEquals("Math", parsedLatex.verbatimHeard)
        assertEquals(1, parsedLatex.ops.size)
        assertEquals("""$\frac{1}{2}$""", parsedLatex.ops.single().contentMd)
    }
}
