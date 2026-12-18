package com.keyleaf.aipipeline

import com.keyleaf.core.model.BlockStatus
import com.keyleaf.core.model.BlockType
import com.keyleaf.core.model.NoteBlock
import com.keyleaf.core.model.ReplacementSpec
import com.keyleaf.core.model.SanitizedBlockMutation
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertIs
import kotlin.test.assertTrue

class AntiFlickerGatekeeperTest {
    private val gatekeeper = AntiFlickerGatekeeper()

    @Test
    fun protectsUserLockedAndRetractedTargetsWhileAllowingInsertAfterLocked() {
        val locked = block("b-locked", BlockType.PARAGRAPH, "User wrote this", status = BlockStatus.USER_LOCKED)
        val retracted = block("b-retracted", BlockType.PARAGRAPH, "Old", status = BlockStatus.RETRACTED)

        val ops = listOf(
            SanitizedBlockMutation.UpdateBlock("b-locked", contentMd = "Overwrite attempt"),
            SanitizedBlockMutation.AppendLines("b-locked", "More", audioEndMs = 2000L),
            SanitizedBlockMutation.RetractBlock(
                "b-locked",
                replacement = ReplacementSpec(type = BlockType.PARAGRAPH, contentMd = "Replace", audioStartMs = 0L, audioEndMs = 1000L),
            ),
            SanitizedBlockMutation.UpdateBlock("b-retracted", contentMd = "Revive attempt"),
            SanitizedBlockMutation.UpdateBlock("missing-id", contentMd = "Unknown target"),
            SanitizedBlockMutation.InsertAfter(
                afterBlockId = "b-locked",
                type = BlockType.PARAGRAPH,
                contentMd = "Follow-up after locked block",
                audioStartMs = 2000L,
                audioEndMs = 3000L,
            ),
            SanitizedBlockMutation.InsertAfter(
                afterBlockId = "unknown-anchor",
                type = BlockType.PARAGRAPH,
                contentMd = "Fallback append",
                audioStartMs = 3000L,
                audioEndMs = 4000L,
            ),
        )

        val sanitized = gatekeeper.sanitize(ops, listOf(locked, retracted))
        assertEquals(2, sanitized.size)

        val insert = assertIs<SanitizedBlockMutation.InsertAfter>(sanitized[0])
        assertEquals("b-locked", insert.afterBlockId)

        val fallbackAppend = assertIs<SanitizedBlockMutation.AppendBlock>(sanitized[1])
        assertEquals("Fallback append", fallbackAppend.contentMd)
    }

    @Test
    fun downgradesProsePolishWithHighJaccardToSilentUpdateBlock() {
        val existing = block(
            "b1",
            BlockType.PARAGRAPH,
            "Binary search algorithm checks middle element repeatedly and keeps complexity at O(log n).",
        )
        val retract = SanitizedBlockMutation.RetractBlock(
            targetBlockId = "b1",
            reason = "cleaner phrasing",
            replacement = ReplacementSpec(
                type = BlockType.PARAGRAPH,
                contentMd = "The binary search algorithm checks middle element repeatedly and keeps complexity at O(log n).",
                audioStartMs = 1000L,
                audioEndMs = 3000L,
            ),
        )

        val sanitized = gatekeeper.sanitize(listOf(retract), listOf(existing))
        val update = assertIs<SanitizedBlockMutation.UpdateBlock>(sanitized.single())
        assertEquals("b1", update.targetBlockId)
        assertTrue(update.contentMd.startsWith("The binary search"))
    }

    @Test
    fun preservesRetractBlockWhenNumbersOrMathOperatorsOrBigOChange() {
        val cases = listOf(
            "Time complexity of the algorithm in the lecture is O(n) for every input" to
                "Time complexity of the algorithm in the lecture is O(n log n) for every input",
            "Time complexity of the algorithm in the lecture is O(n) for every input" to
                "Time complexity of the algorithm in the lecture is O(log n) for every input",
            "The teacher said the loop variable starts at x = 5 inside the array scan" to
                "The teacher said the loop variable starts at x = 6 inside the array scan",
            "The formula computes the final total value using a + b across the loop" to
                "The formula computes the final total value using a - b across the loop",
            // Exact 0.65 boundary (13/20 words shared = 0.65, NOT > 0.65)
            "w1 w2 w3 w4 w5 w6 w7 w8 w9 w10 w11 w12 w13 a1 a2 a3" to
                "w1 w2 w3 w4 w5 w6 w7 w8 w9 w10 w11 w12 w13 b1 b2 b3 b4",
        )

        cases.forEachIndexed { idx, (oldText, newText) ->
            val existing = block("b-$idx", BlockType.PARAGRAPH, oldText)
            val retract = SanitizedBlockMutation.RetractBlock(
                targetBlockId = "b-$idx",
                reason = "correction",
                replacement = ReplacementSpec(
                    type = BlockType.PARAGRAPH,
                    contentMd = newText,
                    audioStartMs = 0L,
                    audioEndMs = 2000L,
                ),
            )
            val sanitized = gatekeeper.sanitize(listOf(retract), listOf(existing))
            assertIs<SanitizedBlockMutation.RetractBlock>(
                sanitized.single(),
                "Case $idx ('$oldText' -> '$newText') must NOT downgrade to UpdateBlock!",
            )
        }
    }

    @Test
    fun mergesAdjacentSameLanguageCodeBlocksWithin15SecondsOnly() {
        val existingCode = block(
            id = "code-1",
            type = BlockType.CODE,
            contentMd = "int dfs(int u) {",
            codeLang = "C++",
            startMs = 0L,
            endMs = 5000L,
        )

        // 14,999 ms gap -> merges into AppendLines
        val withinGap = SanitizedBlockMutation.AppendBlock(
            type = BlockType.CODE,
            contentMd = "  return u;\n}",
            codeLang = "cpp",
            audioStartMs = 19_999L,
            audioEndMs = 22_000L,
        )
        val merged = gatekeeper.sanitize(listOf(withinGap), listOf(existingCode))
        val appendLines = assertIs<SanitizedBlockMutation.AppendLines>(merged.single())
        assertEquals("code-1", appendLines.targetBlockId)
        assertEquals(22_000L, appendLines.audioEndMs)

        // Negative overlap (-300ms) -> merges
        val overlap = SanitizedBlockMutation.AppendBlock(
            type = BlockType.CODE,
            contentMd = "  return u;\n}",
            codeLang = "cpp",
            audioStartMs = 4700L,
            audioEndMs = 8000L,
        )
        assertIs<SanitizedBlockMutation.AppendLines>(
            gatekeeper.sanitize(listOf(overlap), listOf(existingCode)).single()
        )

        // Exact 15,000 ms gap -> does NOT merge
        val exact15s = SanitizedBlockMutation.AppendBlock(
            type = BlockType.CODE,
            contentMd = "int main() {}",
            codeLang = "cpp",
            audioStartMs = 20_000L,
            audioEndMs = 23_000L,
        )
        assertIs<SanitizedBlockMutation.AppendBlock>(
            gatekeeper.sanitize(listOf(exact15s), listOf(existingCode)).single()
        )

        // Different language -> does NOT merge
        val diffLang = SanitizedBlockMutation.AppendBlock(
            type = BlockType.CODE,
            contentMd = "def f(): pass",
            codeLang = "python",
            audioStartMs = 6000L,
            audioEndMs = 9000L,
        )
        assertIs<SanitizedBlockMutation.AppendBlock>(
            gatekeeper.sanitize(listOf(diffLang), listOf(existingCode)).single()
        )

        // Consecutive CODE ops inside the same batch merge into one AppendBlock
        val batchOp1 = SanitizedBlockMutation.AppendBlock(
            type = BlockType.CODE,
            contentMd = "def f():",
            codeLang = "py",
            audioStartMs = 30_000L,
            audioEndMs = 32_000L,
        )
        val batchOp2 = SanitizedBlockMutation.AppendBlock(
            type = BlockType.CODE,
            contentMd = "    return 42",
            codeLang = "python",
            audioStartMs = 35_000L,
            audioEndMs = 38_000L,
        )
        val batchMerged = gatekeeper.sanitize(listOf(batchOp1, batchOp2), listOf(existingCode))
        val singleBatchCode = assertIs<SanitizedBlockMutation.AppendBlock>(batchMerged.single())
        assertEquals("def f():\n    return 42", singleBatchCode.contentMd)
        assertEquals(38_000L, singleBatchCode.audioEndMs)
    }

    @Test
    fun coalescesMatchingAppendBlockIntoAppendLinesWhenOpenConstructIsActive() {
        val openMath = block(
            id = "m-open",
            type = BlockType.MATH,
            contentMd = """$$\begin{cases} x + 1 & x > 0""",
            startMs = 1000L,
            endMs = 4000L,
        )
        val continuation = SanitizedBlockMutation.AppendBlock(
            type = BlockType.MATH,
            contentMd = """\\ 0 & x \le 0 \end{cases}$$""",
            audioStartMs = 4000L,
            audioEndMs = 7000L,
        )

        val result = gatekeeper.sanitize(
            ops = listOf(continuation),
            existingBlocks = listOf(openMath),
            openConstructTargetId = "m-open",
        )
        val appendLines = assertIs<SanitizedBlockMutation.AppendLines>(result.single())
        assertEquals("m-open", appendLines.targetBlockId)
        assertEquals(7000L, appendLines.audioEndMs)
    }

    @Test
    fun preservesRetractBlockOnOrderSwappedMathAndInequalitiesWhileAllowingProsePolish() {
        val nonDowngradeCases = listOf(
            "Probability equals \\frac{1}{2} in this case" to
                "Probability equals \\frac{2}{1} in this case",
            "The result equals x - y = 5 overall" to
                "The result equals y - x = 5 overall",
            "Condition requires a < b to hold" to
                "Condition requires b < a to hold",
            "The ratio equals a / b in this formula" to
                "The ratio equals b / a in this formula",
        )

        nonDowngradeCases.forEachIndexed { idx, (oldText, newText) ->
            val existing = block("swap-$idx", BlockType.PARAGRAPH, oldText)
            val retract = SanitizedBlockMutation.RetractBlock(
                targetBlockId = "swap-$idx",
                reason = "fix order",
                replacement = ReplacementSpec(
                    type = BlockType.PARAGRAPH,
                    contentMd = newText,
                    audioStartMs = 0L,
                    audioEndMs = 2000L,
                ),
            )
            val sanitized = gatekeeper.sanitize(listOf(retract), listOf(existing))
            assertIs<SanitizedBlockMutation.RetractBlock>(
                sanitized.single(),
                "Order-swapped case $idx ('$oldText' -> '$newText') must NOT downgrade to UpdateBlock!",
            )
        }

        // Pure prose polish around matching complexity/math/operators must still downgrade silently
        val proseExisting = block(
            "prose-1",
            BlockType.PARAGRAPH,
            "Binary search tree has O(n) worst-case time complexity for search operations on skewed trees.",
        )
        val proseRetract = SanitizedBlockMutation.RetractBlock(
            targetBlockId = "prose-1",
            reason = "polish phrasing",
            replacement = ReplacementSpec(
                type = BlockType.PARAGRAPH,
                contentMd = "In the worst case, a binary search tree has O(n) time complexity for search operations on skewed trees.",
                audioStartMs = 0L,
                audioEndMs = 2000L,
            ),
        )
        val proseSanitized = gatekeeper.sanitize(listOf(proseRetract), listOf(proseExisting))
        assertIs<SanitizedBlockMutation.UpdateBlock>(proseSanitized.single())

        val opProseExisting = block(
            "prose-2",
            BlockType.PARAGRAPH,
            "We proved that x - y = 5 holds for every positive integer input in this proof.",
        )
        val opProseRetract = SanitizedBlockMutation.RetractBlock(
            targetBlockId = "prose-2",
            reason = "polish phrasing",
            replacement = ReplacementSpec(
                type = BlockType.PARAGRAPH,
                contentMd = "Note that x - y = 5 holds for every positive integer input in this proof.",
                audioStartMs = 0L,
                audioEndMs = 2000L,
            ),
        )
        val opProseSanitized = gatekeeper.sanitize(listOf(opProseRetract), listOf(opProseExisting))
        assertIs<SanitizedBlockMutation.UpdateBlock>(opProseSanitized.single())
    }

    @Test
    fun clearsTailExistingCodeWhenCodeBlockIsDowngradedOrUpdatedToNonCode() {
        val existingCode = block(
            id = "c1",
            type = BlockType.CODE,
            contentMd = "int x = 1; // initial variable value in loop",
            codeLang = "cpp",
            startMs = 0L,
            endMs = 1500L,
        )

        val opsAfterDowngrade = listOf(
            SanitizedBlockMutation.RetractBlock(
                targetBlockId = "c1",
                reason = "actually prose",
                replacement = ReplacementSpec(
                    type = BlockType.PARAGRAPH,
                    contentMd = "int x = 1; // initial variable value in the loop",
                    audioStartMs = 0L,
                    audioEndMs = 1500L,
                ),
            ),
            SanitizedBlockMutation.AppendBlock(
                type = BlockType.CODE,
                contentMd = "int y = 2;",
                codeLang = "cpp",
                audioStartMs = 2000L,
                audioEndMs = 3000L,
            ),
        )

        val sanitizedDowngraded = gatekeeper.sanitize(opsAfterDowngrade, listOf(existingCode))
        assertEquals(2, sanitizedDowngraded.size)
        val downgradedUpdate = assertIs<SanitizedBlockMutation.UpdateBlock>(sanitizedDowngraded[0])
        assertEquals(BlockType.PARAGRAPH, downgradedUpdate.type)
        val nextCode = assertIs<SanitizedBlockMutation.AppendBlock>(sanitizedDowngraded[1])
        assertEquals("int y = 2;", nextCode.contentMd)

        val opsAfterUpdate = listOf(
            SanitizedBlockMutation.UpdateBlock(
                targetBlockId = "c1",
                type = BlockType.PARAGRAPH,
                contentMd = "Converted to paragraph",
            ),
            SanitizedBlockMutation.AppendBlock(
                type = BlockType.CODE,
                contentMd = "int z = 3;",
                codeLang = "cpp",
                audioStartMs = 2000L,
                audioEndMs = 3000L,
            ),
        )

        val sanitizedUpdated = gatekeeper.sanitize(opsAfterUpdate, listOf(existingCode))
        assertEquals(2, sanitizedUpdated.size)
        assertIs<SanitizedBlockMutation.UpdateBlock>(sanitizedUpdated[0])
        val nextCodeAfterUpdate = assertIs<SanitizedBlockMutation.AppendBlock>(sanitizedUpdated[1])
        assertEquals("int z = 3;", nextCodeAfterUpdate.contentMd)
    }

    @Test
    fun insertAfterPreservesSameBatchTempIdAndFallsBackForRetractedAnchor() {
        val retractedAnchor = block(
            id = "b_ret",
            type = BlockType.PARAGRAPH,
            contentMd = "Retracted block",
            status = BlockStatus.RETRACTED,
        )

        val ops = listOf(
            SanitizedBlockMutation.AppendBlock(
                tempId = "t1",
                type = BlockType.PARAGRAPH,
                contentMd = "First",
                audioStartMs = 0L,
                audioEndMs = 500L,
            ),
            SanitizedBlockMutation.AppendBlock(
                tempId = "t2",
                type = BlockType.PARAGRAPH,
                contentMd = "Third",
                audioStartMs = 500L,
                audioEndMs = 1000L,
            ),
            SanitizedBlockMutation.InsertAfter(
                afterBlockId = "t1",
                tempId = "t3",
                type = BlockType.PARAGRAPH,
                contentMd = "Second",
                audioStartMs = 1000L,
                audioEndMs = 1500L,
            ),
            SanitizedBlockMutation.InsertAfter(
                afterBlockId = "t3",
                type = BlockType.PARAGRAPH,
                contentMd = "Second-and-half",
                audioStartMs = 1500L,
                audioEndMs = 1800L,
            ),
            SanitizedBlockMutation.InsertAfter(
                afterBlockId = "b_ret",
                type = BlockType.PARAGRAPH,
                contentMd = "Should fallback to append",
                audioStartMs = 1800L,
                audioEndMs = 2200L,
            ),
        )

        val sanitized = gatekeeper.sanitize(ops, listOf(retractedAnchor))
        assertEquals(5, sanitized.size)

        assertIs<SanitizedBlockMutation.AppendBlock>(sanitized[0])
        assertIs<SanitizedBlockMutation.AppendBlock>(sanitized[1])

        val insertAfterT1 = assertIs<SanitizedBlockMutation.InsertAfter>(sanitized[2])
        assertEquals("t1", insertAfterT1.afterBlockId)
        assertEquals("Second", insertAfterT1.contentMd)

        val insertAfterT3 = assertIs<SanitizedBlockMutation.InsertAfter>(sanitized[3])
        assertEquals("t3", insertAfterT3.afterBlockId)
        assertEquals("Second-and-half", insertAfterT3.contentMd)

        val fallbackFromRetracted = assertIs<SanitizedBlockMutation.AppendBlock>(sanitized[4])
        assertEquals("Should fallback to append", fallbackFromRetracted.contentMd)

        // Same-batch RetractBlock followed by InsertAfter targeting that retracted block also falls back
        val activeBlock = block("b_active", BlockType.PARAGRAPH, "Will be retracted")
        val sameBatchRetractOps = listOf(
            SanitizedBlockMutation.RetractBlock(targetBlockId = "b_active", reason = "mistake"),
            SanitizedBlockMutation.InsertAfter(
                afterBlockId = "b_active",
                type = BlockType.PARAGRAPH,
                contentMd = "Fallback after same-batch retract",
                audioStartMs = 0L,
                audioEndMs = 500L,
            ),
        )
        val sameBatchSanitized = gatekeeper.sanitize(sameBatchRetractOps, listOf(activeBlock))
        assertEquals(2, sameBatchSanitized.size)
        assertIs<SanitizedBlockMutation.RetractBlock>(sameBatchSanitized[0])
        assertIs<SanitizedBlockMutation.AppendBlock>(sameBatchSanitized[1])
    }

    @Test
    fun preservesRetractBlockForSymbolicLatexBraceArgsAndBracketedSubscripts() {
        val nonDowngradeCases = listOf(
            "The slope equals \\frac{x}{y} along the curve" to
                "The slope equals \\frac{y}{x} along the curve",
            "Expression is \\frac{a + b}{c} in step one" to
                "Expression is \\frac{c}{a + b} in step one",
            "We index matrix[i][j] inside the inner loop" to
                "We index matrix[j][i] inside the inner loop",
            "We choose \\binom{n}{k} subsets in the loop" to
                "We choose \\binom{k}{n} subsets in the loop",
            "We read arr[0] inside the inner loop" to
                "We read arr[1] inside the inner loop",
        )

        nonDowngradeCases.forEachIndexed { idx, (oldText, newText) ->
            val existing = block("sym-$idx", BlockType.PARAGRAPH, oldText)
            val retract = SanitizedBlockMutation.RetractBlock(
                targetBlockId = "sym-$idx",
                reason = "symbolic correction",
                replacement = ReplacementSpec(
                    type = BlockType.PARAGRAPH,
                    contentMd = newText,
                    audioStartMs = 0L,
                    audioEndMs = 2000L,
                ),
            )
            val sanitized = gatekeeper.sanitize(listOf(retract), listOf(existing))
            assertIs<SanitizedBlockMutation.RetractBlock>(
                sanitized.single(),
                "Symbolic case $idx ('$oldText' -> '$newText') must NOT downgrade to UpdateBlock!",
            )
        }

        // Pure prose polish with identical symbolic LaTeX and bracketed subscripts still downgrades
        val proseExisting = block(
            "sym-prose",
            BlockType.PARAGRAPH,
            "The slope equals \\frac{x}{y} when we index matrix[i][j] inside the inner loop today.",
        )
        val proseRetract = SanitizedBlockMutation.RetractBlock(
            targetBlockId = "sym-prose",
            reason = "polish wording",
            replacement = ReplacementSpec(
                type = BlockType.PARAGRAPH,
                contentMd = "Note that the slope equals \\frac{x}{y} when we index matrix[i][j] inside the inner loop today.",
                audioStartMs = 0L,
                audioEndMs = 2000L,
            ),
        )
        val proseSanitized = gatekeeper.sanitize(listOf(proseRetract), listOf(proseExisting))
        assertIs<SanitizedBlockMutation.UpdateBlock>(proseSanitized.single())
    }

    @Test
    fun clearsPendingOpenTargetIdWhenUpdateBlockOrDowngradedRetractClosesConstruct() {
        val openParagraph = block(
            id = "c1",
            type = BlockType.PARAGRAPH,
            contentMd = "$$\n\\begin{cases} x + 1",
            startMs = 0L,
            endMs = 1500L,
        )

        val opsAfterUpdate = listOf(
            SanitizedBlockMutation.UpdateBlock(
                targetBlockId = "c1",
                type = BlockType.PARAGRAPH,
                contentMd = "Complete paragraph now.",
            ),
            SanitizedBlockMutation.AppendBlock(
                type = BlockType.PARAGRAPH,
                contentMd = "Brand new unrelated paragraph.",
                audioStartMs = 2000L,
                audioEndMs = 3000L,
            ),
        )

        val sanitizedAfterUpdate = gatekeeper.sanitize(
            ops = opsAfterUpdate,
            existingBlocks = listOf(openParagraph),
            openConstructTargetId = "c1",
        )
        assertEquals(2, sanitizedAfterUpdate.size)
        assertIs<SanitizedBlockMutation.UpdateBlock>(sanitizedAfterUpdate[0])
        val appendedAfterUpdate = assertIs<SanitizedBlockMutation.AppendBlock>(sanitizedAfterUpdate[1])
        assertEquals("Brand new unrelated paragraph.", appendedAfterUpdate.contentMd)

        // Downgraded RetractBlock closing an open construct also clears pendingOpenTargetId
        val openProseLong = block(
            id = "c2",
            type = BlockType.PARAGRAPH,
            contentMd = "We analyze sorting complexity and binary search bounds in detail today $$",
            startMs = 0L,
            endMs = 1500L,
        )
        val opsAfterHighJaccardDowngrade = listOf(
            SanitizedBlockMutation.RetractBlock(
                targetBlockId = "c2",
                reason = "complete prose",
                replacement = ReplacementSpec(
                    type = BlockType.PARAGRAPH,
                    contentMd = "We analyze sorting complexity and binary search bounds in detail today.",
                    audioStartMs = 0L,
                    audioEndMs = 1500L,
                ),
            ),
            SanitizedBlockMutation.AppendBlock(
                type = BlockType.PARAGRAPH,
                contentMd = "Next unrelated paragraph.",
                audioStartMs = 2000L,
                audioEndMs = 3000L,
            ),
        )
        val sanitizedAfterDowngrade = gatekeeper.sanitize(
            ops = opsAfterHighJaccardDowngrade,
            existingBlocks = listOf(openProseLong),
            openConstructTargetId = "c2",
        )
        assertEquals(2, sanitizedAfterDowngrade.size)
        assertIs<SanitizedBlockMutation.UpdateBlock>(sanitizedAfterDowngrade[0])
        assertIs<SanitizedBlockMutation.AppendBlock>(sanitizedAfterDowngrade[1])

        // If UpdateBlock keeps the target as an open construct, pendingOpenTargetId remains active
        val stillOpenCode = block(
            id = "c3-open",
            type = BlockType.CODE,
            contentMd = "int f() {",
            codeLang = "cpp",
            startMs = 0L,
            endMs = 1000L,
        )
        val opsStillOpen = listOf(
            SanitizedBlockMutation.UpdateBlock(
                targetBlockId = "c3-open",
                type = BlockType.CODE,
                contentMd = "int f() {\n  if (n > 0) {",
                codeLang = "cpp",
            ),
            SanitizedBlockMutation.AppendBlock(
                type = BlockType.CODE,
                contentMd = "    return n;\n  }\n}",
                codeLang = "cpp",
                audioStartMs = 20_000L, // >= 15s gap so only openConstructTargetId can coalesce it
                audioEndMs = 22_000L,
            ),
        )
        val sanitizedStillOpen = gatekeeper.sanitize(
            ops = opsStillOpen,
            existingBlocks = listOf(stillOpenCode),
            openConstructTargetId = "c3-open",
        )
        assertEquals(2, sanitizedStillOpen.size)
        assertIs<SanitizedBlockMutation.UpdateBlock>(sanitizedStillOpen[0])
        val coalesced = assertIs<SanitizedBlockMutation.AppendLines>(sanitizedStillOpen[1])
        assertEquals("c3-open", coalesced.targetBlockId)
    }

    @Test
    fun preservesRetractBlockOnLatexOptionalBracketArguments() {
        val nonDowngradeCases = listOf(
            "The nth root is written as \\sqrt[n]{x} in this theorem" to
                "The nth root is written as \\sqrt[m]{x} in this theorem",
            "The cube root is written as \\sqrt[3]{x} in this theorem" to
                "The cube root is written as \\sqrt[4]{x} in this theorem",
        )
        nonDowngradeCases.forEachIndexed { idx, (oldText, newText) ->
            val existing = block("it4-opt-$idx", BlockType.PARAGRAPH, oldText)
            val retract = SanitizedBlockMutation.RetractBlock(
                targetBlockId = "it4-opt-$idx",
                reason = "correction",
                replacement = ReplacementSpec(
                    type = BlockType.PARAGRAPH,
                    contentMd = newText,
                    audioStartMs = 0L,
                    audioEndMs = 1000L,
                ),
            )
            val sanitized = gatekeeper.sanitize(listOf(retract), listOf(existing))
            assertIs<SanitizedBlockMutation.RetractBlock>(
                sanitized.single(),
                "Optional bracket case $idx ('$oldText' -> '$newText') must remain RetractBlock",
            )
        }

        // Markdown link after a LaTeX command must still downgrade when prose is polished
        val linkAfterCmdExisting = block(
            "it4-opt-link",
            BlockType.PARAGRAPH,
            "Use \\alpha [text](https://example.com/guide) carefully before attempting the homework assignment today",
        )
        val linkAfterCmdRetract = SanitizedBlockMutation.RetractBlock(
            targetBlockId = "it4-opt-link",
            reason = "polish",
            replacement = ReplacementSpec(
                type = BlockType.PARAGRAPH,
                contentMd = "Use \\alpha [docs](https://example.com/guide) carefully before attempting the homework assignment today",
                audioStartMs = 0L,
                audioEndMs = 1000L,
            ),
        )
        assertIs<SanitizedBlockMutation.UpdateBlock>(
            gatekeeper.sanitize(listOf(linkAfterCmdRetract), listOf(linkAfterCmdExisting)).single()
        )
    }

    @Test
    fun downgradesRetractBlockOnLatexInnerWhitespacePolish() {
        val downgradeCases = listOf(
            "The slope equals \\frac{a+b}{c} along the entire curve in this diagram" to
                "The slope equals \\frac{a + b}{c} along the entire curve in this diagram",
            "The root equals \\sqrt[n]{x + 1} along the entire curve in this diagram" to
                "The root equals \\sqrt[n]{x+1} along the entire curve in this diagram",
        )
        downgradeCases.forEachIndexed { idx, (oldText, newText) ->
            val existing = block("it4-ws-$idx", BlockType.PARAGRAPH, oldText)
            val retract = SanitizedBlockMutation.RetractBlock(
                targetBlockId = "it4-ws-$idx",
                reason = "polish",
                replacement = ReplacementSpec(
                    type = BlockType.PARAGRAPH,
                    contentMd = newText,
                    audioStartMs = 0L,
                    audioEndMs = 1000L,
                ),
            )
            val sanitized = gatekeeper.sanitize(listOf(retract), listOf(existing))
            assertIs<SanitizedBlockMutation.UpdateBlock>(
                sanitized.single(),
                "Whitespace polish case $idx ('$oldText' -> '$newText') must downgrade to UpdateBlock",
            )
        }
    }

    @Test
    fun downgradesRetractBlockOnLeadingMarkdownBulletPolishWhilePreservingMinusOperators() {
        val downgradeCases = listOf(
            "- Read [text](https://example.com/guide) carefully before attempting the homework assignment today" to
                "- Check [docs](https://example.com/guide) carefully before attempting the homework assignment today",
            "  - Read [text](https://example.com/guide) carefully before attempting the homework assignment today" to
                "  - Check [docs](https://example.com/guide) carefully before attempting the homework assignment today",
            "- First item line\n- Read [text](https://example.com/guide) carefully before attempting the homework assignment today" to
                "- First item line\n- Check [docs](https://example.com/guide) carefully before attempting the homework assignment today",
        )
        downgradeCases.forEachIndexed { idx, (oldText, newText) ->
            val existing = block("it4-bullet-down-$idx", BlockType.PARAGRAPH, oldText)
            val retract = SanitizedBlockMutation.RetractBlock(
                targetBlockId = "it4-bullet-down-$idx",
                reason = "polish",
                replacement = ReplacementSpec(
                    type = BlockType.PARAGRAPH,
                    contentMd = newText,
                    audioStartMs = 0L,
                    audioEndMs = 1000L,
                ),
            )
            val sanitized = gatekeeper.sanitize(listOf(retract), listOf(existing))
            assertIs<SanitizedBlockMutation.UpdateBlock>(
                sanitized.single(),
                "Bullet polish case $idx ('$oldText' -> '$newText') must downgrade to UpdateBlock",
            )
        }

        val nonDowngradeCases = listOf(
            "- The value equals x - y = 5 in this step of the proof" to
                "- The value equals y - x = 5 in this step of the proof",
            "- The base offset starts at -5 inside this coordinate frame" to
                "- The base offset starts at -6 inside this coordinate frame",
        )
        nonDowngradeCases.forEachIndexed { idx, (oldText, newText) ->
            val existing = block("it4-bullet-keep-$idx", BlockType.PARAGRAPH, oldText)
            val retract = SanitizedBlockMutation.RetractBlock(
                targetBlockId = "it4-bullet-keep-$idx",
                reason = "correction",
                replacement = ReplacementSpec(
                    type = BlockType.PARAGRAPH,
                    contentMd = newText,
                    audioStartMs = 0L,
                    audioEndMs = 1000L,
                ),
            )
            val sanitized = gatekeeper.sanitize(listOf(retract), listOf(existing))
            assertIs<SanitizedBlockMutation.RetractBlock>(
                sanitized.single(),
                "Bullet minus-operator case $idx ('$oldText' -> '$newText') must remain RetractBlock",
            )
        }
    }

    @Test
    fun supportsSameBatchTempIdInAppendLinesUpdateRetractAndMergedCodeInsertAfter() {
        val appendThenMutateOps = listOf(
            SanitizedBlockMutation.AppendBlock(
                tempId = "t1",
                type = BlockType.CODE,
                contentMd = "def f():",
                codeLang = "python",
                audioStartMs = 0L,
                audioEndMs = 1000L,
            ),
            SanitizedBlockMutation.AppendLines(
                targetBlockId = "t1",
                appendedMd = "    return 1",
                audioEndMs = 2000L,
            ),
            SanitizedBlockMutation.UpdateBlock(
                targetBlockId = "t1",
                contentMd = "def f():\n    return 2",
            ),
            SanitizedBlockMutation.AppendBlock(
                tempId = "t2",
                type = BlockType.PARAGRAPH,
                contentMd = "Temporary draft statement to retract",
                audioStartMs = 2000L,
                audioEndMs = 3000L,
            ),
            SanitizedBlockMutation.RetractBlock(
                targetBlockId = "t2",
                reason = "misspoke",
            ),
        )
        val sanitizedTemp = gatekeeper.sanitize(appendThenMutateOps, emptyList())
        assertEquals(5, sanitizedTemp.size)
        assertIs<SanitizedBlockMutation.AppendBlock>(sanitizedTemp[0])
        assertEquals("t1", assertIs<SanitizedBlockMutation.AppendLines>(sanitizedTemp[1]).targetBlockId)
        assertEquals("t1", assertIs<SanitizedBlockMutation.UpdateBlock>(sanitizedTemp[2]).targetBlockId)
        assertIs<SanitizedBlockMutation.AppendBlock>(sanitizedTemp[3])
        assertEquals("t2", assertIs<SanitizedBlockMutation.RetractBlock>(sanitizedTemp[4]).targetBlockId)

        // Merged adjacent CODE AppendBlocks preserve/alias c2 for subsequent InsertAfter(afterBlockId="c2")
        val mergedCodeOps = listOf(
            SanitizedBlockMutation.AppendBlock(
                tempId = "c1",
                type = BlockType.CODE,
                contentMd = "int x = 1;",
                codeLang = "cpp",
                audioStartMs = 0L,
                audioEndMs = 2000L,
            ),
            SanitizedBlockMutation.AppendBlock(
                tempId = "c2",
                type = BlockType.CODE,
                contentMd = "int y = 2;",
                codeLang = "cpp",
                audioStartMs = 4000L,
                audioEndMs = 6000L,
            ),
            SanitizedBlockMutation.InsertAfter(
                afterBlockId = "c2",
                type = BlockType.PARAGRAPH,
                contentMd = "Explanation after merged code block",
                audioStartMs = 6000L,
                audioEndMs = 8000L,
            ),
        )
        val sanitizedMerged = gatekeeper.sanitize(mergedCodeOps, emptyList())
        assertEquals(2, sanitizedMerged.size)
        val mergedCode = assertIs<SanitizedBlockMutation.AppendBlock>(sanitizedMerged[0])
        assertEquals("c1", mergedCode.tempId)
        val insertAfter = assertIs<SanitizedBlockMutation.InsertAfter>(sanitizedMerged[1])
        assertEquals("c1", insertAfter.afterBlockId)
    }

    @Test
    fun preservesRetractBlockWhenNegationOrPolarityFlipsInEnglishOrVietnamese() {
        val polarityFlipCases = listOf(
            "Binary search is not O(n) for unsorted arrays in practice." to
                "Binary search is O(n) for unsorted arrays in practice.",
            "This greedy approach never works on negative edge weights in graphs." to
                "This greedy approach works on negative edge weights in graphs.",
            "The invariant is false for every empty tree input case." to
                "The invariant is true for every empty tree input case.",
            "Thuật toán này không chạy được trên đồ thị có chu trình âm." to
                "Thuật toán này chạy được trên đồ thị có chu trình âm.",
            "Điều kiện dừng chưa đúng khi mảng đầu vào rỗng hoàn toàn." to
                "Điều kiện dừng đúng khi mảng đầu vào rỗng hoàn toàn.",
        )

        polarityFlipCases.forEachIndexed { idx, (oldText, newText) ->
            val existing = block("pol-$idx", BlockType.PARAGRAPH, oldText)
            val retract = SanitizedBlockMutation.RetractBlock(
                targetBlockId = "pol-$idx",
                reason = "polarity correction",
                replacement = ReplacementSpec(
                    type = BlockType.PARAGRAPH,
                    contentMd = newText,
                    audioStartMs = 0L,
                    audioEndMs = 2000L,
                ),
            )
            val sanitized = gatekeeper.sanitize(listOf(retract), listOf(existing))
            assertIs<SanitizedBlockMutation.RetractBlock>(
                sanitized.single(),
                "Polarity-flip case $idx ('$oldText' -> '$newText') must NOT downgrade to UpdateBlock!",
            )
        }
    }

    @Test
    fun downgradedRetractBlockAliasesReplacementTempIdToTargetIdForSubsequentOps() {
        val existing = block("b1", BlockType.PARAGRAPH, "Binary search runs in O(log n) time on sorted arrays.")
        val ops = listOf(
            SanitizedBlockMutation.RetractBlock(
                targetBlockId = "b1",
                reason = "minor polish",
                replacement = ReplacementSpec(
                    tempId = "r1",
                    type = BlockType.PARAGRAPH,
                    contentMd = "Binary search runs in O(log n) time for sorted arrays.",
                    audioStartMs = 0L,
                    audioEndMs = 1000L,
                ),
            ),
            SanitizedBlockMutation.InsertAfter(
                afterBlockId = "r1",
                type = BlockType.PARAGRAPH,
                contentMd = "Follows r1",
                audioStartMs = 1000L,
                audioEndMs = 2000L,
            ),
            SanitizedBlockMutation.AppendLines(
                targetBlockId = "r1",
                appendedMd = "Extra detail",
                audioEndMs = 2500L,
            ),
        )
        val sanitized = gatekeeper.sanitize(ops, listOf(existing))
        assertEquals(3, sanitized.size)
        val update = assertIs<SanitizedBlockMutation.UpdateBlock>(sanitized[0])
        assertEquals("b1", update.targetBlockId)
        val insertAfter = assertIs<SanitizedBlockMutation.InsertAfter>(sanitized[1])
        assertEquals("b1", insertAfter.afterBlockId)
        assertEquals("Follows r1", insertAfter.contentMd)
        val appendLines = assertIs<SanitizedBlockMutation.AppendLines>(sanitized[2])
        assertEquals("b1", appendLines.targetBlockId)
    }

    @Test
    fun stripsLeadingHeadingHashesAndPromotesSingleLineHashParagraphs() {
        val ops = listOf(
            SanitizedBlockMutation.AppendBlock(
                type = BlockType.H2,
                contentMd = "## Dynamic Programming",
                audioStartMs = 0L,
                audioEndMs = 1000L,
            ),
            SanitizedBlockMutation.AppendBlock(
                type = BlockType.PARAGRAPH,
                contentMd = "### Recurrence Relation",
                audioStartMs = 1000L,
                audioEndMs = 2000L,
            ),
            SanitizedBlockMutation.AppendBlock(
                type = BlockType.PARAGRAPH,
                contentMd = "# Not a heading\nSecond line stays paragraph",
                audioStartMs = 2000L,
                audioEndMs = 3000L,
            ),
        )
        val sanitized = gatekeeper.sanitize(ops, emptyList())
        assertEquals(3, sanitized.size)

        val h2 = assertIs<SanitizedBlockMutation.AppendBlock>(sanitized[0])
        assertEquals(BlockType.H2, h2.type)
        assertEquals("Dynamic Programming", h2.contentMd)

        val promoted = assertIs<SanitizedBlockMutation.AppendBlock>(sanitized[1])
        assertEquals(BlockType.H3, promoted.type)
        assertEquals("Recurrence Relation", promoted.contentMd)

        val multiLine = assertIs<SanitizedBlockMutation.AppendBlock>(sanitized[2])
        assertEquals(BlockType.PARAGRAPH, multiLine.type)
        assertTrue(multiLine.contentMd.startsWith("# Not a heading"))
    }

    @Test
    fun coalescesAdjacentSameBatchAndCrossChunkNumberedBlocksWithGuards() {
        // 1. Same-batch adjacent numbered appends merge into one multi-line block
        val batchOps = listOf(
            SanitizedBlockMutation.AppendBlock(
                type = BlockType.NUMBERED,
                contentMd = "1. Load input",
                audioStartMs = 0L,
                audioEndMs = 2000L,
            ),
            SanitizedBlockMutation.AppendBlock(
                type = BlockType.NUMBERED,
                contentMd = "1. Sort array",
                audioStartMs = 2000L,
                audioEndMs = 4000L,
            ),
        )
        val mergedBatch = gatekeeper.sanitize(batchOps, emptyList())
        assertEquals(1, mergedBatch.size)
        val merged = assertIs<SanitizedBlockMutation.AppendBlock>(mergedBatch.single())
        assertEquals("1. Load input\n1. Sort array", merged.contentMd)
        assertEquals(4000L, merged.audioEndMs)

        // 2. Cross-chunk numbered append onto DRAFT tail within < 20s converts to AppendLines
        val draftTail = block(
            id = "n1",
            type = BlockType.NUMBERED,
            contentMd = "1. Step one",
            status = BlockStatus.DRAFT,
            startMs = 0L,
            endMs = 5_000L,
        )
        val crossChunk = gatekeeper.sanitize(
            ops = listOf(
                SanitizedBlockMutation.AppendBlock(
                    type = BlockType.NUMBERED,
                    contentMd = "1. Step two",
                    audioStartMs = 10_000L,
                    audioEndMs = 15_000L,
                ),
            ),
            existingBlocks = listOf(draftTail),
        )
        val appended = assertIs<SanitizedBlockMutation.AppendLines>(crossChunk.single())
        assertEquals("n1", appended.targetBlockId)
        assertEquals("1. Step two", appended.appendedMd)

        // 3. Explicit 1. restart after >= 2-item tail is NOT merged
        val twoItemTail = block(
            id = "n2",
            type = BlockType.NUMBERED,
            contentMd = "1. Alpha\n2. Beta",
            status = BlockStatus.DRAFT,
            startMs = 0L,
            endMs = 5_000L,
        )
        val restarted = gatekeeper.sanitize(
            ops = listOf(
                SanitizedBlockMutation.AppendBlock(
                    type = BlockType.NUMBERED,
                    contentMd = "1. New list start",
                    audioStartMs = 8_000L,
                    audioEndMs = 10_000L,
                ),
            ),
            existingBlocks = listOf(twoItemTail),
        )
        assertIs<SanitizedBlockMutation.AppendBlock>(restarted.single())

        // 4. STABLE or USER_LOCKED tail is NEVER coalesced
        val stableTail = draftTail.copy(status = BlockStatus.STABLE)
        val stableRes = gatekeeper.sanitize(
            ops = listOf(
                SanitizedBlockMutation.AppendBlock(
                    type = BlockType.NUMBERED,
                    contentMd = "2. After stable",
                    audioStartMs = 8_000L,
                    audioEndMs = 10_000L,
                ),
            ),
            existingBlocks = listOf(stableTail),
        )
        assertIs<SanitizedBlockMutation.AppendBlock>(stableRes.single())
    }

    @Test
    fun dr07AndDr09EnforcesStrictAnchorsNormalizesNullTypeHeadingUpdatesUpdatesOpenNumberedTailAndDropsBlankHeadings() {
        // 1. DR-07a: strictAnchors = true drops InsertAfter targeting a same-batch retracted anchor (never falls back to AppendBlock)
        val draftBlock = block("d1", BlockType.PARAGRAPH, "Old draft text")
        val strictOps = listOf(
            SanitizedBlockMutation.RetractBlock(targetBlockId = "d1", reason = "superseded"),
            SanitizedBlockMutation.InsertAfter(
                afterBlockId = "d1",
                type = BlockType.H2,
                contentMd = "Misplaced heading if appended",
                audioStartMs = 0L,
                audioEndMs = 1000L,
            ),
        )
        val strictSanitized = gatekeeper.sanitize(
            ops = strictOps,
            existingBlocks = listOf(draftBlock),
            coalesceNumbered = false,
            strictAnchors = true,
        )
        assertEquals(1, strictSanitized.size)
        assertIs<SanitizedBlockMutation.RetractBlock>(strictSanitized.single())

        // 2. DR-07b: UpdateBlock(type = null) targeting an existing H2 strips leading "## " hashes and collapses newlines
        val existingH2 = block("h2_1", BlockType.H2, "Original Title")
        val updateHeading = gatekeeper.sanitize(
            ops = listOf(
                SanitizedBlockMutation.UpdateBlock(
                    targetBlockId = "h2_1",
                    type = null,
                    contentMd = "## Revised Title\nSubtitle",
                ),
            ),
            existingBlocks = listOf(existingH2),
        )
        val emittedUpdate = assertIs<SanitizedBlockMutation.UpdateBlock>(updateHeading.single())
        assertEquals("Revised Title Subtitle", emittedUpdate.contentMd)

        // 3. DR-07c: openConstructTargetId coalescing onto tailExistingNumbered updates topLevelItemCount
        //    so a subsequent "1. New list" restart is respected instead of wrongly coalesced!
        val openNumberedTail = block(
            id = "n_open",
            type = BlockType.NUMBERED,
            contentMd = "1. First step",
            status = BlockStatus.DRAFT,
            startMs = 0L,
            endMs = 2_000L,
        )
        val openTailOps = listOf(
            SanitizedBlockMutation.AppendBlock(
                tempId = "t_open_1",
                type = BlockType.NUMBERED,
                contentMd = "2. Second step",
                audioStartMs = 2_500L,
                audioEndMs = 4_000L,
            ),
            SanitizedBlockMutation.AppendBlock(
                type = BlockType.NUMBERED,
                contentMd = "1. Brand new list",
                audioStartMs = 6_000L,
                audioEndMs = 8_000L,
            ),
        )
        val openTailRes = gatekeeper.sanitize(
            ops = openTailOps,
            existingBlocks = listOf(openNumberedTail),
            openConstructTargetId = "n_open",
        )
        assertEquals(2, openTailRes.size)
        assertIs<SanitizedBlockMutation.AppendLines>(openTailRes[0])
        val restartBlock = assertIs<SanitizedBlockMutation.AppendBlock>(openTailRes[1])
        assertEquals("1. Brand new list", restartBlock.contentMd)

        // 4. DR-09: Degenerate "##   " headings are dropped cleanly
        val blankHeadingOps = listOf(
            SanitizedBlockMutation.AppendBlock(
                type = BlockType.H2,
                contentMd = "##   ",
                audioStartMs = 0L,
                audioEndMs = 500L,
            ),
            SanitizedBlockMutation.AppendBlock(
                type = BlockType.H3,
                contentMd = "### Valid Heading",
                audioStartMs = 500L,
                audioEndMs = 1000L,
            ),
        )
        val blankRes = gatekeeper.sanitize(blankHeadingOps, emptyList())
        assertEquals(1, blankRes.size)
        val validHeading = assertIs<SanitizedBlockMutation.AppendBlock>(blankRes.single())
        assertEquals("Valid Heading", validHeading.contentMd)
    }

    @Test
    fun sameBatchNumberedCoalescingRespectsExplicitRestartStatusesFlagBatchCapAndUnicodeLineBreaks() {
        fun numAppend(
            md: String,
            startMs: Long = 0L,
            endMs: Long = startMs + 1000L,
            status: BlockStatus = BlockStatus.DRAFT,
        ) = SanitizedBlockMutation.AppendBlock(
            type = BlockType.NUMBERED,
            contentMd = md,
            audioStartMs = startMs,
            audioEndMs = endMs,
            targetStatus = status,
        )

        // 1. Multi-item block followed by explicit "1." restart stays 2 separate blocks
        val multiThenRestart = gatekeeper.sanitize(
            listOf(numAppend("1. A\n2. B", 0L), numAppend("1. New list", 1000L)),
            emptyList(),
        )
        assertEquals(2, multiThenRestart.size)
        assertEquals("1. A\n2. B", assertIs<SanitizedBlockMutation.AppendBlock>(multiThenRestart[0]).contentMd)
        assertEquals("1. New list", assertIs<SanitizedBlockMutation.AppendBlock>(multiThenRestart[1]).contentMd)

        // 2. Three single-item "1." appends still coalesce into one block
        val threeOnes = gatekeeper.sanitize(
            listOf(numAppend("1. A", 0L), numAppend("1. B", 1000L), numAppend("1. C", 2000L)),
            emptyList(),
        )
        assertEquals("1. A\n1. B\n1. C", assertIs<SanitizedBlockMutation.AppendBlock>(threeOnes.single()).contentMd)

        // 3. Sequential ["1. A", "2. B", "1. New"] splits before the restart
        val seqThenRestart = gatekeeper.sanitize(
            listOf(numAppend("1. A", 0L), numAppend("2. B", 1000L), numAppend("1. New", 2000L)),
            emptyList(),
        )
        assertEquals(2, seqThenRestart.size)
        assertEquals("1. A\n2. B", assertIs<SanitizedBlockMutation.AppendBlock>(seqThenRestart[0]).contentMd)
        assertEquals("1. New", assertIs<SanitizedBlockMutation.AppendBlock>(seqThenRestart[1]).contentMd)

        // 4. Cross-chunk ["3. Continue", "1. New"] onto >=2-item DRAFT tail appends "3. Continue" and starts a new block for "1. New"
        val existingTail = block(
            id = "n_tail",
            type = BlockType.NUMBERED,
            contentMd = "1. A\n2. B",
            status = BlockStatus.DRAFT,
            startMs = 0L,
            endMs = 4000L,
        )
        val crossContinueThenRestart = gatekeeper.sanitize(
            listOf(numAppend("3. Continue", 6000L, 8000L), numAppend("1. New", 8000L, 10_000L)),
            listOf(existingTail),
        )
        assertEquals(2, crossContinueThenRestart.size)
        val contLines = assertIs<SanitizedBlockMutation.AppendLines>(crossContinueThenRestart[0])
        assertEquals("n_tail", contLines.targetBlockId)
        assertEquals("3. Continue", contLines.appendedMd)
        assertEquals("1. New", assertIs<SanitizedBlockMutation.AppendBlock>(crossContinueThenRestart[1]).contentMd)

        // 5. RETRACTED / USER_LOCKED appends, USER_LOCKED tail, and coalesceNumbered = false are never coalesced
        val retractedBatch = gatekeeper.sanitize(
            listOf(
                numAppend("1. R1", status = BlockStatus.RETRACTED),
                numAppend("1. R2", status = BlockStatus.RETRACTED),
            ),
            emptyList(),
        )
        assertEquals(2, retractedBatch.size)

        val lockedTail = existingTail.copy(id = "n_locked", contentMd = "1. Locked", status = BlockStatus.USER_LOCKED)
        val afterLocked = gatekeeper.sanitize(listOf(numAppend("2. Next", 5000L, 6000L)), listOf(lockedTail))
        assertIs<SanitizedBlockMutation.AppendBlock>(afterLocked.single())

        val disabled = gatekeeper.sanitize(
            listOf(numAppend("1. One", 0L), numAppend("1. Two", 1000L)),
            emptyList(),
            coalesceNumbered = false,
        )
        assertEquals(2, disabled.size)

        // 6. Batch cap protects lectureMutexes against oversized ops lists
        val oversized = (1..600).map { i ->
            SanitizedBlockMutation.AppendBlock(
                type = BlockType.PARAGRAPH,
                contentMd = "Line $i",
                audioStartMs = i * 10L,
                audioEndMs = i * 10L + 5L,
            )
        }
        assertEquals(AntiFlickerGatekeeper.MAX_OPS_PER_BATCH, gatekeeper.sanitize(oversized, emptyList()).size)

        // 7. Bare CR / NEL / LS / PS prevent false single-line heading promotion and collapse inside headings
        val unicodeBreaks = gatekeeper.sanitize(
            listOf(
                SanitizedBlockMutation.AppendBlock(type = BlockType.PARAGRAPH, contentMd = "# Line1\rLine2", audioStartMs = 0L, audioEndMs = 100L),
                SanitizedBlockMutation.AppendBlock(type = BlockType.PARAGRAPH, contentMd = "## Line1\u2028Line2", audioStartMs = 100L, audioEndMs = 200L),
                SanitizedBlockMutation.AppendBlock(type = BlockType.H2, contentMd = "## Part1\rPart2\u0085Part3\u2029Part4", audioStartMs = 200L, audioEndMs = 300L),
            ),
            emptyList(),
        )
        assertEquals(BlockType.PARAGRAPH, assertIs<SanitizedBlockMutation.AppendBlock>(unicodeBreaks[0]).type)
        assertEquals(BlockType.PARAGRAPH, assertIs<SanitizedBlockMutation.AppendBlock>(unicodeBreaks[1]).type)
        assertEquals("Part1 Part2 Part3 Part4", assertIs<SanitizedBlockMutation.AppendBlock>(unicodeBreaks[2]).contentMd)
    }

    @Test
    fun dr4GuardsEmptyParentRestartCrossChunkStatusesStartNumberLinearAppendLinesAndUnicodeHeadings() {
        // DR4-01: Empty parent list marker "1. \n  - Sub" triggers isExplicitRestart in same-batch & cross-chunk
        val sameBatchEmptyParent = gatekeeper.sanitize(
            listOf(
                SanitizedBlockMutation.AppendBlock(type = BlockType.NUMBERED, contentMd = "1. A\n2. B", audioStartMs = 0L, audioEndMs = 1000L),
                SanitizedBlockMutation.AppendBlock(type = BlockType.NUMBERED, contentMd = "1. \n  - Sub", audioStartMs = 1000L, audioEndMs = 2000L),
            ),
            emptyList(),
        )
        assertEquals(2, sameBatchEmptyParent.size)

        val twoItemTail = block("n_two", BlockType.NUMBERED, "1. A\n2. B", status = BlockStatus.DRAFT, startMs = 0L, endMs = 4000L)
        val crossEmptyParent = gatekeeper.sanitize(
            listOf(SanitizedBlockMutation.AppendBlock(type = BlockType.NUMBERED, contentMd = "1. \n  - Sub", audioStartMs = 6000L, audioEndMs = 7000L)),
            listOf(twoItemTail),
        )
        assertIs<SanitizedBlockMutation.AppendBlock>(crossEmptyParent.single())

        // DR4-02a: Cross-chunk RETRACTED / USER_LOCKED / blank incoming NUMBERED ops must NEVER become AppendLines
        val singleDraftTail = block("n_one", BlockType.NUMBERED, "1. Step one", status = BlockStatus.DRAFT, startMs = 0L, endMs = 4000L)
        val guardedIncoming = listOf(
            SanitizedBlockMutation.AppendBlock(type = BlockType.NUMBERED, contentMd = "1. Mistaken", audioStartMs = 6000L, audioEndMs = 7000L, targetStatus = BlockStatus.RETRACTED),
            SanitizedBlockMutation.AppendBlock(type = BlockType.NUMBERED, contentMd = "2. Locked", audioStartMs = 6000L, audioEndMs = 7000L, targetStatus = BlockStatus.USER_LOCKED),
            SanitizedBlockMutation.AppendBlock(type = BlockType.NUMBERED, contentMd = "   ", audioStartMs = 6000L, audioEndMs = 7000L),
        )
        for (incoming in guardedIncoming) {
            val res = gatekeeper.sanitize(listOf(incoming), listOf(singleDraftTail))
            assertIs<SanitizedBlockMutation.AppendBlock>(res.single(), "Expected AppendBlock for $incoming")
        }

        // DR4-02b: 1-item tail starting >= 2 ("3. Final step" or "5. \n  - Sub") followed by "1. ..." is an explicit restart
        for (tailContent in listOf("3. Final step", "5. \n  - Sub")) {
            val highStartTail = block("n_high", BlockType.NUMBERED, tailContent, status = BlockStatus.DRAFT, startMs = 0L, endMs = 4000L)
            val restartRes = gatekeeper.sanitize(
                listOf(SanitizedBlockMutation.AppendBlock(type = BlockType.NUMBERED, contentMd = "1. New list", audioStartMs = 6000L, audioEndMs = 7000L)),
                listOf(highStartTail),
            )
            assertIs<SanitizedBlockMutation.AppendBlock>(restartRes.single(), "Expected restart after '$tailContent'")
        }

        // DR4-03: Repeated AppendLines onto tailExistingNumbered stay linear (no eager O(M^2) re-scan)
        //         while still accurately detecting multi-item tail on step 3 and RetractBlock downgrade
        val perfTail = block("n_perf", BlockType.NUMBERED, "1. Seed", status = BlockStatus.DRAFT, startMs = 0L, endMs = 1000L)
        val chunkLine = "2. " + "x".repeat(2048)
        val manyAppends = (1..499).map { idx ->
            SanitizedBlockMutation.AppendLines(
                targetBlockId = "n_perf",
                appendedMd = chunkLine,
                audioEndMs = 1000L + idx * 10L,
            )
        } + SanitizedBlockMutation.AppendBlock(
            type = BlockType.NUMBERED,
            contentMd = "1. Restart after many appends",
            audioStartMs = 7000L,
            audioEndMs = 8000L,
        )
        val startNs = System.nanoTime()
        val perfOut = gatekeeper.sanitize(manyAppends, listOf(perfTail))
        val elapsedMs = (System.nanoTime() - startNs) / 1_000_000L
        assertEquals(500, perfOut.size)
        assertIs<SanitizedBlockMutation.AppendBlock>(perfOut.last())
        assertTrue(elapsedMs < 1_500L, "Expected linear sanitize time (<1500ms), took ${elapsedMs}ms")

        val appendThenRetractTail = block("p_mat", BlockType.PARAGRAPH, "Binary search requires a sorted array", status = BlockStatus.DRAFT)
        val retractAfterAppend = gatekeeper.sanitize(
            listOf(
                SanitizedBlockMutation.AppendLines(targetBlockId = "p_mat", appendedMd = "and runs in O(log n) time overall", audioEndMs = 2000L),
                SanitizedBlockMutation.RetractBlock(
                    targetBlockId = "p_mat",
                    reason = "polish",
                    replacement = ReplacementSpec(
                        type = BlockType.PARAGRAPH,
                        contentMd = "Binary search requires a sorted array and runs in O(log n) time always",
                        audioStartMs = 0L,
                        audioEndMs = 2000L,
                    ),
                ),
            ),
            listOf(appendThenRetractTail),
        )
        assertIs<SanitizedBlockMutation.UpdateBlock>(retractAfterAppend[1])

        // DR4-05: Unicode line terminators before/after leading '#' are collapsed before hash stripping
        val existingH2 = block("h_u_upd", BlockType.H2, "Old")
        val unicodeHeadings = gatekeeper.sanitize(
            listOf(
                SanitizedBlockMutation.AppendBlock(type = BlockType.H2, contentMd = "##\u2028Title", audioStartMs = 0L, audioEndMs = 100L),
                SanitizedBlockMutation.AppendBlock(type = BlockType.H2, contentMd = "\u2028## Leading", audioStartMs = 100L, audioEndMs = 200L),
                SanitizedBlockMutation.AppendBlock(type = BlockType.H2, contentMd = "##\u2028", audioStartMs = 200L, audioEndMs = 300L),
                SanitizedBlockMutation.UpdateBlock(targetBlockId = "h_u_upd", type = null, contentMd = "\u0085##\u2029Updated"),
            ),
            listOf(existingH2),
        )
        assertEquals(3, unicodeHeadings.size)
        assertEquals("Title", assertIs<SanitizedBlockMutation.AppendBlock>(unicodeHeadings[0]).contentMd)
        assertEquals("Leading", assertIs<SanitizedBlockMutation.AppendBlock>(unicodeHeadings[1]).contentMd)
        assertEquals("Updated", assertIs<SanitizedBlockMutation.UpdateBlock>(unicodeHeadings[2]).contentMd)
    }

    private fun block(
        id: String,
        type: BlockType,
        contentMd: String,
        codeLang: String? = null,
        status: BlockStatus = BlockStatus.DRAFT,
        startMs: Long = 0L,
        endMs: Long = 1000L,
    ): NoteBlock = NoteBlock(
        id = id,
        lectureId = "lec-1",
        sortKey = id,
        type = type,
        contentMd = contentMd,
        codeLang = codeLang,
        audioStartMs = startMs,
        audioEndMs = endMs,
        status = status,
        revision = 1L,
        updatedAt = endMs,
    )
}
