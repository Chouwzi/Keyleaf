package com.keyleaf.store.logic

import com.keyleaf.core.model.BlockStatus
import com.keyleaf.core.model.BlockType
import com.keyleaf.core.model.CalloutKind
import com.keyleaf.core.model.NoteBlock
import java.util.Locale

internal object MarkdownExporter {
    private const val MAX_LIST_NESTING_DEPTH = 6
    private val LEADING_HEADING_HASH_REGEX = Regex("^#{1,6}(?:\\s+|$)")
    private val LINE_SPLIT_REGEX = Regex("\\r\\n|[\\r\\n\\u0085\\u2028\\u2029]")
    private val NEWLINE_RUN_REGEX = Regex("[\\r\\n\\u0085\\u2028\\u2029]+")
    private val ORDERED_MARKER_PREFIX_REGEX = Regex("^(\\d+)[.)](?:[ \\t]|$)")
    private val BULLET_MARKER_PREFIX_REGEX = Regex("^[-*•](?:[ \\t]|$)")

    private enum class ListKind {
        BULLET,
        NUMBERED,
    }

    private data class ParsedListTreeItem(
        val text: String,
        val children: MutableList<ParsedListTree> = mutableListOf(),
    )

    private data class ParsedListTree(
        val kind: ListKind,
        var explicitStart: Int? = null,
        val items: MutableList<ParsedListTreeItem> = mutableListOf(),
    )

    private data class ListStackFrame(
        val indent: Int,
        val list: ParsedListTree,
    )

    fun export(lectureTitle: String, blocks: List<NoteBlock>): String {
        val sections = mutableListOf<String>()
        if (lectureTitle.isNotBlank()) {
            sections.add("# ${lectureTitle.trim()}")
        }

        val activeBlocks = blocks
            .filter { it.status != BlockStatus.RETRACTED }
            .sortedBy { it.sortKey }

        var prevWasNumbered = false
        var runningNumber = 1
        for (block in activeBlocks) {
            when (block.type) {
                BlockType.NUMBERED -> {
                    val tree = parseMarkdownListTree(block.contentMd, ListKind.NUMBERED)
                    val start = resolveOrderedListStart(prevWasNumbered, runningNumber, tree.explicitStart)
                    val rendered = if (tree.items.isEmpty()) {
                        "$start."
                    } else {
                        serializeListTree(tree, startOverride = start)
                    }
                    sections.add(rendered)
                    runningNumber = start + maxOf(1, tree.items.size)
                    prevWasNumbered = true
                }
                BlockType.BULLET -> {
                    val tree = parseMarkdownListTree(block.contentMd, ListKind.BULLET)
                    val rendered = if (tree.items.isEmpty()) "-" else serializeListTree(tree)
                    sections.add(rendered)
                    prevWasNumbered = false
                    runningNumber = 1
                }
                else -> {
                    val rendered = formatBlock(block)
                    if (rendered.isNotEmpty()) {
                        sections.add(rendered)
                        prevWasNumbered = false
                        runningNumber = 1
                    }
                }
            }
        }

        return if (sections.isEmpty()) "" else sections.joinToString("\n\n") + "\n"
    }

    private fun formatBlock(block: NoteBlock): String {
        val body = block.contentMd.trimEnd()
        return when (block.type) {
            BlockType.H1 -> stripLeadingHeadingHashes(body).let { if (it.isEmpty()) "" else "# $it" }
            BlockType.H2 -> stripLeadingHeadingHashes(body).let { if (it.isEmpty()) "" else "## $it" }
            BlockType.H3 -> stripLeadingHeadingHashes(body).let { if (it.isEmpty()) "" else "### $it" }
            BlockType.PARAGRAPH -> body
            BlockType.BULLET -> {
                val tree = parseMarkdownListTree(body, ListKind.BULLET)
                if (tree.items.isEmpty()) "-" else serializeListTree(tree)
            }
            BlockType.NUMBERED -> {
                val tree = parseMarkdownListTree(body, ListKind.NUMBERED)
                val start = resolveOrderedListStart(false, 1, tree.explicitStart)
                if (tree.items.isEmpty()) "$start." else serializeListTree(tree, startOverride = start)
            }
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

    private fun stripLeadingHeadingHashes(raw: String): String =
        raw.replace(NEWLINE_RUN_REGEX, " ")
            .trim()
            .replace(LEADING_HEADING_HASH_REGEX, "")
            .trim()

    private fun resolveOrderedListStart(
        prevWasNumbered: Boolean,
        runningNext: Int,
        explicitStart: Int?,
    ): Int = when {
        prevWasNumbered -> runningNext
        explicitStart != null && explicitStart > 1 -> explicitStart
        else -> 1
    }

    private fun measureIndent(line: String): Int {
        var indent = 0
        for (ch in line) {
            when (ch) {
                ' ' -> indent += 1
                '\t' -> indent += 2
                else -> break
            }
        }
        return indent
    }

    private fun parseMarkdownListTree(contentMd: String, defaultKind: ListKind): ParsedListTree {
        val root = ParsedListTree(kind = defaultKind)
        val nonBlank = contentMd
            .split(LINE_SPLIT_REGEX)
            .mapNotNull { line ->
                val trimmed = line.trim()
                if (trimmed.isEmpty()) null else measureIndent(line) to trimmed
            }
        if (nonBlank.isEmpty()) return root

        val baseIndent = nonBlank.minOf { it.first }
        val stack = ArrayDeque<ListStackFrame>()
        stack.addLast(ListStackFrame(indent = 0, list = root))

        for ((rawIndent, trimmed) in nonBlank) {
            val indent = (rawIndent - baseIndent).coerceAtLeast(0)
            val orderedMatch = ORDERED_MARKER_PREFIX_REGEX.find(trimmed)
            val bulletMatch = if (orderedMatch == null) BULLET_MARKER_PREFIX_REGEX.find(trimmed) else null

            val parsedKind: ListKind?
            val parsedNum: Int?
            val text: String
            when {
                orderedMatch != null -> {
                    val candidateNum = orderedMatch.groupValues[1].toIntOrNull()
                    if (candidateNum != null && candidateNum in 1..1_000_000) {
                        parsedKind = ListKind.NUMBERED
                        parsedNum = candidateNum
                        text = trimmed.substring(orderedMatch.value.length).trimStart()
                    } else {
                        parsedKind = null
                        parsedNum = null
                        text = trimmed
                    }
                }
                bulletMatch != null -> {
                    parsedKind = ListKind.BULLET
                    parsedNum = null
                    text = trimmed.substring(bulletMatch.value.length).trimStart()
                }
                else -> {
                    parsedKind = null
                    parsedNum = null
                    text = trimmed
                }
            }

            while (stack.size > 1 && indent < stack.last().indent) {
                stack.removeLast()
            }

            val top = stack.last()
            if (indent > top.indent && top.list.items.isNotEmpty() && stack.size < MAX_LIST_NESTING_DEPTH) {
                val parentItem = top.list.items.last()
                val childKind = parsedKind ?: top.list.kind
                val lastChild = parentItem.children.lastOrNull()
                if (lastChild != null && lastChild.kind == childKind) {
                    lastChild.items.add(ParsedListTreeItem(text))
                    stack.addLast(ListStackFrame(indent = indent, list = lastChild))
                } else {
                    val child = ParsedListTree(
                        kind = childKind,
                        explicitStart = if (childKind == ListKind.NUMBERED) parsedNum else null,
                        items = mutableListOf(ParsedListTreeItem(text)),
                    )
                    parentItem.children.add(child)
                    stack.addLast(ListStackFrame(indent = indent, list = child))
                }
            } else if (
                indent <= top.indent &&
                stack.size > 1 &&
                parsedKind != null &&
                parsedKind != top.list.kind
            ) {
                stack.removeLast()
                val parent = stack.last()
                if (parent.list.items.isNotEmpty()) {
                    val sibling = ParsedListTree(
                        kind = parsedKind,
                        explicitStart = if (parsedKind == ListKind.NUMBERED) parsedNum else null,
                        items = mutableListOf(ParsedListTreeItem(text)),
                    )
                    parent.list.items.last().children.add(sibling)
                    stack.addLast(ListStackFrame(indent = indent, list = sibling))
                } else {
                    parent.list.items.add(ParsedListTreeItem(text))
                }
            } else {
                if (
                    stack.size == 1 &&
                    root.items.isEmpty() &&
                    defaultKind == ListKind.NUMBERED &&
                    parsedNum != null
                ) {
                    root.explicitStart = parsedNum
                }
                top.list.items.add(ParsedListTreeItem(text))
            }
        }

        return root
    }

    private fun serializeListTree(
        tree: ParsedListTree,
        startOverride: Int? = null,
        depth: Int = 0,
    ): String {
        val lines = mutableListOf<String>()
        val indent = "  ".repeat(depth)
        var counter = if (depth == 0 && startOverride != null) {
            startOverride
        } else {
            tree.explicitStart?.takeIf { it > 1 } ?: 1
        }
        for (item in tree.items) {
            val prefix = when (tree.kind) {
                ListKind.BULLET -> "$indent- "
                ListKind.NUMBERED -> "$indent$counter. "
            }
            lines.add("$prefix${item.text}")
            if (tree.kind == ListKind.NUMBERED) {
                counter += 1
            }
            for (child in item.children) {
                val serializedChild = serializeListTree(child, startOverride = null, depth = depth + 1)
                if (serializedChild.isNotEmpty()) {
                    lines.add(serializedChild)
                }
            }
        }
        return lines.joinToString("\n")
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
