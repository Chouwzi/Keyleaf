package com.voicenote.aipipeline

import com.voicenote.core.model.BlockStatus
import com.voicenote.core.model.BlockType
import com.voicenote.core.model.CalloutKind
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.longOrNull

class JsonRepairParser {
    private val json = Json {
        ignoreUnknownKeys = true
        isLenient = true
    }

    fun parsePatchResponse(rawText: String): AiPatchResponse {
        val cleaned = preprocessRawText(rawText)
        if (cleaned.isBlank()) return AiPatchResponse()

        val root = parseObjectWithRepair(cleaned) ?: return AiPatchResponse()
        val verbatim = root.firstString("verbatim_heard", "raw_transcript") ?: ""
        val noLectureContent = root.firstBoolean("no_lecture_content") ?: false
        val opsArray = root["ops"] as? JsonArray ?: JsonArray(emptyList())

        val ops = opsArray.mapNotNull { element ->
            (element as? JsonObject)?.let(::parseOpObject)
        }
        return AiPatchResponse(
            verbatimHeard = verbatim,
            noLectureContent = noLectureContent,
            ops = ops,
        )
    }

    private fun preprocessRawText(rawText: String): String {
        val text = rawText.removePrefix("\uFEFF").trim()
        if (text.isEmpty()) return ""

        var pos = 0
        var insideOuterFence = false

        while (pos < text.length) {
            while (pos < text.length && text[pos].isWhitespace()) pos++
            if (pos >= text.length) return ""

            // Once an outer JSON object starts, never strip <think> or ``` inside JSON string literals.
            if (text[pos] == '{') {
                val extracted = extractOutermostObjectOrTruncated(text, pos).trim()
                return if (insideOuterFence) stripTrailingClosingFenceIfTruncated(extracted) else extracted
            }

            val nextBrace = text.indexOf('{', pos)
            val nextThink = text.indexOf("<think>", pos, ignoreCase = true)
            val nextFence = text.indexOf("```", pos)

            val earliest = listOf(nextBrace, nextThink, nextFence)
                .filter { it >= 0 }
                .minOrNull() ?: return ""

            when (earliest) {
                nextThink -> {
                    val thinkBodyStart = nextThink + THINK_OPEN_TAG.length
                    val thinkClose = text.indexOf("</think>", thinkBodyStart, ignoreCase = true)
                    if (thinkClose >= 0) {
                        pos = thinkClose + THINK_CLOSE_TAG.length
                    } else {
                        // Unclosed <think> if model truncated before closing tag
                        val braceInThink = text.indexOf('{', thinkBodyStart)
                        if (braceInThink < 0) return ""
                        return extractOutermostObjectOrTruncated(text, braceInThink).trim()
                    }
                }

                nextFence -> {
                    pos = advancePastFenceHeader(text, nextFence)
                    insideOuterFence = true
                }

                else -> {
                    val extracted = extractOutermostObjectOrTruncated(text, nextBrace).trim()
                    return if (insideOuterFence) stripTrailingClosingFenceIfTruncated(extracted) else extracted
                }
            }
        }
        return ""
    }

    private fun advancePastFenceHeader(text: String, fenceStart: Int): Int {
        var idx = fenceStart + 3
        if (text.regionMatches(idx, "json", 0, 4, ignoreCase = true)) {
            idx += 4
        } else {
            while (idx < text.length && text[idx] != '\n' && text[idx] != '{') idx++
        }
        return idx
    }

    private fun stripTrailingClosingFenceIfTruncated(extracted: String): String {
        if (!extracted.startsWith("{")) return extracted
        var inString = false
        var escaped = false
        var depth = 0
        for (c in extracted) {
            if (inString) {
                if (escaped) escaped = false
                else if (c == '\\') escaped = true
                else if (c == '"') inString = false
            } else {
                when (c) {
                    '"' -> inString = true
                    '{' -> depth++
                    '}' -> depth--
                }
            }
        }
        if (depth == 0 && !inString) return extracted
        return extracted.replace(Regex("(?m)\\r?\\n\\s*```\\s*$"), "").trimEnd()
    }

    private companion object {
        const val THINK_OPEN_TAG = "<think>"
        const val THINK_CLOSE_TAG = "</think>"

        val LATEX_R_COMMANDS = setOf(
            "right", "rightarrow", "Rightarrow", "rightleftharpoons", "rightsquigarrow",
            "rceil", "rfloor", "rangle", "rbrace", "rbrack", "rho", "varrho", "rm",
        )
        val LATEX_T_COMMANDS = setOf(
            "text", "textbf", "textit", "texttt", "textrm", "textsc", "textsf", "textnormal",
            "times", "theta", "vartheta", "tau", "tilde", "widetilde", "triangle", "triangledown",
            "tfrac", "tbinom", "tan", "tanh", "top",
        )
        val LATEX_N_COMMANDS = setOf(
            "nabla", "neq", "ne", "notin", "neg", "nu", "nmid", "nless", "ngtr",
            "nleq", "ngeq", "nsubseteq", "newline", "natural", "ni", "nexists",
            "nolimits", "normalsize", "notag", "nrightarrow",
        )
    }

    private fun extractOutermostObjectOrTruncated(text: String, startIndex: Int): String {
        var inString = false
        var escaped = false
        var depth = 0
        for (i in startIndex until text.length) {
            val c = text[i]
            if (inString) {
                if (escaped) {
                    escaped = false
                } else if (c == '\\') {
                    escaped = true
                } else if (c == '"') {
                    inString = false
                }
            } else {
                when (c) {
                    '"' -> inString = true
                    '{' -> depth++
                    '}' -> {
                        depth--
                        if (depth == 0) {
                            return text.substring(startIndex, i + 1)
                        }
                    }
                }
            }
        }
        return text.substring(startIndex)
    }

    private fun parseObjectWithRepair(candidate: String): JsonObject? {
        val repaired = repairJsonSyntax(candidate)
        runCatching {
            val el = json.parseToJsonElement(repaired)
            if (el is JsonObject) return el
        }
        // Fallback: if truncated or malformed inside a trailing op, walk structural '}' backwards until a valid JsonObject parses
        val tried = hashSetOf(repaired)
        val closingIndices = structuralClosingBraceIndices(repaired)
        for (i in closingIndices.indices.reversed()) {
            val idx = closingIndices[i]
            if (idx <= 0) continue
            val candidateTrimmed = repairJsonSyntax(repaired.substring(0, idx + 1))
            if (!tried.add(candidateTrimmed)) continue
            runCatching {
                val el = json.parseToJsonElement(candidateTrimmed)
                if (el is JsonObject) return el
            }
        }
        return null
    }

    private fun repairJsonSyntax(input: String): String {
        val out = StringBuilder(input.length + 16)
        val stack = ArrayDeque<Char>()
        var inString = false
        var escaped = false
        var i = 0

        while (i < input.length) {
            val c = input[i]
            if (inString) {
                if (escaped) {
                    out.append(c)
                    escaped = false
                } else {
                    when (c) {
                        '\\' -> {
                            val next = if (i + 1 < input.length) input[i + 1] else null
                            when {
                                next == null -> {
                                    out.append(c)
                                    escaped = true
                                }
                                next == '\\' || next == '"' || next == '/' -> {
                                    out.append('\\').append(next)
                                    i += 2
                                    continue
                                }
                                next == 'u' -> {
                                    if (hasFourHexDigits(input, i + 2)) {
                                        out.append(input, i, i + 6)
                                        i += 6
                                    } else {
                                        out.append("\\\\").append('u')
                                        i += 2
                                    }
                                    continue
                                }
                                next == 'b' || next == 'f' || next == 'n' || next == 'r' || next == 't' -> {
                                    if (isLatexEscapePrefix(input, i)) {
                                        out.append("\\\\").append(next)
                                    } else {
                                        out.append('\\').append(next)
                                    }
                                    i += 2
                                    continue
                                }
                                else -> {
                                    out.append("\\\\").append(next)
                                    i += 2
                                    continue
                                }
                            }
                        }
                        '"' -> {
                            out.append(c)
                            inString = false
                        }
                        '\n' -> out.append("\\n")
                        '\r' -> out.append("\\r")
                        '\t' -> out.append("\\t")
                        else -> {
                            if (c.code >= 0x20) out.append(c)
                        }
                    }
                }
                i++
                continue
            }

            // Outside string literal
            if (c == '/' && i + 1 < input.length) {
                val next = input[i + 1]
                if (next == '/') {
                    i += 2
                    while (i < input.length && input[i] != '\n') i++
                    continue
                } else if (next == '*') {
                    i += 2
                    while (i + 1 < input.length && !(input[i] == '*' && input[i + 1] == '/')) i++
                    i = if (i + 1 < input.length) i + 2 else input.length
                    continue
                }
            }

            if (c == ',') {
                // Look ahead skipping whitespace and comments for closing '}' or ']'
                val nextSig = findNextSignificantChar(input, i + 1)
                if (nextSig == '}' || nextSig == ']' || nextSig == null) {
                    i++
                    continue
                }
            }

            when (c) {
                '"' -> {
                    inString = true
                    out.append(c)
                }
                '{' -> {
                    stack.addLast('}')
                    out.append(c)
                }
                '[' -> {
                    stack.addLast(']')
                    out.append(c)
                }
                '}', ']' -> {
                    if (stack.isNotEmpty() && stack.last() == c) {
                        stack.removeLast()
                    }
                    out.append(c)
                }
                else -> out.append(c)
            }
            i++
        }

        if (inString) {
            if (escaped && out.isNotEmpty() && out.last() == '\\') {
                out.deleteCharAt(out.length - 1)
            }
            out.append('"')
        }

        // Remove trailing whitespace, trailing commas, or dangling colons / truncated literals / bare object keys
        while (out.isNotEmpty() && out.last().isWhitespace()) {
            out.deleteCharAt(out.length - 1)
        }
        if (out.isNotEmpty() && out.last() == ',') {
            out.deleteCharAt(out.length - 1)
        } else if (out.isNotEmpty() && out.last() == ':') {
            out.append("null")
        } else {
            repairTrailingTruncatedLiteralOrBareKey(out, insideObject = stack.lastOrNull() == '}')
        }

        while (stack.isNotEmpty()) {
            out.append(stack.removeLast())
        }
        return out.toString()
    }

    private fun hasFourHexDigits(text: String, start: Int): Boolean {
        if (start + 4 > text.length) return false
        for (idx in start until start + 4) {
            val ch = text[idx]
            val isHex = ch in '0'..'9' || ch in 'a'..'f' || ch in 'A'..'F'
            if (!isHex) return false
        }
        return true
    }

    private fun isLatexEscapePrefix(input: String, backslashIdx: Int): Boolean {
        val next = input[backslashIdx + 1]
        var end = backslashIdx + 1
        while (end < input.length && input[end].isLetter()) {
            end++
        }
        val cmd = input.substring(backslashIdx + 1, end)
        val followedByBrace = end < input.length && (input[end] == '{' || input[end] == '[')
        return when (next) {
            'b', 'f' -> cmd.length >= 2
            'r' -> cmd in LATEX_R_COMMANDS || (followedByBrace && cmd.length >= 2)
            't' -> cmd in LATEX_T_COMMANDS || (followedByBrace && cmd.length >= 2)
            'n' -> cmd in LATEX_N_COMMANDS || (followedByBrace && cmd.length >= 2) ||
                (cmd == "not" && end < input.length && (input[end] == '=' || input[end] == '\\'))
            else -> false
        }
    }

    private fun repairTrailingTruncatedLiteralOrBareKey(out: StringBuilder, insideObject: Boolean) {
        if (out.isEmpty()) return
        val last = out.last()
        if (last == '"' && insideObject) {
            // Find matching opening quote of this trailing string
            var idx = out.length - 2
            while (idx >= 0) {
                if (out[idx] == '"') {
                    var slashCount = 0
                    var s = idx - 1
                    while (s >= 0 && out[s] == '\\') {
                        slashCount++
                        s--
                    }
                    if (slashCount % 2 == 0) break
                }
                idx--
            }
            if (idx >= 0) {
                var prevSigIdx = idx - 1
                while (prevSigIdx >= 0 && out[prevSigIdx].isWhitespace()) prevSigIdx--
                if (prevSigIdx >= 0 && (out[prevSigIdx] == '{' || out[prevSigIdx] == ',')) {
                    out.append(":null")
                }
            }
            return
        }

        if (last.isLetter() || last == '.' || last == '-' || last == '+') {
            var tokenStart = out.length - 1
            while (tokenStart > 0 && (out[tokenStart - 1].isLetterOrDigit() || out[tokenStart - 1] in charArrayOf('.', '-', '+'))) {
                tokenStart--
            }
            var prevSigIdx = tokenStart - 1
            while (prevSigIdx >= 0 && out[prevSigIdx].isWhitespace()) prevSigIdx--
            if (prevSigIdx >= 0 && (out[prevSigIdx] == ':' || out[prevSigIdx] == '[' || out[prevSigIdx] == ',')) {
                val token = out.substring(tokenStart)
                val lower = token.lowercase()
                when {
                    lower == "true" || lower == "false" || lower == "null" -> Unit
                    "true".startsWith(lower) -> out.replace(tokenStart, out.length, "true")
                    "false".startsWith(lower) -> out.replace(tokenStart, out.length, "false")
                    "null".startsWith(lower) -> out.replace(tokenStart, out.length, "null")
                    token.endsWith(".") || token.endsWith("e", ignoreCase = true) || token.endsWith("-") || token.endsWith("+") -> {
                        out.replace(tokenStart, out.length, "null")
                    }
                }
            }
        }
    }

    private fun findNextSignificantChar(input: String, startIndex: Int): Char? {
        var i = startIndex
        while (i < input.length) {
            val c = input[i]
            if (c.isWhitespace()) {
                i++
                continue
            }
            if (c == '/' && i + 1 < input.length) {
                val next = input[i + 1]
                if (next == '/') {
                    i += 2
                    while (i < input.length && input[i] != '\n') i++
                    continue
                } else if (next == '*') {
                    i += 2
                    while (i + 1 < input.length && !(input[i] == '*' && input[i + 1] == '/')) i++
                    i = if (i + 1 < input.length) i + 2 else input.length
                    continue
                }
            }
            return c
        }
        return null
    }

    private fun structuralClosingBraceIndices(text: String): List<Int> {
        val indices = mutableListOf<Int>()
        var inString = false
        var escaped = false
        for (i in text.indices) {
            val c = text[i]
            if (inString) {
                if (escaped) {
                    escaped = false
                } else if (c == '\\') {
                    escaped = true
                } else if (c == '"') {
                    inString = false
                }
            } else {
                when (c) {
                    '"' -> inString = true
                    '}' -> indices.add(i)
                }
            }
        }
        return indices
    }

    private fun parseOpObject(obj: JsonObject): AiOpDto? {
        val rawOp = obj.firstString("op", "action")?.trim()?.lowercase() ?: return null
        val normalizedOp = when (rawOp) {
            "append_block", "append" -> "append_block"
            "insert_after", "insert" -> "insert_after"
            "append_lines", "append_line" -> "append_lines"
            "update_block", "update" -> "update_block"
            "retract_block", "retract", "replace" -> "retract_block"
            else -> return null
        }

        val type = obj.firstString("type", "block_type")?.let(::normalizeBlockType)
        val calloutKind = obj.firstString("callout_kind", "calloutKind", "kind")?.let(::normalizeCalloutKind)
        val targetStatus = obj.firstString("target_status", "status")?.let(::normalizeBlockStatus)
        val replacement = (obj["replacement"] as? JsonObject)?.let(::parseReplacementObject)

        return AiOpDto(
            op = normalizedOp,
            tempId = obj.firstString("temp_id", "tempId"),
            targetId = obj.firstString("target_id", "targetBlockId", "block_id", "blockId", "id"),
            afterId = obj.firstString("after_id", "afterBlockId"),
            type = type,
            contentMd = obj.firstString("content_md", "md", "content", "text"),
            appendedMd = obj.firstString("appended_md", "content_md", "md", "content", "text"),
            codeLang = obj.firstString("code_lang", "lang", "codeLang", "language"),
            calloutKind = calloutKind,
            audioStartMs = obj.firstLong("audio_start_ms", "audioStartMs"),
            audioEndMs = obj.firstLong("audio_end_ms", "audioEndMs"),
            targetStatus = targetStatus,
            reason = obj.firstString("reason"),
            replacement = replacement,
        )
    }

    private fun parseReplacementObject(obj: JsonObject): AiReplacementDto? {
        val contentMd = obj.firstString("content_md", "md", "content", "text") ?: return null
        val type = obj.firstString("type", "block_type")?.let(::normalizeBlockType) ?: BlockType.PARAGRAPH
        val calloutKind = obj.firstString("callout_kind", "calloutKind", "kind")?.let(::normalizeCalloutKind)
        val targetStatus = obj.firstString("target_status", "status")?.let(::normalizeBlockStatus)
            ?: BlockStatus.STABLE
        return AiReplacementDto(
            tempId = obj.firstString("temp_id", "tempId"),
            type = type,
            contentMd = contentMd,
            codeLang = obj.firstString("code_lang", "lang", "codeLang", "language"),
            calloutKind = calloutKind,
            audioStartMs = obj.firstLong("audio_start_ms", "audioStartMs"),
            audioEndMs = obj.firstLong("audio_end_ms", "audioEndMs"),
            targetStatus = targetStatus,
        )
    }

    private fun normalizeBlockType(raw: String): BlockType? {
        return when (raw.trim().lowercase()) {
            "h1", "heading1", "heading_1" -> BlockType.H1
            "h2", "heading2", "heading_2" -> BlockType.H2
            "h3", "heading3", "heading_3" -> BlockType.H3
            "paragraph", "text", "p" -> BlockType.PARAGRAPH
            "bullet", "bullet_list", "ul" -> BlockType.BULLET
            "numbered", "numbered_list", "ol" -> BlockType.NUMBERED
            "callout" -> BlockType.CALLOUT
            "code", "code_block" -> BlockType.CODE
            "math", "latex", "equation" -> BlockType.MATH
            "divider", "hr" -> BlockType.DIVIDER
            "audio_bookmark" -> BlockType.AUDIO_BOOKMARK
            else -> null
        }
    }

    private fun normalizeCalloutKind(raw: String): CalloutKind? {
        return when (raw.trim().lowercase()) {
            "definition", "def" -> CalloutKind.DEFINITION
            "warning", "important" -> CalloutKind.WARNING
            "exam_tip", "tip" -> CalloutKind.EXAM_TIP
            "note", "info" -> CalloutKind.NOTE
            else -> null
        }
    }

    private fun normalizeBlockStatus(raw: String): BlockStatus? {
        return when (raw.trim().lowercase()) {
            "draft" -> BlockStatus.DRAFT
            "stable" -> BlockStatus.STABLE
            "retracted" -> BlockStatus.RETRACTED
            "user_locked" -> BlockStatus.USER_LOCKED
            else -> null
        }
    }

    private fun JsonObject.firstString(vararg keys: String): String? {
        for (key in keys) {
            val primitive = this[key] as? JsonPrimitive ?: continue
            val value = primitive.contentOrNull
            if (value != null) return value
        }
        return null
    }

    private fun JsonObject.firstBoolean(vararg keys: String): Boolean? {
        for (key in keys) {
            val primitive = this[key] as? JsonPrimitive ?: continue
            primitive.booleanOrNull?.let { return it }
            val text = primitive.contentOrNull?.trim()?.lowercase()
            if (text == "true") return true
            if (text == "false") return false
        }
        return null
    }

    private fun JsonObject.firstLong(vararg keys: String): Long? {
        for (key in keys) {
            val primitive = this[key] as? JsonPrimitive ?: continue
            primitive.longOrNull?.let { return it }
            primitive.contentOrNull?.trim()?.toLongOrNull()?.let { return it }
        }
        return null
    }
}
