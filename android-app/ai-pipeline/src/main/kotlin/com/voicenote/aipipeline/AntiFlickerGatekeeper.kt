package com.voicenote.aipipeline

import com.voicenote.core.model.BlockStatus
import com.voicenote.core.model.BlockType
import com.voicenote.core.model.NoteBlock
import com.voicenote.core.model.SanitizedBlockMutation
import java.text.Normalizer

class AntiFlickerGatekeeper {
    fun sanitize(
        ops: List<SanitizedBlockMutation>,
        existingBlocks: List<NoteBlock>,
        openConstructTargetId: String? = null,
    ): List<SanitizedBlockMutation> {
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

        var pendingOpenTargetId = openConstructTargetId
        val output = mutableListOf<SanitizedBlockMutation>()
        val batchTempState = mutableMapOf<String, NoteBlock>()
        val tempAliases = mutableMapOf<String, String>()
        var lastBatchAppendCodeIndex: Int? = null

        fun resolveTarget(rawId: String): Pair<String, NoteBlock?> {
            val canonicalId = tempAliases[rawId] ?: rawId
            val target = blocksById[canonicalId] ?: batchTempState[canonicalId]
            return canonicalId to target
        }

        fun updateBlockState(blockId: String, updated: NoteBlock) {
            if (blockId in blocksById) {
                blocksById[blockId] = updated
            } else {
                batchTempState[blockId] = updated
            }
        }

        for (rawOp in ops) {
            when (rawOp) {
                is SanitizedBlockMutation.UpdateBlock -> {
                    val (resolvedId, target) = resolveTarget(rawOp.targetBlockId)
                    if (target == null) continue
                    if (target.status == BlockStatus.USER_LOCKED || target.status == BlockStatus.RETRACTED) {
                        continue
                    }
                    val emittedOp = if (resolvedId != rawOp.targetBlockId) {
                        rawOp.copy(targetBlockId = resolvedId)
                    } else {
                        rawOp
                    }
                    output.add(emittedOp)
                    val updatedBlock = target.copy(
                        type = rawOp.type ?: target.type,
                        contentMd = rawOp.contentMd,
                        codeLang = rawOp.codeLang ?: target.codeLang,
                        calloutKind = rawOp.calloutKind ?: target.calloutKind,
                        status = rawOp.targetStatus ?: target.status,
                    )
                    updateBlockState(target.id, updatedBlock)
                    if (tailExistingCode?.blockId == target.id) {
                        tailExistingCode = codeTailFromBlock(updatedBlock)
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
                    updateBlockState(
                        target.id,
                        target.copy(
                            contentMd = target.contentMd + "\n" + rawOp.appendedMd,
                            audioEndMs = safeEndMs,
                        ),
                    )
                    if (tailExistingCode?.blockId == target.id) {
                        tailExistingCode = tailExistingCode.copy(audioEndMs = safeEndMs)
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
                    if (replacement != null && shouldDowngradeRetract(target.contentMd, replacement.contentMd)) {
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
                            batchTempState[repTempId] = tempBlockFromReplacement(repTempId, replacement)
                        }
                        if (tailExistingCode?.blockId == target.id) {
                            tailExistingCode = null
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
                            tempAliases = tempAliases,
                            openTargetId = pendingOpenTargetId,
                            clearOpenTarget = { pendingOpenTargetId = null },
                            tailExistingCode = tailExistingCode,
                            updateExistingTail = { tailExistingCode = it },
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
                            batchTempState[tid] = tempBlockFromInsertAfter(tid, emittedOp)
                        }
                        tailExistingCode = null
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
                        tempAliases = tempAliases,
                        openTargetId = pendingOpenTargetId,
                        clearOpenTarget = { pendingOpenTargetId = null },
                        tailExistingCode = tailExistingCode,
                        updateExistingTail = { tailExistingCode = it },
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

    private fun handleAppendBlock(
        op: SanitizedBlockMutation.AppendBlock,
        output: MutableList<SanitizedBlockMutation>,
        blocksById: MutableMap<String, NoteBlock>,
        batchTempState: MutableMap<String, NoteBlock>,
        tempAliases: MutableMap<String, String>,
        openTargetId: String?,
        clearOpenTarget: () -> Unit,
        tailExistingCode: CodeTail?,
        updateExistingTail: (CodeTail?) -> Unit,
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
                blocksById[openTarget.id] = openTarget.copy(
                    contentMd = openTarget.contentMd + "\n" + op.contentMd,
                    audioEndMs = safeEnd,
                )
                op.tempId?.takeIf { it.isNotBlank() }?.let { tid ->
                    tempAliases[tid] = openTarget.id
                }
                clearOpenTarget()
                if (tailExistingCode?.blockId == openTarget.id) {
                    updateExistingTail(tailExistingCode.copy(audioEndMs = safeEnd))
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
                        blocksById[existing.id] = existing.copy(
                            contentMd = existing.contentMd + "\n" + op.contentMd,
                            audioEndMs = safeEnd,
                        )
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
                batchTempState[tid] = tempBlockFromAppend(tid, op)
            }
            updateExistingTail(null)
            return output.lastIndex
        }

        output.add(op)
        op.tempId?.takeIf { it.isNotBlank() }?.let { tid ->
            batchTempState[tid] = tempBlockFromAppend(tid, op)
        }
        updateExistingTail(null)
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
        spec: com.voicenote.core.model.ReplacementSpec,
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

    companion object {
        const val JACCARD_DOWNGRADE_THRESHOLD = 0.65
        const val CODE_MERGE_GAP_MS = 15_000L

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
