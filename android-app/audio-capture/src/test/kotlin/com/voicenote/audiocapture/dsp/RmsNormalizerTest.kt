package com.voicenote.audiocapture.dsp

import kotlin.math.PI
import kotlin.math.abs
import kotlin.math.log10
import kotlin.math.pow
import kotlin.math.sin
import kotlin.math.sqrt
import kotlin.test.Test
import kotlin.test.assertTrue

class RmsNormalizerTest {

    private fun rmsDbfs(samples: ShortArray, from: Int, to: Int): Double {
        var sq = 0.0
        for (i in from until to) {
            val norm = samples[i] / 32768.0
            sq += norm * norm
        }
        val rms = sqrt(sq / (to - from))
        return 20.0 * log10(rms + 1e-12)
    }

    @Test
    fun `raises quiet minus 33 dBFS speech up to minus 18 dBFS target`() {
        val normalizer = RmsNormalizer(sampleRateHz = 16000)
        // -33 dBFS sine => peak = 10^(-33/20) * sqrt(2)
        val targetRms = 10.0.pow(-33.0 / 20.0)
        val peak = (targetRms * sqrt(2.0)).toFloat()
        val input = FloatArray(48000) { i ->
            (peak * sin(2.0 * PI * 400.0 * i / 16000.0)).toFloat()
        }
        val out = normalizer.processToPcm16(input)
        val outDb = rmsDbfs(out, 32000, 48000)
        assertTrue(outDb in -19.5..-16.5, "Expected steady-state RMS near -18 dBFS, got $outDb dBFS")
    }

    @Test
    fun `caps gain at plus 15 dB on very quiet minus 45 dBFS input`() {
        val normalizer = RmsNormalizer(sampleRateHz = 16000)
        val inputRms = 10.0.pow(-45.0 / 20.0)
        val peak = (inputRms * sqrt(2.0)).toFloat()
        val input = FloatArray(48000) { i ->
            (peak * sin(2.0 * PI * 400.0 * i / 16000.0)).toFloat()
        }
        val out = normalizer.processToPcm16(input)
        val outDb = rmsDbfs(out, 32000, 48000)
        // -45 dBFS + 15 dB = -30 dBFS (must not boost above -29 dBFS)
        assertTrue(outDb in -31.5..-29.0, "Expected gain capped at +15 dB (~ -30 dBFS), got $outDb dBFS")
    }

    @Test
    fun `soft limiter strictly prevents output from exceeding minus 1 dBFS ceiling`() {
        val normalizer = RmsNormalizer(sampleRateHz = 16000)
        // +6 dBFS transient (over-scale 2.0f)
        val loud = FloatArray(1600) { i ->
            (2.0 * sin(2.0 * PI * 1000.0 * i / 16000.0)).toFloat()
        }
        val out = normalizer.processToPcm16(loud)
        val maxAbs = out.maxOf { abs(it.toInt()) }
        // -1 dBFS = 10^(-1/20) * 32767 = 29203.6
        assertTrue(maxAbs <= 29205, "Expected peak <= 29205 (-1 dBFS), got $maxAbs")
        assertTrue(maxAbs > 20000, "Expected strong limited output without collapsing to zero, got $maxAbs")
    }

    @Test
    fun `slow release does not pump quiet inter-word pause aggressively`() {
        val normalizer = RmsNormalizer(sampleRateHz = 16000)
        // 1.0s speech at -24 dBFS, followed by 0.25s quiet room floor (-60 dBFS), then speech
        val speechPeak = (10.0.pow(-24.0 / 20.0) * sqrt(2.0)).toFloat()
        val noisePeak = (10.0.pow(-60.0 / 20.0) * sqrt(2.0)).toFloat()
        val speech1 = FloatArray(16000) { i -> (speechPeak * sin(2.0 * PI * 350.0 * i / 16000.0)).toFloat() }
        val pause = FloatArray(4000) { i -> (noisePeak * sin(2.0 * PI * 180.0 * i / 16000.0)).toFloat() }
        normalizer.processToPcm16(speech1)
        val gainAfterSpeech = normalizer.currentGainLinear
        val pauseOut = normalizer.processToPcm16(pause)
        val gainAfterPause = normalizer.currentGainLinear
        // During a 250ms inter-word pause, gain should not surge > +2 dB
        val gainRiseDb = 20.0 * log10(gainAfterPause / gainAfterSpeech)
        assertTrue(gainRiseDb < 2.0, "Expected slow release (< 2 dB rise in 250ms pause), got $gainRiseDb dB")
        val pauseRmsDb = rmsDbfs(pauseOut, 0, pauseOut.size)
        assertTrue(pauseRmsDb < -50.0, "Expected pause floor not pumped above -50 dBFS, got $pauseRmsDb dBFS")
    }

    @Test
    fun `sanitizes non-finite NaN and Infinity samples without throwing or poisoning gain`() {
        val normalizer = RmsNormalizer(sampleRateHz = 16000)
        val input = FloatArray(1600) { i ->
            when (i) {
                0 -> Float.NaN
                1 -> Float.POSITIVE_INFINITY
                2 -> Float.NEGATIVE_INFINITY
                else -> (0.1 * sin(2.0 * PI * 400.0 * i / 16000.0)).toFloat()
            }
        }
        val out = normalizer.processToPcm16(input)
        assertTrue(normalizer.currentGainLinear.isFinite(), "Expected finite gain after non-finite input")
        val tailMax = (800 until 1600).maxOf { abs(out[it].toInt()) }
        assertTrue(tailMax > 1000, "Expected normal PCM output after non-finite input, got $tailMax")
    }
}
