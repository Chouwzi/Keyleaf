package com.voicenote.store.logic

internal object FractionalIndex {
    private const val ALPHABET = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz"
    private const val BASE = ALPHABET.length
    private const val MID_CHAR = 'V'
    const val MAX_KEY_LENGTH = 32

    fun initialKey(): String = MID_CHAR.toString()

    fun between(left: String?, right: String?): String? {
        if (left == null && right == null) {
            return initialKey()
        }
        if (left != null && right != null && left >= right) {
            return null
        }
        if (left != null && right == null) {
            if (left.isEmpty()) return initialKey()
            val lastIdx = ALPHABET.indexOf(left.last())
            if (lastIdx < 0) return null
            val candidate = if (lastIdx < BASE - 1) {
                left.dropLast(1) + ALPHABET[lastIdx + 1]
            } else {
                left + MID_CHAR
            }
            return candidate.takeIf { it.length <= MAX_KEY_LENGTH }
        }
        if (left == null && right != null) {
            for (i in 0 until MAX_KEY_LENGTH) {
                if (i >= right.length) return null
                val rIdx = ALPHABET.indexOf(right[i])
                if (rIdx < 0) return null
                if (rIdx > 1) {
                    val candidate = right.substring(0, i) + ALPHABET[rIdx / 2]
                    return candidate.takeIf { it.length <= MAX_KEY_LENGTH }
                }
                if (rIdx == 1) {
                    val candidate = right.substring(0, i) + "0" + MID_CHAR
                    return candidate.takeIf { it.length <= MAX_KEY_LENGTH }
                }
            }
            return null
        }

        // Both left and right are non-null and left < right
        val l = left!!
        val r = right!!
        for (i in 0 until MAX_KEY_LENGTH) {
            if (i >= r.length) return null
            val lIdx = if (i < l.length) ALPHABET.indexOf(l[i]) else 0
            val rIdx = ALPHABET.indexOf(r[i])
            if (lIdx < 0 || rIdx < 0) return null
            if (lIdx == rIdx) continue
            if (rIdx - lIdx > 1) {
                val mid = (lIdx + rIdx) / 2
                val candidate = r.substring(0, i) + ALPHABET[mid]
                return candidate.takeIf { it.length <= MAX_KEY_LENGTH }
            }
            val prefix = r.substring(0, i) + ALPHABET[lIdx]
            val suffix = if (i + 1 < l.length) {
                between(l.substring(i + 1), null) ?: return null
            } else {
                MID_CHAR.toString()
            }
            val candidate = prefix + suffix
            return candidate.takeIf { it.length <= MAX_KEY_LENGTH }
        }
        return null
    }

    fun rebalance(count: Int): List<String> {
        if (count <= 0) return emptyList()
        var width = 1
        var capacity = BASE.toLong()
        while (capacity <= count.toLong()) {
            width += 1
            capacity *= BASE.toLong()
        }
        val effectiveWidth = maxOf(width, 4)
        return (1..count).map { index ->
            encodeFixedWidth(index.toLong(), effectiveWidth) + MID_CHAR
        }
    }

    private fun encodeFixedWidth(value: Long, width: Int): String {
        val chars = CharArray(width) { '0' }
        var remaining = value
        for (pos in width - 1 downTo 0) {
            chars[pos] = ALPHABET[(remaining % BASE).toInt()]
            remaining /= BASE
        }
        return String(chars)
    }
}
