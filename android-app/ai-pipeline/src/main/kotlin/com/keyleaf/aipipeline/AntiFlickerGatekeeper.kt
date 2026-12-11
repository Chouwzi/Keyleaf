package com.keyleaf.aipipeline

import com.keyleaf.core.model.BlockStatus
import com.keyleaf.core.model.BlockType
import com.keyleaf.core.model.NoteBlock
import com.keyleaf.core.model.SanitizedBlockMutation
import java.text.Normalizer

class AntiFlickerGatekeeper {
    fun sanitize(
        ops: List<SanitizedBlockMutation>,
        existingBlocks: List<NoteBlock>,
        openConstructTargetId: String? = null,
        coalesceNumbered: Boolean = true,
        strictAnchors: Boolean = false,
    ): List<SanitizedBlockMutation> {
        val boundedOps = if (ops.size > MAX_OPS_PER_BATCH) ops.take(MAX_OPS_PER_BATCH) else ops
        val normalizedOps = normalizeOpsForHeadingsAndNumbered(boundedOps, coalesceNumbered)
        val blocksById = existingBlocks.associateBy { it.id }.toMutableMap()
        val activeTail = existingBlocks.lastOrNull { it.status != BlockStatus.RETRACTED }

        var tailExistingCode: CodeTail? = if (
            activeTail != null &&
            activeTail.type == BlockType.CODE &&
            activeTail.status != BlockStatus.USER_LOCKED
        ) {
            CodeTail(
                blockId = activeTail.id,
                normalizedLang = normalizeCodeLang(activeTail.codeLang),
                audioEndMs = activeTail.audioEndMs,
            )
        } else {
            null
        }

        var tailExistingNumbered: NumberedTail? = if (activeTail != null) {
            numberedTailFromBlock(activeTail, coalesceNumbered)
        } else {
            null
        }

        var pendingOpenTargetId = openConstructTargetId
        val output = mutableListOf<SanitizedBlockMutation>()
        val batchTempState = mutableMapOf<String, NoteBlock>()
        val pendingAppendsById = mutableMapOf<String, MutableList<String>>()
        val tempAliases = mutableMapOf<String, String>()
        var lastBatchAppendCodeIndex: Int? = null

        fun resolveTarget(rawId: String): Pair<String, NoteBlock?> {
            val canonicalId = tempAliases[rawId] ?: rawId
            val target = blocksById[canonicalId] ?: batchTempState[canonicalId]
            return canonicalId to target
        }

        fun updateBlockState(blockId: String, updated: NoteBlock) {
            pendingAppendsById.remove(blockId)
            if (blockId in blocksById) {
                blocksById[blockId] = updated
            } else {
                batchTempState[blockId] = updated
            }
        }

        for (rawOp in normalizedOps) {
            when (rawOp) {
                is SanitizedBlockMutation.UpdateBlock -> {
                    val (resolvedId, target) = resolveTarget(rawOp.targetBlockId)
                    if (target == null) continue
                    if (target.status == BlockStatus.USER_LOCKED || target.status == BlockStatus.RETRACTED) {
                        continue
                    }
                    val effectiveType = rawOp.type ?: target.type
                    val (normalizedType, normalizedMd) = normalizeHeadingTypeAndContent(effectiveType, rawOp.contentMd)
                    if (isHeadingType(normalizedType) && normalizedMd.isBlank()) {
                        continue
                    }
                    val emittedType = if (rawOp.type != null || normalizedType != target.type) normalizedType else null
                    val emittedOp = if (
                        resolvedId != rawOp.targetBlockId ||
                        emittedType != rawOp.type ||
                        normalizedMd != rawOp.contentMd
                    ) {
                        rawOp.copy(
                            targetBlockId = resolvedId,
                            type = emittedType,
                            contentMd = normalizedMd,
                        )
                    } else {
                        rawOp
                    }
                    output.add(emittedOp)
                    val updatedBlock = target.copy(
                        type = normalizedType,
                        contentMd = normalizedMd,
                        codeLang = rawOp.codeLang ?: target.codeLang,
                        calloutKind = rawOp.calloutKind ?: target.calloutKind,
                        status = rawOp.targetStatus ?: target.status,
                    )
                    updateBlockState(target.id, updatedBlock)
                    if (tailExistingCode?.blockId == target.id) {
                        tailExistingCode = codeTailFromBlock(updatedBlock)
                    }
                    if (tailExistingNumbered?.blockId == target.id) {
                        tailExistingNumbered = numberedTailFromBlock(updatedBlock, coalesceNumbered)
                    }
                    if (pendingOpenTargetId == target.id) {
                        pendingOpenTargetId = if (ContextBuilder.isOpenConstruct(updatedBlock)) updatedBlock.id else null
                    }
                    lastBatchAppendCodeIndex = null
                }

                is SanitizedBlockMutation.AppendLines -> {
                    val (resolvedId, target) = resolveTarget(rawOp.targetBlockId)
                    if (target == null) continue
                    if (target.status == BlockStatus.USER_LOCKED || target.status == BlockStatus.RETRACTED) {
                        continue
                    }
                    val safeEndMs = maxOf(target.audioEndMs, rawOp.audioEndMs)
                    val normalizedOp = rawOp.copy(targetBlockId = resolvedId, audioEndMs = safeEndMs)
                    output.add(normalizedOp)
                    appendBlockContent(target, rawOp.appendedMd, safeEndMs, blocksById, batchTempState, pendingAppendsById)
                    if (tailExistingCode?.blockId == target.id) {
                        tailExistingCode = tailExistingCode.copy(audioEndMs = safeEndMs)
                    }
                    if (tailExistingNumbered?.blockId == target.id) {
                        tailExistingNumbered = tailExistingNumbered.copy(audioEndMs = safeEndMs)
                    }
                    if (pendingOpenTargetId == target.id) {
                        pendingOpenTargetId = null
                    }
                    lastBatchAppendCodeIndex = null
                }

                is SanitizedBlockMutation.RetractBlock -> {
                    val (resolvedId, target) = resolveTarget(rawOp.targetBlockId)
                    if (target == null) continue
                    if (target.status == BlockStatus.USER_LOCKED || target.status == BlockStatus.RETRACTED) {
                        continue
                    }
                    val replacement = rawOp.replacement
                    if (
                        replacement != null &&
                        shouldDowngradeRetract(
                            materializeBlockContent(target, blocksById, batchTempState, pendingAppendsById),
                            replacement.contentMd,
                        )
                    ) {
                        val downgraded = SanitizedBlockMutation.UpdateBlock(
                            targetBlockId = target.id,
                            type = replacement.type,
                            contentMd = replacement.contentMd,
                            codeLang = replacement.codeLang,
                            calloutKind = replacement.calloutKind,
                            targetStatus = replacement.targetStatus,
                        )
                        output.add(downgraded)
                        val updatedBlock = target.copy(
                            type = replacement.type,
                            contentMd = replacement.contentMd,
                            codeLang = replacement.codeLang,
                            calloutKind = replacement.calloutKind,
                            status = replacement.targetStatus,
                        )
                        updateBlockState(target.id, updatedBlock)
                        replacement.tempId?.takeIf { it.isNotBlank() && it != target.id }?.let { repTempId ->
                            tempAliases[repTempId] = target.id
                        }
                        if (tailExistingCode?.blockId == target.id) {
                            tailExistingCode = codeTailFromBlock(updatedBlock)
                        }
                        if (tailExistingNumbered?.blockId == target.id) {
                            tailExistingNumbered = numberedTailFromBlock(updatedBlock, coalesceNumbered)
                        }
                        if (pendingOpenTargetId == target.id) {
                            pendingOpenTargetId = if (ContextBuilder.isOpenConstruct(updatedBlock)) updatedBlock.id else null
                        }
                    } else {
                        val emittedOp = if (resolvedId != rawOp.targetBlockId) {
                            rawOp.copy(targetBlockId = resolvedId)
                        } else {
                            rawOp
                        }
                        output.add(emittedOp)
                        updateBlockState(target.id, target.copy(status = BlockStatus.RETRACTED))
                        replacement?.tempId?.takeIf { it.isNotBlank() }?.let { repTempId ->
                            pendingAppendsById.remove(repTempId)
                            batchTempState[repTempId] = tempBlockFromReplacement(repTempId, replacement)
                        }
                        if (tailExistingCode?.blockId == target.id) {
                            tailExistingCode = null
                        }
                        if (tailExistingNumbered?.blockId == target.id) {
                            tailExistingNumbered = null
                        }
                        if (pendingOpenTargetId == target.id) {
                            pendingOpenTargetId = null
                        }
                    }
                    lastBatchAppendCodeIndex = null
                }

                is SanitizedBlockMutation.InsertAfter -> {
                    val (resolvedAfterId, anchor) = resolveTarget(rawOp.afterBlockId)
                    val isValidAnchor = anchor != null && anchor.status != BlockStatus.RETRACTED
                    if (!isValidAnchor) {
                        if (strictAnchors) {
                            continue
                        }
                        // Missing or retracted anchor falls back to AppendBlock so spoken content is never dropped or hidden
                        val fallback = SanitizedBlockMutation.AppendBlock(
                            tempId = rawOp.tempId,
                            type = rawOp.type,
                            contentMd = rawOp.contentMd,
                            codeLang = rawOp.codeLang,
                            calloutKind = rawOp.calloutKind,
                            audioStartMs = rawOp.audioStartMs,
                            audioEndMs = rawOp.audioEndMs,
                            targetStatus = rawOp.targetStatus,
                        )
                        lastBatchAppendCodeIndex = handleAppendBlock(
                            op = fallback,
                            output = output,
                            blocksById = blocksById,
                            batchTempState = batchTempState,
                            pendingAppendsById = pendingAppendsById,
                            tempAliases = tempAliases,
                            openTargetId = pendingOpenTargetId,
                            clearOpenTarget = { pendingOpenTargetId = null },
                            tailExistingCode = tailExistingCode,
                            updateExistingTail = { tailExistingCode = it },
                            tailExistingNumbered = tailExistingNumbered,
                            updateExistingNumberedTail = { tailExistingNumbered = it },
                            coalesceNumbered = coalesceNumbered,
                            lastBatchAppendCodeIndex = lastBatchAppendCodeIndex,
                        )
                    } else {
                        // InsertAfter after USER_LOCKED or same-batch tempId anchor is explicitly allowed
                        val emittedOp = if (resolvedAfterId != rawOp.afterBlockId) {
                            rawOp.copy(afterBlockId = resolvedAfterId)
                        } else {
                            rawOp
                        }
                        output.add(emittedOp)
                        rawOp.tempId?.takeIf { it.isNotBlank() }?.let { tid ->
                            pendingAppendsById.remove(tid)
                            batchTempState[tid] = tempBlockFromInsertAfter(tid, emittedOp)
                        }
                        tailExistingCode = null
                        tailExistingNumbered = null
                        lastBatchAppendCodeIndex = null
                        pendingOpenTargetId = null
                    }
                }

                is SanitizedBlockMutation.AppendBlock -> {
                    lastBatchAppendCodeIndex = handleAppendBlock(
                        op = rawOp,
                        output = output,
                        blocksById = blocksById,
                        batchTempState = batchTempState,
                        pendingAppendsById = pendingAppendsById,
                        tempAliases = tempAliases,
                        openTargetId = pendingOpenTargetId,
                        clearOpenTarget = { pendingOpenTargetId = null },
                        tailExistingCode = tailExistingCode,
                        updateExistingTail = { tailExistingCode = it },
                        tailExistingNumbered = tailExistingNumbered,
                        updateExistingNumberedTail = { tailExistingNumbered = it },
                        coalesceNumbered = coalesceNumbered,
                        lastBatchAppendCodeIndex = lastBatchAppendCodeIndex,
                    )
                }
            }
        }

        return output
    }

    private fun codeTailFromBlock(block: NoteBlock): CodeTail? {
        if (block.type != BlockType.CODE) return null
        if (block.status == BlockStatus.USER_LOCKED || block.status == BlockStatus.RETRACTED) return null
        return CodeTail(
            blockId = block.id,
            normalizedLang = normalizeCodeLang(block.codeLang),
            audioEndMs = block.audioEndMs,
        )
    }

    private fun numberedTailFromBlock(block: NoteBlock, coalesceNumbered: Boolean): NumberedTail? {
        if (!coalesceNumbered) return null
        if (block.type != BlockType.NUMBERED || block.status != BlockStatus.DRAFT) return null
        return NumberedTail(
            blockId = block.id,
            audioEndMs = block.audioEndMs,
        )
    }

    private fun appendBlockContent(
        target: NoteBlock,
        appendedMd: String,
        safeEndMs: Long,
        blocksById: MutableMap<String, NoteBlock>,
        batchTempState: MutableMap<String, NoteBlock>,
        pendingAppendsById: MutableMap<String, MutableList<String>>,
    ) {
        pendingAppendsById.getOrPut(target.id) { mutableListOf(target.contentMd) }.add(appendedMd)
        val updated = target.copy(audioEndMs = safeEndMs)
        if (target.id in blocksById) {
            blocksById[target.id] = updated
        } else {
            batchTempState[target.id] = updated
        }
    }

    private fun materializeBlockContent(
        target: NoteBlock,
        blocksById: MutableMap<String, NoteBlock>,
        batchTempState: MutableMap<String, NoteBlock>,
        pendingAppendsById: MutableMap<String, MutableList<String>>,
    ): String {
        val parts = pendingAppendsById.remove(target.id) ?: return target.contentMd
        val merged = parts.joinToString("\n")
        val updated = target.copy(contentMd = merged)
        if (target.id in blocksById) {
            blocksById[target.id] = updated
        } else {
            batchTempState[target.id] = updated
        }
        return merged
    }

    private fun isHeadingType(type: BlockType): Boolean =
        type == BlockType.H1 || type == BlockType.H2 || type == BlockType.H3

    private fun containsLineTerminator(text: String): Boolean =
        text.any { it == '\n' || it == '\r' || it == '\u0085' || it == '\u2028' || it == '\u2029' }

    private fun trimLeadingLineTerminators(text: String): String =
        text.trimStart { it == '\n' || it == '\r' || it == '\u0085' || it == '\u2028' || it == '\u2029' }

    private fun normalizeHeadingTypeAndContent(
        type: BlockType,
        contentMd: String,
    ): Pair<BlockType, String> {
        val trimmed = contentMd.trim()
        if (type == BlockType.PARAGRAPH && !containsLineTerminator(contentMd)) {
            val match = SINGLE_LINE_HEADING_PREFIX_REGEX.find(trimmed)
            if (match != null) {
                val title = trimmed.substring(match.value.length).trim()
                if (title.isNotEmpty()) {
                    val promoted = when (match.groupValues[1].length) {
                        1 -> BlockType.H1
                        2 -> BlockType.H2
                        else -> BlockType.H3
                    }
                    return promoted to title
                }
            }
        }
        if (isHeadingType(type)) {
            val cleaned = contentMd
                .replace(NEWLINE_RUN_REGEX, " ")
                .trim()
                .replace(LEADING_HEADING_HASH_REGEX, "")
                .trim()
            return type to cleaned
        }
        return type to contentMd
    }

    private fun normalizeOpsForHeadingsAndNumbered(
        ops: List<SanitizedBlockMutation>,
        coalesceNumbered: Boolean,
    ): List<SanitizedBlockMutation> {
        val headingNormalized = ops.mapNotNull { op ->
            when (op) {
                is SanitizedBlockMutation.AppendBlock -> {
                    val (t, md) = normalizeHeadingTypeAndContent(op.type, op.contentMd)
                    if (isHeadingType(t) && md.isBlank()) {
                        null
                    } else if (t == op.type && md == op.contentMd) {
                        op
                    } else {
                        op.copy(type = t, contentMd = md)
                    }
                }
                is SanitizedBlockMutation.InsertAfter -> {
                    val (t, md) = normalizeHeadingTypeAndContent(op.type, op.contentMd)
                    if (isHeadingType(t) && md.isBlank()) {
                        null
                    } else if (t == op.type && md == op.contentMd) {
                        op
                    } else {
                        op.copy(type = t, contentMd = md)
                    }
                }
                is SanitizedBlockMutation.UpdateBlock -> op
                is SanitizedBlockMutation.RetractBlock -> {
                    val rep = op.replacement ?: return@mapNotNull op
                    val (t, md) = normalizeHeadingTypeAndContent(rep.type, rep.contentMd)
                    if (isHeadingType(t) && md.isBlank()) {
                        null
                    } else if (t == rep.type && md == rep.contentMd) {
                        op
                    } else {
                        op.copy(replacement = rep.copy(type = t, contentMd = md))
                    }
                }
                is SanitizedBlockMutation.AppendLines -> op
            }
        }

        if (!coalesceNumbered || headingNormalized.size <= 1) return headingNormalized

        val entries = mutableListOf<CoalescedAppendEntry>()
        for (op in headingNormalized) {
            val prevEntry = entries.lastOrNull()
            val prev = prevEntry?.op as? SanitizedBlockMutation.AppendBlock
            val curr = op as? SanitizedBlockMutation.AppendBlock
            if (
                prevEntry != null &&
                prev != null &&
                curr != null &&
                prev.type == BlockType.NUMBERED &&
                curr.type == BlockType.NUMBERED &&
                prev.tempId.isNullOrBlank() &&
                curr.tempId.isNullOrBlank() &&
                prev.targetStatus != BlockStatus.RETRACTED &&
                prev.targetStatus != BlockStatus.USER_LOCKED &&
                prev.targetStatus == curr.targetStatus &&
                prev.contentMd.isNotBlank() &&
                curr.contentMd.isNotBlank()
            ) {
                val currFirstNum = parseFirstOrderedNumber(curr.contentMd)
                val isExplicitRestart =
                    currFirstNum == 1 && (prevEntry.initialItemCount >= 2 || prevEntry.maxStartNumber >= 2)
                if (!isExplicitRestart) {
                    val lines = prevEntry.lines ?: mutableListOf(prev.contentMd.trimEnd()).also {
                        prevEntry.lines = it
                    }
                    val currTrimmed = trimLeadingLineTerminators(curr.contentMd).trimEnd()
                    lines.add(currTrimmed)
                    if (currFirstNum != null && currFirstNum > prevEntry.maxStartNumber) {
                        prevEntry.maxStartNumber = currFirstNum
                    }
                    prevEntry.op = prev.copy(
                        audioEndMs = maxOf(prev.audioEndMs, curr.audioEndMs),
                    )
                    continue
                }
            }
            val initialCount = if (curr != null && curr.type == BlockType.NUMBERED) {
                countTopLevelListItems(curr.contentMd)
            } else {
                0
            }
            val startNum = if (curr != null && curr.type == BlockType.NUMBERED) {
                parseFirstOrderedNumber(curr.contentMd) ?: 0
            } else {
                0
            }
            entries.add(
                CoalescedAppendEntry(
                    op = op,
                    initialItemCount = initialCount,
                    maxStartNumber = startNum,
                ),
            )
        }
        return entries.map { entry ->
            val lines = entry.lines
            val appendOp = entry.op as? SanitizedBlockMutation.AppendBlock
            if (lines != null && appendOp != null) {
                appendOp.copy(contentMd = lines.joinToString("\n"))
            } else {
                entry.op
            }
        }
    }

    private fun countTopLevelListItems(contentMd: String): Int {
        val nonBlank = contentMd.split(LINE_SPLIT_REGEX).filter { it.isNotBlank() }
        if (nonBlank.isEmpty()) return 0
        val minIndent = nonBlank.minOf { line ->
            var n = 0
            for (ch in line) {
                when (ch) {
                    ' ' -> n += 1
                    '\t' -> n += 2
                    else -> break
                }
            }
            n
        }
        return nonBlank.count { line ->
            var n = 0
            for (ch in line) {
                when (ch) {
                    ' ' -> n += 1
                    '\t' -> n += 2
                    else -> break
                }
            }
            n == minIndent
        }
    }

    private fun parseFirstOrderedNumber(contentMd: String): Int? {
        val firstLine = contentMd.split(LINE_SPLIT_REGEX).firstOrNull { it.isNotBlank() }?.trim() ?: return null
        val match = ORDERED_PREFIX_REGEX.find(firstLine) ?: return null
        return match.groupValues[1].toIntOrNull()?.takeIf { it in 1..1_000_000 }
    }

    private fun handleAppendBlock(
        op: SanitizedBlockMutation.AppendBlock,
        output: MutableList<SanitizedBlockMutation>,
        blocksById: MutableMap<String, NoteBlock>,
        batchTempState: MutableMap<String, NoteBlock>,
        pendingAppendsById: MutableMap<String, MutableList<String>>,
        tempAliases: MutableMap<String, String>,
        openTargetId: String?,
        clearOpenTarget: () -> Unit,
        tailExistingCode: CodeTail?,
        updateExistingTail: (CodeTail?) -> Unit,
        tailExistingNumbered: NumberedTail?,
        updateExistingNumberedTail: (NumberedTail?) -> Unit,
        coalesceNumbered: Boolean,
        lastBatchAppendCodeIndex: Int?,
    ): Int? {
        // 1. Coalesce open_construct if matching block type & non-USER_LOCKED
        if (openTargetId != null) {
            val openTarget = blocksById[openTargetId]
            val langCompatible = op.type != BlockType.CODE ||
                op.codeLang.isNullOrBlank() ||
                normalizeCodeLang(op.codeLang) == normalizeCodeLang(openTarget?.codeLang)
            if (
                openTarget != null &&
                openTarget.status != BlockStatus.USER_LOCKED &&
                openTarget.status != BlockStatus.RETRACTED &&
                openTarget.type == op.type &&
                langCompatible
            ) {
                val safeEnd = maxOf(openTarget.audioEndMs, op.audioEndMs)
                output.add(
                    SanitizedBlockMutation.AppendLines(
                        targetBlockId = openTarget.id,
                        appendedMd = op.contentMd,
                        audioEndMs = safeEnd,
                    )
                )
                appendBlockContent(openTarget, op.contentMd, safeEnd, blocksById, batchTempState, pendingAppendsById)
                op.tempId?.takeIf { it.isNotBlank() }?.let { tid ->
                    tempAliases[tid] = openTarget.id
                }
                clearOpenTarget()
                if (tailExistingCode?.blockId == openTarget.id) {
                    updateExistingTail(tailExistingCode.copy(audioEndMs = safeEnd))
                }
                if (tailExistingNumbered?.blockId == openTarget.id) {
                    updateExistingNumberedTail(tailExistingNumbered.copy(audioEndMs = safeEnd))
                }
                return null
            }
            clearOpenTarget()
        }

        // 2. Adjacent CODE merge (< 15,000 ms, same normalized language)
        if (op.type == BlockType.CODE) {
            val normLang = normalizeCodeLang(op.codeLang)
            if (normLang != null) {
                // 2a. Merge into a prior AppendBlock(CODE) from the same batch
                if (lastBatchAppendCodeIndex != null) {
                    val prevOp = output[lastBatchAppendCodeIndex] as? SanitizedBlockMutation.AppendBlock
                    val prevLang = normalizeCodeLang(prevOp?.codeLang)
                    if (prevOp != null && prevLang == normLang && (op.audioStartMs - prevOp.audioEndMs) < CODE_MERGE_GAP_MS) {
                        val safeEnd = maxOf(prevOp.audioEndMs, op.audioEndMs)
                        val incomingTempId = op.tempId?.takeIf { it.isNotBlank() }
                        val mergedTempId = prevOp.tempId?.takeIf { it.isNotBlank() } ?: incomingTempId
                        val mergedOp = prevOp.copy(
                            tempId = mergedTempId,
                            contentMd = prevOp.contentMd + "\n" + op.contentMd,
                            audioEndMs = safeEnd,
                        )
                        output[lastBatchAppendCodeIndex] = mergedOp
                        if (mergedTempId != null) {
                            pendingAppendsById.remove(mergedTempId)
                            batchTempState[mergedTempId] = tempBlockFromAppend(mergedTempId, mergedOp)
                            if (incomingTempId != null && incomingTempId != mergedTempId) {
                                tempAliases[incomingTempId] = mergedTempId
                            }
                        }
                        return lastBatchAppendCodeIndex
                    }
                }

                // 2b. Merge into the existing DB tail CODE block
                if (tailExistingCode != null &&
                    tailExistingCode.normalizedLang == normLang &&
                    (op.audioStartMs - tailExistingCode.audioEndMs) < CODE_MERGE_GAP_MS
                ) {
                    val safeEnd = maxOf(tailExistingCode.audioEndMs, op.audioEndMs)
                    output.add(
                        SanitizedBlockMutation.AppendLines(
                            targetBlockId = tailExistingCode.blockId,
                            appendedMd = op.contentMd,
                            audioEndMs = safeEnd,
                        )
                    )
                    blocksById[tailExistingCode.blockId]?.let { existing ->
                        appendBlockContent(existing, op.contentMd, safeEnd, blocksById, batchTempState, pendingAppendsById)
                    }
                    op.tempId?.takeIf { it.isNotBlank() }?.let { tid ->
                        tempAliases[tid] = tailExistingCode.blockId
                    }
                    updateExistingTail(tailExistingCode.copy(audioEndMs = safeEnd))
                    return null
                }
            }
            output.add(op)
            op.tempId?.takeIf { it.isNotBlank() }?.let { tid ->
                pendingAppendsById.remove(tid)
                batchTempState[tid] = tempBlockFromAppend(tid, op)
            }
            updateExistingTail(null)
            updateExistingNumberedTail(null)
            return output.lastIndex
        }

        // 3. Cross-chunk NUMBERED continuation onto DRAFT tail within < 20s
        if (
            coalesceNumbered &&
            op.type == BlockType.NUMBERED &&
            op.tempId.isNullOrBlank() &&
            op.targetStatus != BlockStatus.RETRACTED &&
            op.targetStatus != BlockStatus.USER_LOCKED &&
            op.contentMd.isNotBlank() &&
            tailExistingNumbered != null &&
            (op.audioStartMs - tailExistingNumbered.audioEndMs) < NUMBERED_MERGE_GAP_MS
        ) {
            val tailBlock = blocksById[tailExistingNumbered.blockId]
            val tailMd = tailBlock?.let {
                materializeBlockContent(it, blocksById, batchTempState, pendingAppendsById)
            }.orEmpty()
            val tailItems = countTopLevelListItems(tailMd)
            val tailFirstNum = parseFirstOrderedNumber(tailMd) ?: 0
            val incomingStart = parseFirstOrderedNumber(op.contentMd)
            val isExplicitRestart = incomingStart == 1 && (tailItems >= 2 || tailFirstNum >= 2)
            if (tailMd.isNotBlank() && !isExplicitRestart) {
                val safeEnd = maxOf(tailExistingNumbered.audioEndMs, op.audioEndMs)
                output.add(
                    SanitizedBlockMutation.AppendLines(
                        targetBlockId = tailExistingNumbered.blockId,
                        appendedMd = op.contentMd,
                        audioEndMs = safeEnd,
                    )
                )
                blocksById[tailExistingNumbered.blockId]?.let { existing ->
                    appendBlockContent(existing, op.contentMd, safeEnd, blocksById, batchTempState, pendingAppendsById)
                }
                updateExistingTail(null)
                updateExistingNumberedTail(null)
                return null
            }
        }

        output.add(op)
        op.tempId?.takeIf { it.isNotBlank() }?.let { tid ->
            pendingAppendsById.remove(tid)
            batchTempState[tid] = tempBlockFromAppend(tid, op)
        }
        updateExistingTail(null)
        updateExistingNumberedTail(null)
        return null
    }

    private fun tempBlockFromAppend(tempId: String, op: SanitizedBlockMutation.AppendBlock): NoteBlock {
        val safeStart = op.audioStartMs.coerceAtLeast(0L)
        val safeEnd = maxOf(safeStart, op.audioEndMs)
        return NoteBlock(
            id = tempId,
            lectureId = "batch",
            sortKey = tempId,
            type = op.type,
            contentMd = op.contentMd,
            codeLang = op.codeLang,
            calloutKind = op.calloutKind,
            audioStartMs = safeStart,
            audioEndMs = safeEnd,
            status = op.targetStatus,
            supersededBy = null,
            revision = 1L,
            updatedAt = safeEnd,
        )
    }

    private fun tempBlockFromInsertAfter(tempId: String, op: SanitizedBlockMutation.InsertAfter): NoteBlock {
        val safeStart = op.audioStartMs.coerceAtLeast(0L)
        val safeEnd = maxOf(safeStart, op.audioEndMs)
        return NoteBlock(
            id = tempId,
            lectureId = "batch",
            sortKey = tempId,
            type = op.type,
            contentMd = op.contentMd,
            codeLang = op.codeLang,
            calloutKind = op.calloutKind,
            audioStartMs = safeStart,
            audioEndMs = safeEnd,
            status = op.targetStatus,
            supersededBy = null,
            revision = 1L,
            updatedAt = safeEnd,
        )
    }

    private fun tempBlockFromReplacement(
        tempId: String,
        spec: com.keyleaf.core.model.ReplacementSpec,
    ): NoteBlock {
        val safeStart = spec.audioStartMs.coerceAtLeast(0L)
        val safeEnd = maxOf(safeStart, spec.audioEndMs)
        return NoteBlock(
            id = tempId,
            lectureId = "batch",
            sortKey = tempId,
            type = spec.type,
            contentMd = spec.contentMd,
            codeLang = spec.codeLang,
            calloutKind = spec.calloutKind,
            audioStartMs = safeStart,
            audioEndMs = safeEnd,
            status = spec.targetStatus,
            supersededBy = null,
            revision = 1L,
            updatedAt = safeEnd,
        )
    }

    internal fun shouldDowngradeRetract(oldText: String, newText: String): Boolean {
        val oldInvariants = extractCriticalInvariants(oldText)
        val newInvariants = extractCriticalInvariants(newText)
        if (oldInvariants != newInvariants) return false

        val oldTokens = tokenizeForJaccard(oldText)
        val newTokens = tokenizeForJaccard(newText)
        val similarity = computeJaccard(oldTokens, newTokens)
        return similarity > JACCARD_DOWNGRADE_THRESHOLD
    }

    private fun extractCriticalInvariants(text: String): List<String> {
        val normalized = BULLET_MARKER_REGEX.replace(
            Normalizer.normalize(text, Normalizer.Form.NFC).lowercase(),
            "",
        )
        val invariants = mutableListOf<String>()
        var i = 0
        while (i < normalized.length) {
            val c = normalized[i]
            // LaTeX commands (\log, \frac{x}{y}, \sqrt[n]{x}, \binom{n}{k}, \le, etc.)
            if (c == '\\') {
                val start = i
                i++
                while (i < normalized.length && normalized[i].isLetter()) i++
                if (i > start + 1) {
                    val cmd = normalized.substring(start, i)
                    var argPos = i
                    val cmdArgs = StringBuilder()
                    while (true) {
                        var nextOpen = argPos
                        while (nextOpen < normalized.length && normalized[nextOpen].isWhitespace()) nextOpen++
                        if (nextOpen < normalized.length && (normalized[nextOpen] == '{' || normalized[nextOpen] == '[')) {
                            val openChar = normalized[nextOpen]
                            val closeChar = if (openChar == '{') '}' else ']'
                            val closeIdx = findMatchingCloseForward(normalized, nextOpen, openChar, closeChar)
                            if (closeIdx > nextOpen) {
                                val isMarkdownLinkAfterCmd = openChar == '[' &&
                                    nextOpen > argPos &&
                                    closeIdx + 1 < normalized.length &&
                                    normalized[closeIdx + 1] == '('
                                if (!isMarkdownLinkAfterCmd) {
                                    val inner = normalized.substring(nextOpen + 1, closeIdx)
                                        .replace(WHITESPACE_REGEX, "")
                                    cmdArgs.append(openChar).append(inner).append(closeChar)
                                    argPos = closeIdx + 1
                                    continue
                                }
                            }
                        }
                        break
                    }
                    if (cmdArgs.isNotEmpty()) {
                        invariants.add("$cmd$cmdArgs")
                        i = argPos
                    } else {
                        invariants.add(cmd)
                    }
                    continue
                }
            }
            // Big-O / complexity / function call expressions like O(n), O(n log n), f(x)
            // and bracketed subscript chains like matrix[i][j], arr[0]
            if (c.isLetter() || c == 'θ' || c == 'ω') {
                val wordStart = i
                var j = i
                while (j < normalized.length && (normalized[j].isLetterOrDigit() || normalized[j] == '_' || normalized[j] == 'θ' || normalized[j] == 'ω')) {
                    j++
                }
                var k = j
                while (k < normalized.length && normalized[k].isWhitespace()) k++
                if (k < normalized.length && normalized[k] == '(') {
                    val closeIdx = findMatchingParen(normalized, k)
                    if (closeIdx > k) {
                        val fnName = normalized.substring(wordStart, j)
                        val inner = normalized.substring(k + 1, closeIdx)
                            .trim()
                            .replace(Regex("\\s+"), " ")
                        invariants.add("$fnName($inner)")
                        i = closeIdx + 1
                        continue
                    }
                } else if (k < normalized.length && normalized[k] == '[') {
                    val ident = normalized.substring(wordStart, j)
                    var argPos = k
                    val subscripts = StringBuilder()
                    while (true) {
                        var nextOpen = argPos
                        while (nextOpen < normalized.length && normalized[nextOpen].isWhitespace()) nextOpen++
                        if (nextOpen < normalized.length && normalized[nextOpen] == '[') {
                            val closeBracket = findMatchingCloseForward(normalized, nextOpen, '[', ']')
                            if (closeBracket > nextOpen) {
                                val inner = normalized.substring(nextOpen + 1, closeBracket)
                                    .trim()
                                    .replace(Regex("\\s+"), " ")
                                subscripts.append('[').append(inner).append(']')
                                argPos = closeBracket + 1
                                continue
                            }
                        }
                        break
                    }
                    val isProseMarkdownLink = k > j && argPos < normalized.length && normalized[argPos] == '('
                    if (subscripts.isNotEmpty() && !isProseMarkdownLink) {
                        invariants.add("$ident$subscripts")
                        i = argPos
                        continue
                    }
                } else if (i == 0 || !normalized[i - 1].isLetterOrDigit()) {
                    var wordEnd = i
                    while (
                        wordEnd < normalized.length &&
                        (normalized[wordEnd].isLetter() ||
                            ((normalized[wordEnd] == '\'' || normalized[wordEnd] == '’') &&
                                wordEnd + 1 < normalized.length &&
                                normalized[wordEnd + 1].isLetter()))
                    ) {
                        wordEnd++
                    }
                    val boundaryAfter = wordEnd >= normalized.length || !normalized[wordEnd].isLetterOrDigit()
                    if (boundaryAfter && wordEnd > i) {
                        val word = normalized.substring(i, wordEnd).replace('’', '\'')
                        val polarity = POLARITY_CANONICAL_MAP[word]
                        if (polarity != null) {
                            invariants.add("pol:$polarity")
                            i = wordEnd
                            continue
                        }
                    }
                }
            }
            // Numeric literals (keep numbers intact)
            if (c.isDigit()) {
                val start = i
                while (i < normalized.length && (normalized[i].isDigit() || (normalized[i] == '.' && i + 1 < normalized.length && normalized[i + 1].isDigit()))) {
                    i++
                }
                invariants.add("#" + normalized.substring(start, i))
                continue
            }
            // Multi-char operators
            val twoChar = if (i + 1 < normalized.length) normalized.substring(i, i + 2) else ""
            if (twoChar in MULTI_CHAR_OPERATORS) {
                invariants.add("op:$twoChar")
                val left = extractLeftOperand(normalized, i)
                val right = extractRightOperand(normalized, i + 2)
                if (left.isNotEmpty() || right.isNotEmpty()) {
                    invariants.add("expr:$left$twoChar$right")
                }
                i += 2
                continue
            }
            // Single-char operators (treat '-' as operator unless strictly between multi-char word letters like red-black)
            if (c in SINGLE_CHAR_OPERATORS) {
                if (c == '-' && isProseHyphen(normalized, i)) {
                    i++
                    continue
                }
                invariants.add("op:$c")
                val left = extractLeftOperand(normalized, i)
                val right = extractRightOperand(normalized, i + 1)
                if (left.isNotEmpty() || right.isNotEmpty()) {
                    invariants.add("expr:$left$c$right")
                }
                i++
                continue
            }
            i++
        }
        return invariants
    }

    private fun extractLeftOperand(text: String, opStart: Int): String {
        var idx = opStart - 1
        while (idx >= 0 && (text[idx] == ' ' || text[idx] == '\t')) idx--
        if (idx < 0) return ""

        var start = idx
        var matched = false
        while (start >= 0 && (text[start] == ')' || text[start] == ']' || text[start] == '}')) {
            val closeChar = text[start]
            val openChar = when (closeChar) {
                ')' -> '('
                ']' -> '['
                else -> '{'
            }
            val openIdx = findMatchingOpenBackward(text, start, openChar, closeChar)
            if (openIdx < 0) break
            matched = true
            start = openIdx - 1
        }
        if (matched) {
            var tokenStart = start + 1
            while (tokenStart > 0 && isOperandChar(text[tokenStart - 1])) tokenStart--
            if (tokenStart > 0 && text[tokenStart - 1] == '\\') tokenStart--
            return text.substring(tokenStart, idx + 1).replace(Regex("\\s+"), "")
        }

        if (!isOperandChar(text[idx])) return ""
        start = idx
        while (start > 0 && isOperandChar(text[start - 1])) start--
        if (start > 0 && text[start - 1] == '\\') start--
        return text.substring(start, idx + 1)
    }

    private fun extractRightOperand(text: String, opEnd: Int): String {
        var idx = opEnd
        while (idx < text.length && (text[idx] == ' ' || text[idx] == '\t')) idx++
        if (idx >= text.length) return ""

        var end = idx
        if (text[end] == '\\') {
            end++
            while (end < text.length && isOperandChar(text[end])) end++
        } else if (isOperandChar(text[end])) {
            while (end < text.length && isOperandChar(text[end])) end++
        } else if (text[end] != '(' && text[end] != '[' && text[end] != '{') {
            return ""
        }

        while (end < text.length && (text[end] == '(' || text[end] == '[' || text[end] == '{')) {
            val openChar = text[end]
            val closeChar = when (openChar) {
                '(' -> ')'
                '[' -> ']'
                else -> '}'
            }
            val closeIdx = findMatchingCloseForward(text, end, openChar, closeChar)
            if (closeIdx < 0) break
            end = closeIdx + 1
        }
        return if (end > idx) text.substring(idx, end).replace(Regex("\\s+"), "") else ""
    }

    private fun isOperandChar(c: Char): Boolean =
        c.isLetterOrDigit() || c == '_' || c == '.' || c == 'θ' || c == 'ω'

    private fun findMatchingOpenBackward(text: String, closeIdx: Int, openChar: Char, closeChar: Char): Int {
        var depth = 0
        for (i in closeIdx downTo 0) {
            if (text[i] == closeChar) depth++
            else if (text[i] == openChar) {
                depth--
                if (depth == 0) return i
            }
        }
        return -1
    }

    private fun findMatchingCloseForward(text: String, openIdx: Int, openChar: Char, closeChar: Char): Int {
        var depth = 0
        for (i in openIdx until text.length) {
            if (text[i] == openChar) depth++
            else if (text[i] == closeChar) {
                depth--
                if (depth == 0) return i
            }
        }
        return -1
    }

    private fun isProseHyphen(text: String, idx: Int): Boolean {
        if (idx <= 0 || idx >= text.length - 1) return false
        val prev = text[idx - 1]
        val next = text[idx + 1]
        if (!prev.isLetter() || !next.isLetter()) return false
        // Single-letter variables like a-b are likely subtraction; multi-letter like red-black are prose hyphens
        val prevWordLen = countLettersBackward(text, idx - 1)
        val nextWordLen = countLettersForward(text, idx + 1)
        return prevWordLen >= 2 && nextWordLen >= 2
    }

    private fun countLettersBackward(text: String, endIdx: Int): Int {
        var count = 0
        var i = endIdx
        while (i >= 0 && text[i].isLetter()) {
            count++
            i--
        }
        return count
    }

    private fun countLettersForward(text: String, startIdx: Int): Int {
        var count = 0
        var i = startIdx
        while (i < text.length && text[i].isLetter()) {
            count++
            i++
        }
        return count
    }

    private fun findMatchingParen(text: String, openIdx: Int): Int {
        var depth = 0
        for (i in openIdx until text.length) {
            if (text[i] == '(') depth++
            else if (text[i] == ')') {
                depth--
                if (depth == 0) return i
            }
        }
        return -1
    }

    private fun tokenizeForJaccard(text: String): Set<String> {
        val normalized = Normalizer.normalize(text, Normalizer.Form.NFC).lowercase()
        return normalized.split(Regex("[\\s.,;:!?\"'()\\[\\]{}]+"))
            .map { it.trim() }
            .filter { it.isNotEmpty() }
            .toSet()
    }

    private fun computeJaccard(a: Set<String>, b: Set<String>): Double {
        if (a.isEmpty() && b.isEmpty()) return 0.0
        val unionSize = (a union b).size
        if (unionSize == 0) return 0.0
        val intersectionSize = (a intersect b).size
        return intersectionSize.toDouble() / unionSize.toDouble()
    }

    private fun normalizeCodeLang(raw: String?): String? {
        val cleaned = raw?.trim()?.lowercase()?.takeIf { it.isNotEmpty() } ?: return null
        return when (cleaned) {
            "c++", "cxx", "cc" -> "cpp"
            "py" -> "python"
            "js" -> "javascript"
            "ts" -> "typescript"
            "kt" -> "kotlin"
            "sh", "zsh", "shell" -> "bash"
            "yml" -> "yaml"
            "c#", "cs" -> "csharp"
            else -> cleaned
        }
    }

    private data class CodeTail(
        val blockId: String,
        val normalizedLang: String?,
        val audioEndMs: Long,
    )

    private class CoalescedAppendEntry(
        var op: SanitizedBlockMutation,
        val initialItemCount: Int,
        var maxStartNumber: Int,
        var lines: MutableList<String>? = null,
    )

    private data class NumberedTail(
        val blockId: String,
        val audioEndMs: Long,
    )

    companion object {
        const val JACCARD_DOWNGRADE_THRESHOLD = 0.65
        const val CODE_MERGE_GAP_MS = 15_000L
        const val NUMBERED_MERGE_GAP_MS = 20_000L
        const val MAX_OPS_PER_BATCH = 500

        private val LEADING_HEADING_HASH_REGEX = Regex("^#{1,6}(?:\\s+|$)")
        private val LINE_SPLIT_REGEX = Regex("\\r\\n|[\\r\\n\\u0085\\u2028\\u2029]")
        private val NEWLINE_RUN_REGEX = Regex("[\\r\\n\\u0085\\u2028\\u2029]+")
        private val SINGLE_LINE_HEADING_PREFIX_REGEX = Regex("^(#{1,3})[ \\t]")
        private val ORDERED_PREFIX_REGEX = Regex("^(\\d+)[.)](?:[ \\t]|$)")

        private val MULTI_CHAR_OPERATORS = setOf(
            "<=", ">=", "==", "!=", "->", "=>", "::", "&&", "||", "<<", ">>", "++", "--", "+=", "-=", "*=", "/="
        )
        private val SINGLE_CHAR_OPERATORS = setOf(
            '+', '-', '*', '/', '=', '<', '>', '^', '%', '|', '&', '!'
        )
        private val BULLET_MARKER_REGEX = Regex("(?m)^[ \\t]*-[ \\t]+")
        private val WHITESPACE_REGEX = Regex("\\s+")
        private val POLARITY_CANONICAL_MAP = mapOf(
            "not" to "not",
            "cannot" to "not",
            "can't" to "not",
            "don't" to "not",
            "doesn't" to "not",
            "didn't" to "not",
            "isn't" to "not",
            "aren't" to "not",
            "wasn't" to "not",
            "weren't" to "not",
            "won't" to "not",
            "wouldn't" to "not",
            "shouldn't" to "not",
            "couldn't" to "not",
            "haven't" to "not",
            "hasn't" to "not",
            "hadn't" to "not",
            "never" to "never",
            "no" to "no",
            "neither" to "neither",
            "nor" to "nor",
            "none" to "none",
            "nothing" to "nothing",
            "false" to "false",
            "true" to "true",
            "không" to "không",
            "chưa" to "chưa",
            "chẳng" to "chẳng",
            "đừng" to "đừng",
            "sai" to "sai",
            "đúng" to "đúng",
        )
    }
}
