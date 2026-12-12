package com.keyleaf.aipipeline

import com.keyleaf.core.model.BlockStatus
import com.keyleaf.core.model.BlockType
import com.keyleaf.core.model.NoteBlock
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

data class ContextWindowResult(
    val userContext: String,
    val openConstruct: Boolean,
    val openConstructTargetId: String?,
    val estimatedTokens: Int,
)

class ContextBuilder {
    fun buildLiveSystemPrompt(glossaryHint: String): String {
        val sanitizedHint = sanitizePromptSegment(glossaryHint, MAX_GLOSSARY_HINT_CHARS)
        val hintSection = if (sanitizedHint.isNotEmpty()) {
            "\nCOURSE GLOSSARY HINT (preserve exact spelling/casing):\n$sanitizedHint\n"
        } else {
            ""
        }

        return """
You are a real-time intelligent note-taker for lectures, classes, meetings, and spoken discussions. Listen to the audio clip and emit structured JSON patches for a Notion-style notebook.
Support bilingual Vietnamese (with accurate diacritics) + English computer science, math, and technical terms seamlessly.

BLOCK TYPES:
- Headings: h1, h2, h3
- Text: paragraph, bullet, numbered
- Callout: callout with callout_kind in {definition, warning, exam_tip, note}
- Code: code with code_lang (e.g. cpp, python, java, typescript, sql, bash)
- Math: math (LaTeX using $...$ or $$...$$)
- Divider: divider
Inline Markdown allowed: **bold**, *italic*, `inline code`, [label](https://url).

RULES:
1. Never invent facts not spoken in the audio. Set "no_lecture_content": true and "ops": [] ONLY when the audio contains NO intelligible human speech (pure silence, background noise, coughs, mic bumps, or isolated filler sounds). Whenever the speaker says any intelligible sentence, point, comment, story, or idea (whether formal academic content or casual/conversational speech), set "no_lecture_content": false and capture it thoroughly into structured blocks.
2. Completeness & Depth: NEVER over-compress explanations into cryptic fragments. Capture 100% of substantive spoken details: full problem statements with all given values/coordinates/hypotheses, definitions, underlying intuition ("why" something holds), complete step-by-step derivations, examples, edge cases, and warnings/tips.
3. If open_construct: true is set in the context, prefer "append_lines" targeting open_construct_target_id to continue the unfinished code/math/fence block instead of starting a new block. Never modify blocks marked user_locked.
4. Only use "retract_block" (optionally with "replacement") when the speaker genuinely corrects or retracts an earlier statement.
5. Keep terminology spelling consistent across the entire session (e.g. in Vietnamese math, always write "vectơ" consistently instead of mixing "vectơ" and "vector"). Group short algebraic steps of the same derivation together instead of splitting every trivial step into separate single-line bullets, and use standalone "math" blocks (or \dfrac) for multi-story fractions so formulas remain legible.
6. Headings & Lists: Start with h1/h2 when OUTLINE is empty, and emit real h2/h3 headings on topic shifts or when BLOCKS_SINCE_HEADING >= 5 (never bold-only bullet pseudo-headings, and never prefix heading content_md with #). Use 2-space indented sub-bullets ("  - detail") for supporting points or examples inside bullets/steps. Group consecutive numbered steps into ONE "numbered" block ("1. ...\n2. ...") or continue a draft numbered block via "append_lines" instead of emitting separate 1. blocks.

CANONICAL OUTPUT JSON SCHEMA (strictly JSON, no extra prose):
{
  "verbatim_heard": "exact spoken transcript",
  "no_lecture_content": false,
  "ops": [
    {
      "op": "append_block | insert_after | append_lines | update_block | retract_block",
      "temp_id": "optional string",
      "target_id": "existing block id (for append_lines/update_block/retract_block)",
      "after_id": "anchor block id (for insert_after)",
      "type": "h1 | h2 | h3 | paragraph | bullet | numbered | callout | code | math | divider",
      "content_md": "markdown string",
      "code_lang": "optional language",
      "callout_kind": "optional definition | warning | exam_tip | note",
      "reason": "optional reason for retract_block",
      "replacement": {
        "type": "block type",
        "content_md": "corrected markdown",
        "code_lang": "optional language"
      }
    }
  ]
}$hintSection""".trimIndent()
    }

    fun buildLiveUserContext(
        blocks: List<NoteBlock>,
        recentTranscripts: List<String>,
        chunkStartMs: Long,
        chunkEndMs: Long,
    ): ContextWindowResult {
        val activeBlocks = blocks.filter { it.status != BlockStatus.RETRACTED }
        val lastActive = activeBlocks.lastOrNull()
        val openConstruct = lastActive != null && isOpenConstruct(lastActive)
        val openTargetId = if (openConstruct) lastActive.id else null
        val lastHeadingIndex = activeBlocks.indexOfLast {
            it.type == BlockType.H1 || it.type == BlockType.H2 || it.type == BlockType.H3
        }
        val blocksSinceHeading = if (lastHeadingIndex < 0) {
            activeBlocks.size
        } else {
            activeBlocks.size - 1 - lastHeadingIndex
        }

        val header = buildString {
            appendLine("CLIP_WINDOW_MS: ${chunkStartMs.coerceAtLeast(0L)}..${chunkEndMs.coerceAtLeast(chunkStartMs.coerceAtLeast(0L))}")
            appendLine("open_construct: $openConstruct")
            if (openTargetId != null) {
                appendLine("open_construct_target_id: $openTargetId")
            }
            if (blocksSinceHeading >= BLOCKS_SINCE_HEADING_THRESHOLD) {
                appendLine("BLOCKS_SINCE_HEADING: $blocksSinceHeading")
            }
        }

        val transcriptsSection = buildTranscriptsSection(recentTranscripts.takeLast(MAX_RECENT_TRANSCRIPTS))
        val outlineSection = buildOutlineSection(activeBlocks)

        val fixedOverhead = header.length + outlineSection.length + transcriptsSection.length + 64
        val blocksBudget = (MAX_CONTEXT_CHARS - fixedOverhead).coerceAtLeast(300)
        val recentBlocksSection = buildRecentBlocksSection(activeBlocks.takeLast(MAX_RECENT_BLOCKS), blocksBudget)

        val assembled = buildString {
            append(header)
            if (outlineSection.isNotEmpty()) {
                appendLine(outlineSection)
            }
            if (recentBlocksSection.isNotEmpty()) {
                appendLine(recentBlocksSection)
            }
            if (transcriptsSection.isNotEmpty()) {
                append(transcriptsSection)
            }
        }.trimEnd().take(MAX_CONTEXT_CHARS)

        val estimatedTokens = (assembled.length + CHARS_PER_TOKEN - 1) / CHARS_PER_TOKEN
        return ContextWindowResult(
            userContext = assembled,
            openConstruct = openConstruct,
            openConstructTargetId = openTargetId,
            estimatedTokens = estimatedTokens,
        )
    }

    fun buildConsolidationSystemPrompt(glossaryHint: String): String {
        val sanitizedHint = sanitizePromptSegment(glossaryHint, MAX_GLOSSARY_HINT_CHARS)
        val hintSection = if (sanitizedHint.isNotEmpty()) {
            "\nCOURSE GLOSSARY HINT:\n$sanitizedHint\n"
        } else {
            ""
        }
        return """
You are consolidating draft lecture notes into clean, well-structured, accurate final notes.
Only modify or replace the provided DRAFT blocks. Preserve all technical formulas, Big-O bounds, numbers, code, and bilingual Vietnamese/English terms.
Structure rules:
- Add real h1/h2/h3 headings for missing section boundaries (never prefix heading content_md with #; use insert_after anchored to a draft_blocks id or update pseudo-heading bullets).
- Use 2-space indented sub-bullets ("  - detail") for hierarchical supporting details and examples.
- Merge consecutive fragmented single-step "numbered" blocks into one multi-line "numbered" block ("1. ...\n2. ...") via update_block + retract_block on absorbed duplicates.
Promote cleaned blocks to "target_status": "stable".
Return strictly JSON matching:
{
  "ops": [
    {
      "op": "update_block | retract_block | append_lines | insert_after",
      "target_id": "<exact id from draft_blocks>",
      "after_id": "<exact anchor id from draft_blocks for insert_after>",
      "type": "optional block type",
      "content_md": "cleaned markdown",
      "target_status": "stable"
    }
  ]
}
$hintSection""".trimIndent()
    }

    fun buildConsolidationDraftsPayload(draftBlocks: List<NoteBlock>): String {
        val draftsOnly = draftBlocks.filter { it.status == BlockStatus.DRAFT }
        val jsonPayload: JsonObject = buildJsonObject {
            put(
                "draft_blocks",
                buildJsonArray {
                    for (block in draftsOnly) {
                        add(
                            buildJsonObject {
                                put("id", JsonPrimitive(block.id))
                                put("type", JsonPrimitive(block.type.wireName))
                                put("content_md", JsonPrimitive(block.contentMd))
                                block.codeLang?.let { put("code_lang", JsonPrimitive(it)) }
                                block.calloutKind?.let { put("callout_kind", JsonPrimitive(it.wireName)) }
                                put("audio_start_ms", JsonPrimitive(block.audioStartMs))
                                put("audio_end_ms", JsonPrimitive(block.audioEndMs))
                            }
                        )
                    }
                }
            )
        }
        return jsonPayload.toString()
    }

    private fun buildOutlineSection(activeBlocks: List<NoteBlock>): String {
        val headings = activeBlocks.filter {
            it.type == BlockType.H1 || it.type == BlockType.H2 || it.type == BlockType.H3
        }
        if (headings.isEmpty()) return "OUTLINE: (none — start with h1/h2)"

        val lines = headings.map { b ->
            val sanitized = sanitizePromptSegment(b.contentMd, Int.MAX_VALUE)
            val title = sanitized
                .replace(LEADING_HEADING_HASH_REGEX, "")
                .trim()
                .take(MAX_OUTLINE_TITLE_CHARS)
            "- [${b.id}] ${b.type.wireName}: $title"
        }

        val selected = mutableListOf<String>()
        var usedChars = "OUTLINE:\n".length
        // If outline fits under budget, keep all; otherwise prioritize all H1 + newest H2/H3
        val totalAll = lines.sumOf { it.length + 1 }
        if (totalAll <= MAX_OUTLINE_CHARS) {
            selected.addAll(lines)
        } else {
            val h1Indices = headings.indices.filter { headings[it].type == BlockType.H1 }.toSet()
            val chosenIndices = mutableSetOf<Int>()
            for (idx in h1Indices) {
                val line = lines[idx]
                if (usedChars + line.length + 1 <= MAX_OUTLINE_CHARS) {
                    chosenIndices.add(idx)
                    usedChars += line.length + 1
                }
            }
            for (idx in headings.indices.reversed()) {
                if (idx in chosenIndices) continue
                val line = lines[idx]
                if (usedChars + line.length + 1 <= MAX_OUTLINE_CHARS) {
                    chosenIndices.add(idx)
                    usedChars += line.length + 1
                }
            }
            for (idx in chosenIndices.sorted()) {
                selected.add(lines[idx])
            }
        }

        return if (selected.isEmpty()) "" else "OUTLINE:\n" + selected.joinToString("\n")
    }

    private fun buildTranscriptsSection(transcripts: List<String>): String {
        if (transcripts.isEmpty()) return ""
        return buildString {
            appendLine("RECENT_TRANSCRIPTS:")
            transcripts.forEachIndexed { idx, text ->
                val clipped = sanitizePromptSegment(text, MAX_SINGLE_TRANSCRIPT_CHARS)
                appendLine("${idx + 1}. $clipped")
            }
        }
    }

    private fun buildRecentBlocksSection(recentBlocks: List<NoteBlock>, budgetChars: Int): String {
        if (recentBlocks.isEmpty()) return ""
        val header = "RECENT_BLOCKS:\n"
        var remaining = (budgetChars - header.length).coerceAtLeast(160)
        val chosen = ArrayDeque<String>()

        for (i in recentBlocks.indices.reversed()) {
            val b = recentBlocks[i]
            val meta = buildString {
                append("[id=${b.id} type=${b.type.wireName} status=${b.status.wireName}")
                if (!b.codeLang.isNullOrBlank()) append(" lang=${b.codeLang}")
                b.calloutKind?.let { kind -> append(" kind=${kind.wireName}") }
                append("]")
            }
            val fullEntry = "$meta ${b.contentMd}"
            if (fullEntry.length + 1 <= remaining) {
                chosen.addFirst(fullEntry)
                remaining -= (fullEntry.length + 1)
            } else if (chosen.isEmpty() || remaining >= 120) {
                // Keep tail of the block so open constructs at the end stay visible
                val allowedContent = (remaining - meta.length - 20).coerceAtLeast(40)
                val tailContent = if (b.contentMd.length > allowedContent) {
                    "..." + b.contentMd.takeLast(allowedContent)
                } else {
                    b.contentMd
                }
                chosen.addFirst("$meta $tailContent")
                break
            } else {
                break
            }
        }

        return if (chosen.isEmpty()) "" else header + chosen.joinToString("\n")
    }

    companion object {
        const val MAX_RECENT_BLOCKS = 15
        const val MAX_RECENT_TRANSCRIPTS = 2
        const val CHARS_PER_TOKEN = 3
        const val MAX_CONTEXT_TOKENS = 1500
        const val MAX_CONTEXT_CHARS = MAX_CONTEXT_TOKENS * CHARS_PER_TOKEN
        const val MAX_OUTLINE_CHARS = 900
        const val MAX_OUTLINE_TITLE_CHARS = 80
        const val MAX_GLOSSARY_HINT_CHARS = 1000
        const val MAX_SINGLE_TRANSCRIPT_CHARS = 300
        const val BLOCKS_SINCE_HEADING_THRESHOLD = 5
        private val LEADING_HEADING_HASH_REGEX = Regex("^#{1,6}(?:\\s+|$)")

        private fun sanitizePromptSegment(raw: String, maxLength: Int): String {
            if (raw.isEmpty() || maxLength <= 0) return ""
            val sb = StringBuilder(raw.length)
            for (ch in raw) {
                val isControlOrLineBreak =
                    ch.code <= 0x1F || ch.code == 0x7F || ch == '\u0085' || ch == '\u2028' || ch == '\u2029'
                sb.append(if (isControlOrLineBreak) ' ' else ch)
            }
            return sb.toString().trim().take(maxLength)
        }

        internal fun isOpenConstruct(block: NoteBlock): Boolean {
            val text = block.contentMd
            if (text.isBlank()) return false
            return when (block.type) {
                BlockType.CODE -> isCodeOpenConstruct(text, block.codeLang)
                BlockType.MATH -> isMathOpenConstruct(text)
                BlockType.PARAGRAPH, BlockType.BULLET, BlockType.NUMBERED, BlockType.CALLOUT ->
                    isProseOpenConstruct(text)
                else -> false
            }
        }

        private fun isCodeOpenConstruct(code: String, codeLang: String?): Boolean {
            val lang = codeLang?.trim()?.lowercase()
            val hashIsComment = lang in setOf("python", "python3", "py", "bash", "sh", "zsh", "yaml", "yml", "ruby", "r")
            var braceBalance = 0
            var parenBalance = 0
            var bracketBalance = 0

            var inSingleQuote = false
            var inDoubleQuote = false
            var inBacktick = false
            var inTripleDoubleQuote = false
            var inTripleSingleQuote = false
            var inLineComment = false
            var inBlockComment = false
            var escaped = false

            var i = 0
            while (i < code.length) {
                val c = code[i]
                if (inLineComment) {
                    if (c == '\n') inLineComment = false
                    i++
                    continue
                }
                if (inBlockComment) {
                    if (c == '*' && i + 1 < code.length && code[i + 1] == '/') {
                        inBlockComment = false
                        i += 2
                    } else {
                        i++
                    }
                    continue
                }
                if (inTripleDoubleQuote) {
                    if (c == '\\' && i + 1 < code.length) {
                        i += 2
                    } else if (c == '"' && i + 2 < code.length && code[i + 1] == '"' && code[i + 2] == '"') {
                        inTripleDoubleQuote = false
                        i += 3
                    } else {
                        i++
                    }
                    continue
                }
                if (inTripleSingleQuote) {
                    if (c == '\\' && i + 1 < code.length) {
                        i += 2
                    } else if (c == '\'' && i + 2 < code.length && code[i + 1] == '\'' && code[i + 2] == '\'') {
                        inTripleSingleQuote = false
                        i += 3
                    } else {
                        i++
                    }
                    continue
                }
                if (inSingleQuote || inDoubleQuote || inBacktick) {
                    if (escaped) {
                        escaped = false
                    } else if (c == '\\') {
                        escaped = true
                    } else if (inSingleQuote && c == '\'') {
                        inSingleQuote = false
                    } else if (inDoubleQuote && c == '"') {
                        inDoubleQuote = false
                    } else if (inBacktick && c == '`') {
                        inBacktick = false
                    }
                    i++
                    continue
                }

                if (c == '/' && i + 1 < code.length) {
                    if (code[i + 1] == '/') {
                        inLineComment = true
                        i += 2
                        continue
                    }
                    if (code[i + 1] == '*') {
                        inBlockComment = true
                        i += 2
                        continue
                    }
                }
                if (hashIsComment && c == '#') {
                    inLineComment = true
                    i++
                    continue
                }
                if (c == '"' && i + 2 < code.length && code[i + 1] == '"' && code[i + 2] == '"') {
                    inTripleDoubleQuote = true
                    i += 3
                    continue
                }
                if (c == '\'' && i + 2 < code.length && code[i + 1] == '\'' && code[i + 2] == '\'') {
                    inTripleSingleQuote = true
                    i += 3
                    continue
                }

                when (c) {
                    '\'' -> inSingleQuote = true
                    '"' -> inDoubleQuote = true
                    '`' -> inBacktick = true
                    '{' -> braceBalance++
                    '}' -> braceBalance--
                    '(' -> parenBalance++
                    ')' -> parenBalance--
                    '[' -> bracketBalance++
                    ']' -> bracketBalance--
                }
                i++
            }

            return inBlockComment ||
                inTripleDoubleQuote ||
                inTripleSingleQuote ||
                braceBalance > 0 ||
                parenBalance > 0 ||
                bracketBalance > 0
        }

        private fun isMathOpenConstruct(math: String): Boolean {
            if (hasUnbalancedDisplayDollars(math)) return true
            if (hasOddSingleDollars(math)) return true
            if (hasUnbalancedLatexBraces(math)) return true
            if (hasUnbalancedBeginEnd(math)) return true
            return false
        }

        private fun isProseOpenConstruct(text: String): Boolean {
            // Check unclosed ``` code fences
            val fenceCount = Regex("(?m)^\\s*```").findAll(text).count()
            if (fenceCount % 2 != 0) return true
            if (hasUnbalancedDisplayDollars(text)) return true
            if (hasUnbalancedBeginEnd(text)) return true
            return false
        }

        private fun hasUnbalancedDisplayDollars(text: String): Boolean {
            var count = 0
            var i = 0
            while (i < text.length) {
                if (text[i] == '\\') {
                    i += 2
                    continue
                }
                if (text[i] == '$' && i + 1 < text.length && text[i + 1] == '$') {
                    count++
                    i += 2
                    continue
                }
                i++
            }
            return count % 2 != 0
        }

        private fun hasOddSingleDollars(text: String): Boolean {
            var count = 0
            var i = 0
            while (i < text.length) {
                if (text[i] == '\\') {
                    i += 2
                    continue
                }
                if (text[i] == '$') {
                    if (i + 1 < text.length && text[i + 1] == '$') {
                        i += 2
                        continue
                    }
                    count++
                }
                i++
            }
            return count % 2 != 0
        }

        private fun hasUnbalancedLatexBraces(text: String): Boolean {
            var balance = 0
            var i = 0
            while (i < text.length) {
                if (text[i] == '\\') {
                    i += 2
                    continue
                }
                if (text[i] == '{') balance++
                else if (text[i] == '}') balance--
                i++
            }
            return balance > 0
        }

        private fun hasUnbalancedBeginEnd(text: String): Boolean {
            val stack = ArrayDeque<String>()
            val tokenRegex = Regex("""\\(begin|end)\{([^}]+)\}""")
            for (match in tokenRegex.findAll(text)) {
                val kind = match.groupValues[1]
                val env = match.groupValues[2].trim()
                if (kind == "begin") {
                    stack.addLast(env)
                } else {
                    if (stack.isNotEmpty() && stack.last() == env) {
                        stack.removeLast()
                    }
                }
            }
            return stack.isNotEmpty()
        }
    }
}
