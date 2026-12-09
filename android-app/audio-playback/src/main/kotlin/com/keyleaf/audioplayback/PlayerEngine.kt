package com.keyleaf.audioplayback

/**
 * Sanitized plain-language metadata attached to playback [androidx.media3.common.MediaItem]s
 * for the Android notification shade, lock screen, and Bluetooth headset controls.
 */
data class PlaybackMediaMetadata(
    val title: String = DEFAULT_TITLE,
    val artist: String = DEFAULT_ARTIST,
) {
    companion object {
        const val DEFAULT_TITLE: String = "Lecture"
        const val DEFAULT_ARTIST: String = "Keyleaf"
        const val MAX_FIELD_LENGTH: Int = 120

        val DEFAULT: PlaybackMediaMetadata = PlaybackMediaMetadata(
            title = DEFAULT_TITLE,
            artist = DEFAULT_ARTIST,
        )

        private val WHITESPACE_RUN = Regex("""\s+""")

        fun create(rawTitle: String?, rawArtist: String?): PlaybackMediaMetadata =
            PlaybackMediaMetadata(
                title = sanitizeField(rawTitle, DEFAULT_TITLE),
                artist = sanitizeField(rawArtist, DEFAULT_ARTIST),
            )

        fun sanitizeField(raw: String?, fallback: String): String {
            if (raw.isNullOrBlank()) return fallback
            val sb = StringBuilder(raw.length)
            var index = 0
            while (index < raw.length) {
                val cp = raw.codePointAt(index)
                index += Character.charCount(cp)
                if (isDisallowedCodePoint(cp)) {
                    continue
                }
                if (Character.isWhitespace(cp)) {
                    sb.append(' ')
                } else {
                    sb.appendCodePoint(cp)
                }
            }
            val collapsed = sb.toString().trim().replace(WHITESPACE_RUN, " ")
            if (collapsed.isEmpty()) return fallback
            if (collapsed.length <= MAX_FIELD_LENGTH) return collapsed
            var end = MAX_FIELD_LENGTH
            if (end > 0 && Character.isHighSurrogate(collapsed[end - 1])) {
                end -= 1
            }
            return collapsed.substring(0, end).trim().ifEmpty { fallback }
        }

        private fun isDisallowedCodePoint(cp: Int): Boolean =
            cp < 0x20 && !Character.isWhitespace(cp) ||
                cp == 0x7F ||
                cp in 0x80..0x9F ||
                cp == 0xFE0E ||
                cp == 0xFE0F ||
                cp == 0xFEFF ||
                cp == 0x200D ||
                cp in 0x200B..0x200F ||
                cp in 0x202A..0x202E ||
                cp in 0x2060..0x206F ||
                cp in 0x2300..0x23FF ||
                cp in 0x2600..0x27BF ||
                cp in 0x2B00..0x2BFF ||
                cp == 0x2139 ||
                cp == 0x2193 ||
                cp == 0x25B6 ||
                cp == 0x2570 ||
                cp in 0x1F1E6..0x1F1FF ||
                cp in 0x1F300..0x1FAFF ||
                cp in 0xE0000..0xE007F
    }
}

internal enum class EnginePlaybackState {
    IDLE,
    BUFFERING,
    READY,
    ENDED,
}

internal interface PlayerEngine {
    interface Listener {
        fun onStateChanged(state: EnginePlaybackState, positionMs: Long, durationMs: Long)
        fun onIsPlayingChanged(isPlaying: Boolean, positionMs: Long, durationMs: Long)
        fun onError(userMessage: String)
        fun onDisconnected() {}
    }

    fun setListener(listener: Listener?)
    fun loadAndPlay(audioPath: String, startMs: Long, speed: Float)
    fun loadAndPlay(
        audioPath: String,
        startMs: Long,
        speed: Float,
        metadata: PlaybackMediaMetadata,
    ) {
        loadAndPlay(audioPath, startMs, speed)
    }

    fun updateMetadata(metadata: PlaybackMediaMetadata) {}
    fun play()
    fun pause()
    fun stop()
    fun seekTo(positionMs: Long)
    fun setPlaybackSpeed(speed: Float)
    fun currentPositionMs(): Long
    fun durationMs(): Long
    fun playbackState(): EnginePlaybackState
    fun isPlaying(): Boolean
    fun release()
}
