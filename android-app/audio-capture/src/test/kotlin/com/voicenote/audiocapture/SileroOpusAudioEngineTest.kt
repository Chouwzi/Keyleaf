package com.voicenote.audiocapture

import com.voicenote.audiocapture.audio.AudioInputSource
import com.voicenote.audiocapture.ogg.OggOpusCoalescer
import com.voicenote.audiocapture.opus.OpusFrameEncoder
import com.voicenote.audiocapture.vad.VadProbabilityEngine
import com.voicenote.core.model.AudioTelemetry
import com.voicenote.core.model.CaptureState
import com.voicenote.core.model.SegmentReadyEvent
import kotlinx.coroutines.runBlocking
import org.junit.Rule
import org.junit.rules.TemporaryFolder
import java.io.File
import java.util.concurrent.CopyOnWriteArrayList
import kotlin.math.PI
import kotlin.math.sin
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

class SileroOpusAudioEngineTest {

    @get:Rule
    val tempFolder = TemporaryFolder()

    private class ScriptedAudioInputSource(
        private val chunks: ArrayDeque<ShortArray>,
        private val silenceTriggerAtReadIndex: Int = -1,
    ) : AudioInputSource {
        override val sampleRateHz: Int = 16000
        private var callback: ((Boolean) -> Unit)? = null
        @Volatile private var paused = false
        @Volatile private var stopped = false
        private var readIdx = 0

        override fun start(onSilencedChanged: (Boolean) -> Unit) {
            callback = onSilencedChanged
            paused = false
            stopped = false
        }

        override fun read(buffer: ShortArray, offset: Int, size: Int): Int {
            if (stopped) return -1
            if (paused) {
                Thread.sleep(5)
                return 0
            }
            if (readIdx == silenceTriggerAtReadIndex) {
                callback?.invoke(true)
            }
            val next = synchronized(chunks) {
                if (chunks.isEmpty()) null else chunks.removeFirst()
            }
            if (next == null) {
                Thread.sleep(5)
                return 0
            }
            readIdx++
            val n = minOf(size, next.size)
            next.copyInto(buffer, offset, 0, n)
            return n
        }

        fun setPaused(isPaused: Boolean) {
            paused = isPaused
        }

        override fun stop() {
            stopped = true
        }

        override fun close() {
            stopped = true
        }
    }

    private class ScriptedVadEngine(
        private val frameProbabilities: (frameIdx: Int) -> Float,
    ) : VadProbabilityEngine {
        private var idx = 0
        var resetCalls = 0
            private set

        override fun probability(frame512: FloatArray): Float {
            return frameProbabilities(idx++)
        }

        override fun reset() {
            resetCalls++
        }

        override fun close() {}
    }

    private class FakeOpusEncoder : OpusFrameEncoder {
        override val sampleRateHz: Int = 16000
        override val channels: Int = 1
        override val frameSizeSamples: Int = 320
        override val preSkipSamples48k: Int = 312
        var encodedFrames = 0
            private set

        override fun encodeFrame(pcm16: ShortArray, offset: Int): ByteArray {
            encodedFrames++
            return byteArrayOf(0x78.toByte(), (encodedFrames and 0xFF).toByte(), 0x05, 0x06)
        }

        override fun close() {}
    }

    private fun sineSamples(count: Int, freqHz: Double = 350.0, amplitude: Double = 4000.0): ShortArray {
        return ShortArray(count) { i ->
            (amplitude * sin(2.0 * PI * freqHz * i / 16000.0)).toInt().toShort()
        }
    }

    @Test
    fun `start pause resume stop lifecycle emits valid chunks master ogg telemetry and silenced events`() = runBlocking {
        // Total scripted audio: 250 blocks of 512 samples (8.0s) before pause,
        // then 100 blocks of 512 samples (3.2s) after resume.
        val prePauseBlocks = ArrayDeque<ShortArray>()
        // 0.5s silence (16 frames), 5.5s speech (172 frames), 0.5s silence (16 frames) -> triggers segment 0 (~5.5s)
        // followed by 2.0s speech (63 frames) before pause -> flushed on pauseCapture() (>=1.5s)
        repeat(16 + 172 + 16 + 63) {
            prePauseBlocks.addLast(sineSamples(512))
        }

        val input = ScriptedAudioInputSource(prePauseBlocks, silenceTriggerAtReadIndex = 20)
        val vad = ScriptedVadEngine { frameIdx ->
            when {
                frameIdx < 16 -> 0.05f
                frameIdx < 16 + 172 -> 0.85f
                frameIdx < 16 + 172 + 16 -> 0.05f
                frameIdx < 16 + 172 + 16 + 63 -> 0.85f
                else -> 0.05f
            }
        }
        val opus = FakeOpusEncoder()

        val segments = CopyOnWriteArrayList<SegmentReadyEvent>()
        val telemetry = CopyOnWriteArrayList<AudioTelemetry>()
        val silencedEvents = CopyOnWriteArrayList<Boolean>()

        val engine = SileroOpusAudioEngine(
            inputSourceFactory = { input },
            vadEngineFactory = { vad },
            opusEncoderFactory = { opus },
            telemetryIntervalMs = 50L,
        )

        val outDir = tempFolder.newFolder("lecture_run")
        engine.startCapture(
            lectureId = "lec-test-1",
            outputDir = outDir,
            onSegmentReady = { segments.add(it) },
            onTelemetry = { telemetry.add(it) },
            onSilencedChanged = { silencedEvents.add(it) },
        )

        // Wait until first segment emits and remaining pre-pause frames are consumed
        val deadline1 = System.currentTimeMillis() + 5000L
        while (prePauseBlocks.isNotEmpty() && System.currentTimeMillis() < deadline1) {
            Thread.sleep(10)
        }
        Thread.sleep(80)

        input.setPaused(true)
        engine.pauseCapture()

        assertTrue(segments.size >= 2, "Expected adaptive segment + pause flush segment, got ${segments.size}")
        assertTrue(silencedEvents.contains(true), "Expected isSilenced callback propagation")
        assertTrue(telemetry.any { it.captureState == CaptureState.RECORDING })

        // Resume and feed 2.0s speech (63 frames) -> flushed on stopCapture()
        repeat(63) {
            synchronized(prePauseBlocks) { prePauseBlocks.addLast(sineSamples(512)) }
        }
        input.setPaused(false)
        engine.resumeCapture()

        val deadline2 = System.currentTimeMillis() + 5000L
        while (synchronized(prePauseBlocks) { prePauseBlocks.isNotEmpty() } && System.currentTimeMillis() < deadline2) {
            Thread.sleep(10)
        }
        Thread.sleep(80)

        val summary = engine.stopCapture()
        assertEquals("lec-test-1", summary.lectureId)
        assertTrue(File(summary.masterFilePath).exists())
        assertTrue(summary.totalBytes > 100L)
        assertTrue(summary.totalDurationMs >= 10_000L, "Expected >=10s total duration, got ${summary.totalDurationMs}")
        assertEquals(segments.size.toLong(), summary.segmentsEmitted)
        assertFalse(segments.isEmpty())

        // Verify all chunk files and master file are readable RFC 7845 streams
        val masterPackets = OggOpusCoalescer.extractAudioPackets(File(summary.masterFilePath))
        assertTrue(masterPackets.packets.size >= 500)
        segments.forEach { seg ->
            val f = File(seg.filePath)
            assertTrue(f.exists() && f.length() == seg.byteSize)
            assertTrue(OggOpusCoalescer.extractAudioPackets(f).packets.isNotEmpty())
        }
    }

    @Test
    fun `arbitrary 320-sample input reads align cleanly with 512-sample real ONNX Silero VAD`() = runBlocking {
        val modelFile = listOf(
            File("src/main/assets/silero_vad.onnx"),
            File("audio-capture/src/main/assets/silero_vad.onnx"),
        ).first { it.exists() }

        // 160 reads of 320 samples (3.2s) -> exercises 320 <-> 512 framing + pause alignment
        val blocks = ArrayDeque<ShortArray>()
        repeat(160) { blocks.addLast(sineSamples(320, freqHz = 300.0, amplitude = 2500.0)) }

        val input = ScriptedAudioInputSource(blocks)
        val opus = FakeOpusEncoder()
        val telemetry = CopyOnWriteArrayList<AudioTelemetry>()

        val engine = SileroOpusAudioEngine(
            inputSourceFactory = { input },
            vadEngineFactory = { com.voicenote.audiocapture.vad.OnnxSileroVadEngine.fromFile(modelFile) },
            opusEncoderFactory = { opus },
            telemetryIntervalMs = 50L,
        )

        val outDir = tempFolder.newFolder("onnx_320_run")
        engine.startCapture(
            lectureId = "lec-onnx-320",
            outputDir = outDir,
            onSegmentReady = {},
            onTelemetry = { telemetry.add(it) },
            onSilencedChanged = {},
        )

        val deadline = System.currentTimeMillis() + 5000L
        while (synchronized(blocks) { blocks.isNotEmpty() } && System.currentTimeMillis() < deadline) {
            Thread.sleep(10)
        }
        Thread.sleep(60)
        input.setPaused(true)
        engine.pauseCapture()
        input.setPaused(false)
        engine.resumeCapture()
        val summary = engine.stopCapture()

        assertEquals(160, opus.encodedFrames)
        assertEquals(3200L, summary.totalDurationMs)
        assertTrue(telemetry.any { it.captureState == CaptureState.PAUSED })
        assertTrue(telemetry.last().captureState == CaptureState.IDLE)
    }
}
