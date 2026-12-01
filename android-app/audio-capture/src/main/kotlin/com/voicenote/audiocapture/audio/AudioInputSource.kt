package com.voicenote.audiocapture.audio

/**
 * Seam for 16 kHz Mono PCM-16 audio capture input (F1).
 */
interface AudioInputSource : AutoCloseable {
    val sampleRateHz: Int

    fun start(onSilencedChanged: (Boolean) -> Unit)

    fun read(buffer: ShortArray, offset: Int, size: Int): Int

    fun pause() {}

    fun resume() {}

    fun stop()
}
