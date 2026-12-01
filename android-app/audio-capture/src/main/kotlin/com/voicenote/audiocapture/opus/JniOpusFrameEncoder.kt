package com.voicenote.audiocapture.opus

import java.util.concurrent.atomic.AtomicBoolean

/**
 * JNI-backed libopus v1.5.2 encoder configured for 16 kHz Mono VOIP speech at 22 kbps VBR,
 * 20 ms (320-sample) frames, DTX disabled for deterministic 960-sample/packet master granules.
 */
class JniOpusFrameEncoder(
    override val sampleRateHz: Int = DEFAULT_SAMPLE_RATE_HZ,
    override val channels: Int = DEFAULT_CHANNELS,
    bitrateBps: Int = DEFAULT_BITRATE_BPS,
    complexity: Int = DEFAULT_COMPLEXITY,
) : OpusFrameEncoder {

    override val frameSizeSamples: Int = sampleRateHz / 50 // 320 samples = 20 ms @ 16 kHz
    private val closed = AtomicBoolean(false)
    private var handle: Long
    override val preSkipSamples48k: Int
    private val scratchOut = ByteArray(MAX_PACKET_BYTES)

    init {
        OpusNativeBridge.ensureLoaded()
        handle = OpusNativeBridge.nativeCreate(sampleRateHz, channels, bitrateBps, complexity)
        preSkipSamples48k = OpusNativeBridge.nativeGetPreSkip48k(handle)
    }

    override fun encodeFrame(pcm16: ShortArray, offset: Int): ByteArray {
        check(!closed.get() && handle != 0L) { "JniOpusFrameEncoder is closed" }
        val bytesWritten = OpusNativeBridge.nativeEncodeFrame(
            handle = handle,
            pcm16 = pcm16,
            offset = offset,
            frameSize = frameSizeSamples,
            outPacket = scratchOut,
        )
        check(bytesWritten > 0) { "Opus nativeEncodeFrame returned $bytesWritten" }
        return scratchOut.copyOf(bytesWritten)
    }

    override fun close() {
        if (closed.compareAndSet(false, true)) {
            val h = handle
            handle = 0L
            if (h != 0L) {
                OpusNativeBridge.nativeDestroy(h)
            }
        }
    }

    companion object {
        const val DEFAULT_SAMPLE_RATE_HZ: Int = 16000
        const val DEFAULT_CHANNELS: Int = 1
        const val DEFAULT_BITRATE_BPS: Int = 22_000
        const val DEFAULT_COMPLEXITY: Int = 8
        private const val MAX_PACKET_BYTES: Int = 4000
    }
}
