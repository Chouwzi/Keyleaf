package com.voicenote.audiocapture.opus

/**
 * Seam for 20 ms Opus frame encoding (16 kHz Mono, 320 samples/frame -> Opus packet).
 */
interface OpusFrameEncoder : AutoCloseable {
    val sampleRateHz: Int
    val channels: Int
    val frameSizeSamples: Int
    val preSkipSamples48k: Int

    fun encodeFrame(pcm16: ShortArray, offset: Int): ByteArray
}
