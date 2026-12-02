package com.voicenote.audiocapture.ogg

internal data class EncodedOpusFrame(
    val frameIndex: Long,
    val startSample: Long,
    val endSample: Long,
    val packetBytes: ByteArray,
)

/**
 * Bounded circular ring buffer retaining recent 20 ms encoded Opus frames (~30s = 1500 frames)
 * so VAD segments (including 250 ms pre-roll & 500 ms overlap) slice already-encoded packets
 * without ever re-encoding PCM (F4).
 */
internal class EncodedFrameRingBuffer(
    private val capacityFrames: Int = DEFAULT_CAPACITY_FRAMES,
) {
    private val ring = arrayOfNulls<EncodedOpusFrame>(capacityFrames)
    private var totalAppended: Long = 0L

    fun append(frame: EncodedOpusFrame) {
        val slot = (frame.frameIndex % capacityFrames).toInt()
        ring[slot] = frame
        totalAppended = maxOf(totalAppended, frame.frameIndex + 1L)
    }

    fun sliceBySampleRange(startSample: Long, endSample: Long): List<EncodedOpusFrame> {
        if (endSample <= startSample || totalAppended == 0L) return emptyList()
        val firstFrameIdx = (startSample / FRAME_SAMPLES).coerceAtLeast(0L)
        val lastFrameIdxExclusive = ((endSample + FRAME_SAMPLES - 1L) / FRAME_SAMPLES).coerceAtMost(totalAppended)
        val oldestAvailable = (totalAppended - capacityFrames).coerceAtLeast(0L)
        val clampedStart = maxOf(firstFrameIdx, oldestAvailable)
        if (clampedStart >= lastFrameIdxExclusive) return emptyList()

        val result = ArrayList<EncodedOpusFrame>((lastFrameIdxExclusive - clampedStart).toInt())
        for (idx in clampedStart until lastFrameIdxExclusive) {
            val item = ring[(idx % capacityFrames).toInt()]
            if (item != null && item.frameIndex == idx) {
                result.add(item)
            }
        }
        return result
    }

    fun clear() {
        ring.fill(null)
        totalAppended = 0L
    }

    companion object {
        const val FRAME_SAMPLES: Long = 320L // 20 ms @ 16 kHz
        const val DEFAULT_CAPACITY_FRAMES: Int = 1500 // 30 s
    }
}
