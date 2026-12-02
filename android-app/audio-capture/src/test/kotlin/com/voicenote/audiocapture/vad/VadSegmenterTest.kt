package com.voicenote.audiocapture.vad

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

class VadSegmenterTest {

    private fun frameSamples(ms: Int): Long = ms * 16L

    private fun feedFrames(
        segmenter: VadSegmenter,
        count: Int,
        prob: Float,
        rms: Float = 0.05f,
    ): List<VadSegment> {
        val out = mutableListOf<VadSegment>()
        repeat(count) {
            segmenter.processFrame(prob, rms)?.let { out.add(it) }
        }
        return out
    }

    @Test
    fun `onset triggers at 0_45 with 250ms pre-roll clamped to zero`() {
        val segmenter = VadSegmenter()
        // 50 frames (1600ms) of silence
        val pre = feedFrames(segmenter, 50, prob = 0.10f)
        assertTrue(pre.isEmpty())

        // 1 frame at p=0.44 does NOT trigger onset
        assertTrue(feedFrames(segmenter, 1, prob = 0.44f).isEmpty())
        assertFalse(segmenter.isSpeechActive)

        // Next frame (index 51, startSample = 51 * 512 = 26112) at p=0.45 triggers SPEAKING
        assertTrue(feedFrames(segmenter, 1, prob = 0.45f).isEmpty())
        assertTrue(segmenter.isSpeechActive)

        // Continue speech to 5.5s (172 frames * 32ms = 5504ms), then 400ms silence (>=350ms)
        feedFrames(segmenter, 172, prob = 0.80f)
        val emitted = feedFrames(segmenter, 13, prob = 0.10f) // 13 * 32ms = 416ms > 350ms
        assertEquals(1, emitted.size)
        val seg = emitted.single()
        // Frame 51 starts at 51 * 512 = 26112; 250ms pre-roll = 4000 samples -> 22112
        assertEquals(26112L - 4000L, seg.startSample)
        assertEquals(0, seg.overlapMs)
        assertFalse(seg.isSilenceFlush)
    }

    @Test
    fun `hysteresis between 0_30 and 0_45 retains speaking state without accumulating silence`() {
        val segmenter = VadSegmenter()
        // 6.0s of speech (188 frames)
        feedFrames(segmenter, 1, prob = 0.60f)
        feedFrames(segmenter, 187, prob = 0.60f)

        // Feed 20 frames (640ms) in hysteresis band [0.30, 0.45) — must NOT trigger pause cut
        val duringHysteresis = feedFrames(segmenter, 20, prob = 0.35f)
        assertTrue(duringHysteresis.isEmpty(), "Hysteresis p=0.35 should retain SPEAKING without cutting")
        assertTrue(segmenter.isSpeechActive)
    }

    @Test
    fun `pauses shorter than 5s minimum segment duration do not split segment`() {
        val segmenter = VadSegmenter()
        // 2.0s speech (63 frames)
        feedFrames(segmenter, 63, prob = 0.80f)
        // 1.0s silence (< 2.5s whiteboard flush, total age 3.0s < 5.0s)
        val emittedDuringPause = feedFrames(segmenter, 31, prob = 0.10f)
        assertTrue(emittedDuringPause.isEmpty())
        // Resume speech up to 6.0s then adaptive cut
        feedFrames(segmenter, 100, prob = 0.80f)
        val emitted = feedFrames(segmenter, 12, prob = 0.10f) // 384ms >= 350ms
        assertEquals(1, emitted.size)
    }

    @Test
    fun `adaptive pause threshold decays linearly from 350ms at 8s to 180ms at 19s`() {
        // Test at ~8.0s: 288ms (9 frames) should NOT cut, 352ms (11 frames) SHOULD cut
        run {
            val seg8 = VadSegmenter()
            // 250 frames = 8000ms
            feedFrames(seg8, 250, prob = 0.80f)
            // 9 frames = 288ms (< 350ms)
            assertTrue(feedFrames(seg8, 9, prob = 0.10f).isEmpty())
            // 2 more frames => 352ms (>= 350ms)
            val cut = feedFrames(seg8, 2, prob = 0.10f)
            assertEquals(1, cut.size, "Expected cut at 8.0s after 352ms silence (>=350ms)")
        }

        // Test at ~13.5s (midpoint -> ~265ms threshold): 256ms (8 frames) stays, 288ms (9 frames) cuts
        run {
            val seg13 = VadSegmenter()
            // 422 frames = 13504ms
            feedFrames(seg13, 422, prob = 0.80f)
            // 8 frames = 256ms (< 265ms)
            assertTrue(feedFrames(seg13, 8, prob = 0.10f).isEmpty())
            // 1 more frame => 288ms (>= 265ms)
            val cut = feedFrames(seg13, 1, prob = 0.10f)
            assertEquals(1, cut.size, "Expected cut at 13.5s after 288ms silence (>=265ms)")
        }

        // Test at ~19.0s (180ms threshold): 160ms (5 frames) stays, 192ms (6 frames) cuts
        run {
            val seg19 = VadSegmenter()
            // 594 frames = 19008ms
            feedFrames(seg19, 594, prob = 0.80f)
            // 5 frames = 160ms (< 180ms)
            assertTrue(feedFrames(seg19, 5, prob = 0.10f).isEmpty())
            // 1 more frame => 192ms (>= 180ms)
            val cut = feedFrames(seg19, 1, prob = 0.10f)
            assertEquals(1, cut.size, "Expected cut at 19.0s after 192ms silence (>=180ms)")
        }
    }

    @Test
    fun `hard cap at 20s cuts at lowest energy frame in 19s to 20s window with 500ms overlap on next segment`() {
        val segmenter = VadSegmenter()
        // 594 frames = 19008ms (high speech energy)
        feedFrames(segmenter, 594, prob = 0.90f, rms = 0.10f)

        // Frames in [19s, 20s]: frames 594..624 (31 frames, ending up to 625*512 = 320000 = 20.0s)
        // Put a clear minimum-energy dip at frame 609 (ends at 610 * 512 = 312320 samples = 19.520s)
        val emitted = mutableListOf<VadSegment>()
        for (idx in 594 until 625) {
            val rms = if (idx == 609) 0.002f else 0.10f
            segmenter.processFrame(prob = 0.90f, rmsEnergy = rms)?.let { emitted.add(it) }
        }
        assertEquals(1, emitted.size, "Hard cap should emit exactly 1 segment at 20.0s")
        val first = emitted.single()
        val expectedCutSample = 610L * 512L // 312320
        assertEquals(0L, first.startSample)
        assertEquals(expectedCutSample, first.endSample)
        assertEquals(0, first.overlapMs)
        assertFalse(first.isSilenceFlush)

        // Next segment is immediately active with 500ms (8000 samples) overlap!
        assertTrue(segmenter.isSpeechActive)
        // Feed 6 more seconds then silence to emit segment 2
        feedFrames(segmenter, 188, prob = 0.90f, rms = 0.10f)
        val secondList = feedFrames(segmenter, 12, prob = 0.10f, rms = 0.001f)
        assertEquals(1, secondList.size)
        val second = secondList.single()
        assertEquals(expectedCutSample - frameSamples(500), second.startSample)
        assertEquals(500, second.overlapMs)
    }

    @Test
    fun `whiteboard 2_5s silence flush emits voiced span ge 1_5s and discards short noise burst lt 1_5s`() {
        val segmenter = VadSegmenter()

        // Case 1: short 400ms noise burst (13 frames = 416ms) + 2.56s silence (80 frames) -> discarded
        feedFrames(segmenter, 13, prob = 0.80f)
        val afterNoise = feedFrames(segmenter, 80, prob = 0.10f)
        assertTrue(afterNoise.isEmpty(), "Noise burst < 1.5s must be discarded")
        assertFalse(segmenter.isSpeechActive)

        // Case 2: 1.6s speech (50 frames = 1600ms >= 1500ms) + 2.56s silence (80 frames) -> silence flush
        feedFrames(segmenter, 50, prob = 0.80f)
        val flushed = feedFrames(segmenter, 80, prob = 0.10f)
        assertEquals(1, flushed.size)
        assertTrue(flushed.single().isSilenceFlush)
    }

    @Test
    fun `flush on pause or stop emits pending span ge 1_5s and drops shorter burst`() {
        val segShort = VadSegmenter()
        feedFrames(segShort, 20, prob = 0.80f) // 640ms < 1500ms
        assertEquals(null, segShort.flush())

        val segValid = VadSegmenter()
        feedFrames(segValid, 50, prob = 0.80f) // 1600ms >= 1500ms
        val flushed = segValid.flush()
        assertTrue(flushed != null && flushed.isSilenceFlush)
        assertFalse(segValid.isSpeechActive)
    }

    @Test
    fun `normal onset pre-roll is clamped to previousCutSample to prevent unintended overlap`() {
        val segmenter = VadSegmenter()
        // First segment: 5.5s speech + 416ms silence -> cuts
        feedFrames(segmenter, 172, prob = 0.80f)
        val first = feedFrames(segmenter, 13, prob = 0.10f).single()

        // Immediately on very next frame (no gap), speech resumes -> pre-roll must clamp to first.endSample
        feedFrames(segmenter, 172, prob = 0.80f)
        val second = feedFrames(segmenter, 13, prob = 0.10f).single()
        assertTrue(second.startSample >= first.endSample, "Normal onset pre-roll must clamp >= previousCutSample")
        assertEquals(0, second.overlapMs)
    }

    @Test
    fun `guards Float_NaN probability clamping and minEnergyInWindow quiet-frame selection`() {
        assertEquals(0f, OnnxSileroVadEngine.clampVadProbability(Float.NaN))
        assertEquals(0f, OnnxSileroVadEngine.clampVadProbability(-0.5f))
        assertEquals(1f, OnnxSileroVadEngine.clampVadProbability(1.5f))

        val segmenter = VadSegmenter()
        // NaN probability while IDLE must not trigger speech onset
        assertEquals(null, segmenter.processFrame(Float.NaN, 0.5f))
        assertFalse(segmenter.isSpeechActive)

        // Feed 592 active speech frames -> totalSamples = 593 * 512 = 303,616 (< 304,000)
        feedFrames(segmenter, 592, prob = 0.90f, rms = 0.10f)

        // Frame 593 (first frame in [19s, 20s] at 594*512 = 304,128): NaN rmsEnergy must NOT poison minEnergyInWindow
        assertEquals(null, segmenter.processFrame(prob = 0.90f, rmsEnergy = Float.NaN))
        // Frame 594..624: place quiet non-NaN frame at idx 605 (ends at 606 * 512 = 310,272)
        val emitted = mutableListOf<VadSegment>()
        for (idx in 594 until 625) {
            val rms = if (idx == 605) 0.0001f else 0.10f
            segmenter.processFrame(prob = 0.90f, rmsEnergy = rms)?.let { emitted.add(it) }
        }
        assertEquals(1, emitted.size)
        assertEquals(606L * 512L, emitted.single().endSample)
    }
}
