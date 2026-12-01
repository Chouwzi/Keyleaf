package com.voicenote.store.logic

import com.voicenote.core.model.BlockStatus
import com.voicenote.core.model.BlockType
import com.voicenote.core.model.CalloutKind
import com.voicenote.core.model.NoteBlock
import java.util.Locale

internal object MarkdownExporter {
    private val NUMBERED_PREFIX_REGEX = Regex("^\\d+\\.\\s+.*")

    fun export(lectureTitle: String, blocks: List<NoteBlock>): String {
        val sections = mutableListOf<String>()
        if (lectureTitle.isNotBlank()) {
            sections.add("# ${lectureTitle.trim()}")
        }

        val activeBlocks = blocks
            .filter { it.status != BlockStatus.RETRACTED }
            .sortedBy { it.sortKey }

        var numberedIndex = 0
        for (block in activeBlocks) {
            if (block.type == BlockType.NUMBERED) {
                numberedIndex += 1
            } else {
                numberedIndex = 0
            }
            val rendered = formatBlock(block, numberedIndex)
            if (rendered.isNotEmpty()) {
                sections.add(rendered)
            }
        }

        return if (sections.isEmpty()) "" else sections.joinToString("\n\n") + "\n"
    }

    private fun formatBlock(block: NoteBlock, numberedIndex: Int): String {
        val body = block.contentMd.trimEnd()
        return when (block.type) {
            BlockType.H1 -> "# ${body.trim()}"
            BlockType.H2 -> "## ${body.trim()}"
            BlockType.H3 -> "### ${body.trim()}"
            BlockType.PARAGRAPH -> body
            BlockType.BULLET -> formatBullet(body)
            BlockType.NUMBERED -> formatNumbered(body, numberedIndex.coerceAtLeast(1))
            BlockType.CALLOUT -> formatCallout(block.calloutKind, body)
            BlockType.CODE -> {
                val safeLang = block.codeLang
                    ?.lineSequence()
                    ?.firstOrNull()
                    ?.replace("`", "")
                    ?.trim()
                    .orEmpty()
                val maxBackticks = maxOf(
                    maxConsecutiveBackticks(body),
                    maxConsecutiveBackticks(safeLang),
                )
                val fence = "`".repeat(maxOf(3, maxBackticks + 1))
                "$fence$safeLang\n$body\n$fence"
            }
            BlockType.MATH -> formatMath(body)
            BlockType.DIVIDER -> "---"
            BlockType.AUDIO_BOOKMARK -> {
                val totalSeconds = (block.audioStartMs / 1000L).coerceAtLeast(0L)
                val mm = totalSeconds / 60L
                val ss = totalSeconds % 60L
                val ts = String.format(Locale.US, "%02d:%02d", mm, ss)
                if (body.isBlank()) "> [$ts]" else "> [$ts] ${body.trim()}"
            }
        }
    }

    private fun formatBullet(body: String): String {
        val trimmed = body.trim()
        if (trimmed.isEmpty()) return "-"
        val lines = trimmed.lines()
        val first = if (lines.first().startsWith("- ") || lines.first().startsWith("* ")) {
            lines.first()
        } else {
            "- ${lines.first()}"
        }
        return if (lines.size == 1) {
            first
        } else {
            (listOf(first) + lines.drop(1).map { "  $it" }).joinToString("\n")
        }
    }

    private fun formatNumbered(body: String, index: Int): String {
        val trimmed = body.trim()
        if (trimmed.isEmpty()) return "$index."
        val lines = trimmed.lines()
        val first = if (NUMBERED_PREFIX_REGEX.matches(lines.first())) {
            lines.first()
        } else {
            "$index. ${lines.first()}"
        }
        return if (lines.size == 1) {
            first
        } else {
            (listOf(first) + lines.drop(1).map { "   $it" }).joinToString("\n")
        }
    }

    private fun formatCallout(kind: CalloutKind?, body: String): String {
        val label = when (kind) {
            CalloutKind.DEFINITION -> "Definition"
            CalloutKind.WARNING -> "Warning"
            CalloutKind.EXAM_TIP -> "Exam Tip"
            CalloutKind.NOTE, null -> "Note"
        }
        val trimmed = body.trim()
        val lines = trimmed.lines()
        val first = "> **$label:** ${lines.firstOrNull().orEmpty()}"
        return if (lines.size <= 1) {
            first
        } else {
            (listOf(first) + lines.drop(1).map { "> $it" }).joinToString("\n")
        }
    }

    private fun maxConsecutiveBackticks(text: String): Int {
        var maxRun = 0
        var currentRun = 0
        for (ch in text) {
            if (ch == '`') {
                currentRun += 1
                if (currentRun > maxRun) maxRun = currentRun
            } else {
                currentRun = 0
            }
        }
        return maxRun
    }

    private fun formatMath(body: String): String {
        val trimmed = body.trim()
        if (trimmed.isEmpty() || trimmed.all { it == '$' }) {
            return ""
        }
        if (trimmed.startsWith("$$") && trimmed.endsWith("$$") && trimmed.length >= 4) {
            val interior = trimmed.substring(2, trimmed.length - 2)
            return if (interior.isBlank()) "" else trimmed
        }
        if (!trimmed.startsWith("$$") && trimmed.startsWith("$") && trimmed.endsWith("$") && trimmed.length >= 2) {
            val interior = trimmed.substring(1, trimmed.length - 1)
            return if (interior.isBlank()) "" else trimmed
        }
        return "$$\n$trimmed\n$$"
    }
}
