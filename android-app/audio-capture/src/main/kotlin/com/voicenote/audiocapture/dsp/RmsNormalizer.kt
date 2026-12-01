package com.voicenote.audiocapture.dsp

import kotlin.math.abs
import kotlin.math.exp
import kotlin.math.log10
import kotlin.math.pow
import kotlin.math.roundToInt
import kotlin.math.sign
import kotlin.math.sqrt
import kotlin.math.tanh

/**
 * Slow-release RMS normalizer targeting -18 dBFS with +15 dB max gain cap
 * and a smooth tanh-knee soft limiter ceiling at -1 dBFS (F2).
 */
class RmsNormalizer(
    sampleRateHz: Int = 16000,
    targetDbfs: Double = -18.0,
    maxGainDb: Double = 15.0,
    minGainDb: Double = -24.0,
    limiterCeilingDbfs: Double = -1.0,
    noiseFloorDbfs: Double = -48.0,
) {
    private val targetRms: Double = 10.0.pow(targetDbfs / 20.0)
    private val maxGainDbCap: Double = maxGainDb
    private val minGainDbFloor: Double = minGainDb
    private val limiterCeiling: Double = 10.0.pow(limiterCeilingDbfs / 20.0)
    private val kneeThreshold: Double = 0.75 * limiterCeiling
    private val kneeWidth: Double = limiterCeiling - kneeThreshold
    private val noiseFloor: Double = 10.0.pow(noiseFloorDbfs / 20.0)

    private val alphaRms: Double = 1.0 - exp(-1.0 / (sampleRateHz * 0.025))
    private val alphaGainAttack: Double = 1.0 - exp(-1.0 / (sampleRateHz * 0.015))
    private val alphaGainRelease: Double = 1.0 - exp(-1.0 / (sampleRateHz * 0.650))
    private val alphaIdleDecay: Double = 1.0 - exp(-1.0 / (sampleRateHz * 2.000))

    private var envSq: Double = targetRms * targetRms * 0.1
    private var gainDb: Double = 0.0

    val currentGainLinear: Double
        get() = 10.0.pow(gainDb / 20.0)

    fun processToPcm16(
        input: FloatArray,
        count: Int = input.size,
        output: ShortArray = ShortArray(count),
    ): ShortArray {
        require(count in 0..input.size) { "count ($count) out of bounds for input(${input.size})" }
        require(output.size >= count) { "output(${output.size}) smaller than count ($count)" }

        for (i in 0 until count) {
            val raw = input[i]
            val x = if (raw.isFinite()) raw.toDouble() else 0.0
            val sq = x * x
            envSq += alphaRms * (sq - envSq)
            val rms = sqrt(envSq)

            if (rms > noiseFloor) {
                val desiredGainDb = (20.0 * log10(targetRms / rms)).coerceIn(minGainDbFloor, maxGainDbCap)
                val alphaGain = if (desiredGainDb < gainDb) alphaGainAttack else alphaGainRelease
                gainDb += alphaGain * (desiredGainDb - gainDb)
            } else {
                // Below room noise floor: hold gain with ultra-gentle decay toward 0 dB (no upward pumping)
                gainDb += alphaIdleDecay * (0.0 - gainDb)
            }

            val linearGain = 10.0.pow(gainDb / 20.0)
            val scaled = x * linearGain
            val limited = softLimit(scaled)
            val quantized = (limited * 32767.0).roundToInt().coerceIn(-32767, 32767)
            output[i] = quantized.toShort()
        }
        return output
    }

    private fun softLimit(x: Double): Double {
        val ax = abs(x)
        if (ax <= kneeThreshold) return x
        val excess = (ax - kneeThreshold) / kneeWidth
        val shaped = kneeThreshold + kneeWidth * tanh(excess)
        return sign(x) * shaped
    }

    fun reset() {
        envSq = targetRms * targetRms * 0.1
        gainDb = 0.0
    }

    companion object {
        fun computeRmsDbfs(samples: FloatArray, count: Int = samples.size): Float {
            if (count <= 0) return -120f
            var sumSq = 0.0
            for (i in 0 until count) {
                val raw = samples[i]
                val v = if (raw.isFinite()) raw.toDouble() else 0.0
                sumSq += v * v
            }
            val rms = sqrt(sumSq / count)
            return (20.0 * log10(rms + 1e-6)).toFloat()
        }

        fun computeRmsLinear(samples: FloatArray, count: Int = samples.size): Float {
            if (count <= 0) return 0f
            var sumSq = 0.0
            for (i in 0 until count) {
                val raw = samples[i]
                val v = if (raw.isFinite()) raw.toDouble() else 0.0
                sumSq += v * v
            }
            return sqrt(sumSq / count).toFloat()
        }
    }
}
