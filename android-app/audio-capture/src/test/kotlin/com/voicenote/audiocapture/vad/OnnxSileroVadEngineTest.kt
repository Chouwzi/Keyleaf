package com.voicenote.audiocapture.vad

import java.io.File
import kotlin.math.PI
import kotlin.math.sin
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue

class OnnxSileroVadEngineTest {

    private fun locateModel(): File {
        val candidates = listOf(
            File("src/main/assets/silero_vad.onnx"),
            File("audio-capture/src/main/assets/silero_vad.onnx"),
        )
        return candidates.firstOrNull { it.exists() }
            ?: error("Could not locate silero_vad.onnx from ${File(".").absolutePath}")
    }

    @Test
    fun `silero_vad v5_1_2 onnx runs on 576-sample context window with low prob on silence and finite probs`() {
        val modelFile = locateModel()
        assertEquals(2_327_524L, modelFile.length(), "Expected pinned Silero VAD v5.1.2 size")

        OnnxSileroVadEngine.fromFile(modelFile).use { engine ->
            val silence = FloatArray(512)
            val pSilence = engine.probability(silence)
            assertTrue(pSilence in 0f..0.25f, "Expected low probability on silence, got $pSilence")

            // Feed 440 Hz tone and ensure probability remains valid in [0, 1] and resets cleanly
            val tone = FloatArray(512) { i -> (0.25 * sin(2.0 * PI * 440.0 * i / 16000.0)).toFloat() }
            val pTone = engine.probability(tone)
            assertTrue(pTone in 0f..1f && pTone.isFinite(), "Expected valid probability in [0,1], got $pTone")

            engine.reset()
            val pSilenceAfterReset = engine.probability(silence)
            assertTrue(
                kotlin.math.abs(pSilence - pSilenceAfterReset) < 1e-5f,
                "Expected identical probability after reset ($pSilence vs $pSilenceAfterReset)",
            )
        }
    }
}
