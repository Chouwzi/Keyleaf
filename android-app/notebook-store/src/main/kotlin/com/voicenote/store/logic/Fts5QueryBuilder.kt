package com.voicenote.store.logic

internal object Fts5QueryBuilder {
    private val WHITESPACE_REGEX = Regex("\\s+")

    fun foldVietnameseD(input: String): String =
        input.replace('đ', 'd').replace('Đ', 'D')

    fun buildMatchQuery(rawQuery: String): String? {
        val sanitized = buildString(rawQuery.length) {
            for (ch in rawQuery) {
                when {
                    ch == '\n' || ch == '\r' || ch == '\t' -> append(' ')
                    !ch.isISOControl() -> append(ch)
                }
            }
        }
        val trimmed = sanitized.trim()
        if (trimmed.isEmpty()) return null

        val quotedTerms = trimmed
            .split(WHITESPACE_REGEX)
            .asSequence()
            .map { foldVietnameseD(it) }
            .filter { token -> token.any { ch -> ch.isLetterOrDigit() } }
            .map { token ->
                val escaped = token.replace("\"", "\"\"")
                "\"$escaped\""
            }
            .toList()

        return if (quotedTerms.isEmpty()) null else quotedTerms.joinToString(" ")
    }
}
