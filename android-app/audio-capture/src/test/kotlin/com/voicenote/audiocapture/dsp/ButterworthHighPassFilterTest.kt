package com.voicenote.audiocapture.dsp

import kotlin.math.PI
import kotlin.math.abs
import kotlin.math.log10
import kotlin.math.sin
import kotlin.math.sqrt
import kotlin.test.Test
import kotlin.test.assertTrue

class ButterworthHighPassFilterTest {

    private fun measureSteadyStateGainDb(freqHz: Double, totalSamples: Int = 16000, skipSamples: Int = 8000): Double {
        val hpf = ButterworthHighPassFilter(cutoffHz = 80.0, sampleRateHz = 16000.0)
        val input = FloatArray(totalSamples) { i ->
            (0.5 * sin(2.0 * PI * freqHz * i / 16000.0)).toFloat()
        }
        val output = hpf.process(input)
        var inSq = 0.0
        var outSq = 0.0
        for (i in skipSamples until totalSamples) {
            inSq += input[i] * input[i]
            outSq += output[i] * output[i]
        }
        val inRms = sqrt(inSq / (totalSamples - skipSamples))
        val outRms = sqrt(outSq / (totalSamples - skipSamples))
        return 20.0 * log10((outRms + 1e-12) / inRms)
    }

    @Test
    fun `rejects DC offset to below minus 60 dB at steady state`() {
        val hpf = ButterworthHighPassFilter(cutoffHz = 80.0, sampleRateHz = 16000.0)
        val dc = FloatArray(16000) { 0.5f }
        val out = hpf.process(dc)
        var maxTail = 0f
        for (i in 12000 until 16000) {
            maxTail = maxOf(maxTail, abs(out[i]))
        }
        val attenDb = 20.0 * log10((maxTail + 1e-12) / 0.5)
        assertTrue(attenDb < -60.0, "Expected DC attenuation < -60 dB, got $attenDb dB")
    }

    @Test
    fun `attenuates 20 Hz rumble by roughly 24 dB`() {
        val gainDb = measureSteadyStateGainDb(20.0)
        assertTrue(gainDb in -25.5..-22.5, "Expected 20 Hz gain around -24.1 dB, got $gainDb dB")
    }

    @Test
    fun `hits minus 3 dB cutoff at 80 Hz`() {
        val gainDb = measureSteadyStateGainDb(80.0)
        assertTrue(gainDb in -3.2..-2.8, "Expected 80 Hz cutoff gain around -3.01 dB, got $gainDb dB")
    }

    @Test
    fun `passes 1000 Hz speech band transparently`() {
        val gainDb = measureSteadyStateGainDb(1000.0)
        assertTrue(gainDb in -0.05..0.05, "Expected 1000 Hz gain around 0 dB, got $gainDb dB")
    }

    @Test
    fun `reset clears internal filter state identically`() {
        val hpf = ButterworthHighPassFilter(cutoffHz = 80.0, sampleRateHz = 16000.0)
        val signal = FloatArray(512) { i -> sin(2.0 * PI * 300.0 * i / 16000.0).toFloat() * 0.4f }
        val firstRun = hpf.process(signal)
        // Contaminate state with DC
        hpf.process(FloatArray(512) { 0.9f })
        hpf.reset()
        val secondRun = hpf.process(signal)
        for (i in signal.indices) {
            assertTrue(abs(firstRun[i] - secondRun[i]) < 1e-6f, "Mismatch at sample $i after reset")
        }
    }

    @Test
    fun `sanitizes non-finite NaN and Infinity samples without poisoning filter state`() {
        val hpf = ButterworthHighPassFilter(cutoffHz = 80.0, sampleRateHz = 16000.0)
        val input = FloatArray(1600) { i ->
            when (i) {
                0 -> Float.NaN
                1 -> Float.POSITIVE_INFINITY
                2 -> Float.NEGATIVE_INFINITY
                else -> (0.4 * sin(2.0 * PI * 400.0 * i / 16000.0)).toFloat()
            }
        }
        val out = hpf.process(input)
        assertTrue(out.all { it.isFinite() }, "Expected all output samples to remain finite after NaN/Infinity input")
        val tailMax = (1000 until 1600).maxOf { abs(out[it]) }
        assertTrue(tailMax in 0.25f..0.45f, "Expected clean 400 Hz steady-state signal after sanitization, got $tailMax")
    }
}
