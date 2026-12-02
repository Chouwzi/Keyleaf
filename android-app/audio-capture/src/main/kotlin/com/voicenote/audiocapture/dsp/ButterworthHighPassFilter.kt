package com.voicenote.audiocapture.dsp

import kotlin.math.PI
import kotlin.math.sqrt
import kotlin.math.tan

/**
 * 2nd-order Butterworth high-pass filter using Double-precision Transposed Direct Form II.
 * Default configuration: 80 Hz cutoff at 16 kHz sample rate (F2).
 */
class ButterworthHighPassFilter(
    cutoffHz: Double = DEFAULT_CUTOFF_HZ,
    sampleRateHz: Double = DEFAULT_SAMPLE_RATE_HZ,
) {
    private val b0: Double
    private val b1: Double
    private val b2: Double
    private val a1: Double
    private val a2: Double

    private var z1: Double = 0.0
    private var z2: Double = 0.0

    init {
        require(cutoffHz > 0.0 && cutoffHz < sampleRateHz * 0.5) {
            "cutoffHz ($cutoffHz) must be in (0, sampleRateHz/2)"
        }
        val k = tan(PI * cutoffHz / sampleRateHz)
        val k2 = k * k
        val norm = 1.0 / (1.0 + SQRT_2 * k + k2)
        b0 = norm
        b1 = -2.0 * norm
        b2 = norm
        a1 = 2.0 * (k2 - 1.0) * norm
        a2 = (1.0 - SQRT_2 * k + k2) * norm
    }

    fun process(
        input: FloatArray,
        count: Int = input.size,
        output: FloatArray = FloatArray(count),
    ): FloatArray {
        require(count in 0..input.size) { "count ($count) out of bounds for input(${input.size})" }
        require(output.size >= count) { "output(${output.size}) smaller than count ($count)" }
        var state1 = z1
        var state2 = z2
        for (i in 0 until count) {
            val raw = input[i]
            val x = if (raw.isFinite()) raw.toDouble() else 0.0
            val y = b0 * x + state1
            state1 = b1 * x - a1 * y + state2
            state2 = b2 * x - a2 * y
            output[i] = y.toFloat()
        }
        z1 = state1
        z2 = state2
        return output
    }

    fun reset() {
        z1 = 0.0
        z2 = 0.0
    }

    companion object {
        const val DEFAULT_CUTOFF_HZ: Double = 80.0
        const val DEFAULT_SAMPLE_RATE_HZ: Double = 16000.0
        private val SQRT_2: Double = sqrt(2.0)

        fun pcm16ToNormalizedFloat(
            pcm: ShortArray,
            count: Int = pcm.size,
            offset: Int = 0,
            out: FloatArray = FloatArray(count),
        ): FloatArray {
            require(offset >= 0 && offset + count <= pcm.size) { "Invalid offset/count for pcm(${pcm.size})" }
            require(out.size >= count) { "out(${out.size}) smaller than count ($count)" }
            for (i in 0 until count) {
                out[i] = pcm[offset + i] / 32768.0f
            }
            return out
        }
    }
}
