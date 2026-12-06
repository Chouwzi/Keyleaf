package com.voicenote.audiocapture

import com.voicenote.audiocapture.audio.AudioInputSource
import com.voicenote.audiocapture.ogg.OggOpusCoalescer
import com.voicenote.audiocapture.opus.OpusFrameEncoder
import com.voicenote.audiocapture.vad.VadProbabilityEngine
import com.voicenote.core.model.AudioTelemetry
import com.voicenote.core.model.CaptureState
import com.voicenote.core.model.SegmentReadyEvent
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import org.junit.Rule
import org.junit.rules.TemporaryFolder
import java.io.File
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import kotlin.math.PI
import kotlin.math.sin
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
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

    @Test
    fun `startCapture failure closes resources resets IDLE and allows subsequent start and stop`(): Unit = runBlocking {
        var firstInputClosed = false
        var firstVadClosed = false
        var firstOpusClosed = false
        var attempt = 0

        val failingInput = object : AudioInputSource {
            override val sampleRateHz: Int = 16000
            override fun start(onSilencedChanged: (Boolean) -> Unit) {
                throw IllegalStateException("Simulated AudioRecord init failure")
            }

            override fun read(buffer: ShortArray, offset: Int, size: Int): Int = -1
            override fun stop() {}
            override fun close() {
                firstInputClosed = true
            }
        }
        val failingVad = object : VadProbabilityEngine {
            override fun probability(frame512: FloatArray): Float = 0f
            override fun reset() {}
            override fun close() {
                firstVadClosed = true
            }
        }
        val failingOpus = object : OpusFrameEncoder {
            override val sampleRateHz: Int = 16000
            override val channels: Int = 1
            override val frameSizeSamples: Int = 320
            override val preSkipSamples48k: Int = 312
            override fun encodeFrame(pcm16: ShortArray, offset: Int): ByteArray = ByteArray(4)
            override fun close() {
                firstOpusClosed = true
            }
        }

        val workingChunks = ArrayDeque<ShortArray>().apply {
            repeat(10) { addLast(sineSamples(320)) }
        }
        val workingInput = ScriptedAudioInputSource(workingChunks)
        val workingVad = ScriptedVadEngine { 0.1f }
        val workingOpus = FakeOpusEncoder()

        val engine = SileroOpusAudioEngine(
            inputSourceFactory = {
                if (attempt == 0) failingInput else workingInput
            },
            vadEngineFactory = {
                if (attempt == 0) failingVad else workingVad
            },
            opusEncoderFactory = {
                if (attempt == 0) failingOpus else workingOpus
            },
        )

        val outDir1 = tempFolder.newFolder("failed_start")
        assertFailsWith<IllegalStateException> {
            engine.startCapture(
                lectureId = "lec-fail",
                outputDir = outDir1,
                onSegmentReady = {},
                onTelemetry = {},
                onSilencedChanged = {},
            )
        }

        assertTrue(firstInputClosed, "inputSource must be closed when start() fails")
        assertTrue(firstVadClosed, "vadEngine must be closed when start() fails")
        assertTrue(firstOpusClosed, "opusEncoder/recorder must be closed when start() fails")

        // Calling stopCapture() after failed startCapture() must throw immediately, not deadlock
        withTimeout(2_000) {
            assertFailsWith<IllegalStateException> {
                engine.stopCapture()
            }
        }

        // Subsequent startCapture() must succeed cleanly
        attempt = 1
        val outDir2 = tempFolder.newFolder("recovered_start")
        engine.startCapture(
            lectureId = "lec-recover",
            outputDir = outDir2,
            onSegmentReady = {},
            onTelemetry = {},
            onSilencedChanged = {},
        )
        val deadline = System.currentTimeMillis() + 5000L
        while (synchronized(workingChunks) { workingChunks.isNotEmpty() } && System.currentTimeMillis() < deadline) {
            Thread.sleep(10)
        }
        val summary = withTimeout(2_000) { engine.stopCapture() }
        assertEquals("lec-recover", summary.lectureId)
        assertEquals(10, workingOpus.encodedFrames)
    }

    @Test
    fun `pauseCapture completes without deadlocking when inputSource read returns minus 1`(): Unit = runBlocking {
        val readStarted = CountDownLatch(1)
        val pauseCalled = CountDownLatch(1)
        val input = object : AudioInputSource {
            override val sampleRateHz: Int = 16000
            override fun start(onSilencedChanged: (Boolean) -> Unit) {}
            override fun read(buffer: ShortArray, offset: Int, size: Int): Int {
                readStarted.countDown()
                pauseCalled.await(3, TimeUnit.SECONDS)
                return -1
            }

            override fun pause() {
                pauseCalled.countDown()
            }

            override fun stop() {
                pauseCalled.countDown()
            }

            override fun close() {
                pauseCalled.countDown()
            }
        }

        val engine = SileroOpusAudioEngine(
            inputSourceFactory = { input },
            vadEngineFactory = { ScriptedVadEngine { 0.1f } },
            opusEncoderFactory = { FakeOpusEncoder() },
        )

        engine.startCapture(
            lectureId = "lec-eof-pause",
            outputDir = tempFolder.newFolder("eof_pause"),
            onSegmentReady = {},
            onTelemetry = {},
            onSilencedChanged = {},
        )
        assertTrue(readStarted.await(2, TimeUnit.SECONDS))

        withTimeout(2_000) {
            engine.pauseCapture()
        }
        val summary = withTimeout(2_000) {
            engine.stopCapture()
        }
        assertEquals("lec-eof-pause", summary.lectureId)
    }

    @Test
    fun `pauseCapture completes without deadlocking when inputSource read throws`(): Unit = runBlocking {
        val readStarted = CountDownLatch(1)
        val pauseCalled = CountDownLatch(1)
        val input = object : AudioInputSource {
            override val sampleRateHz: Int = 16000
            override fun start(onSilencedChanged: (Boolean) -> Unit) {}
            override fun read(buffer: ShortArray, offset: Int, size: Int): Int {
                readStarted.countDown()
                pauseCalled.await(3, TimeUnit.SECONDS)
                throw IllegalStateException("Simulated AudioRecord failure")
            }

            override fun pause() {
                pauseCalled.countDown()
            }

            override fun stop() {
                pauseCalled.countDown()
            }

            override fun close() {
                pauseCalled.countDown()
            }
        }

        val engine = SileroOpusAudioEngine(
            inputSourceFactory = { input },
            vadEngineFactory = { ScriptedVadEngine { 0.1f } },
            opusEncoderFactory = { FakeOpusEncoder() },
        )

        engine.startCapture(
            lectureId = "lec-throw-pause",
            outputDir = tempFolder.newFolder("throw_pause"),
            onSegmentReady = {},
            onTelemetry = {},
            onSilencedChanged = {},
        )
        assertTrue(readStarted.await(2, TimeUnit.SECONDS))

        withTimeout(2_000) {
            engine.pauseCapture()
        }
        withTimeout(2_000) {
            assertFailsWith<IllegalStateException> {
                engine.stopCapture()
            }
        }
    }

    @Test
    fun `repeated 177-sample pause resume cycles preserve sample clock alignment and chunk boundaries`(): Unit = runBlocking {
        val blocks = ArrayDeque<ShortArray>()
        val input = ScriptedAudioInputSource(blocks)
        // 15 * 177 = 2655 quiet samples => first 5 frames (2560 samples) have p=0.05; speech follows with p=0.85
        val vad = ScriptedVadEngine { frameIdx ->
            if (frameIdx < 5) 0.05f else 0.85f
        }
        val opus = FakeOpusEncoder()
        val segments = CopyOnWriteArrayList<SegmentReadyEvent>()

        val engine = SileroOpusAudioEngine(
            inputSourceFactory = { input },
            vadEngineFactory = { vad },
            opusEncoderFactory = { opus },
            telemetryIntervalMs = 20L,
        )

        engine.startCapture(
            lectureId = "lec-desync-repro",
            outputDir = tempFolder.newFolder("desync_repro"),
            onSegmentReady = { segments.add(it) },
            onTelemetry = {},
            onSilencedChanged = {},
        )

        // 15 cycles of 177 quiet samples + pause + resume
        repeat(15) {
            synchronized(blocks) {
                blocks.addLast(sineSamples(177, freqHz = 200.0, amplitude = 10.0))
            }
            val deadline = System.currentTimeMillis() + 2000L
            while (synchronized(blocks) { blocks.isNotEmpty() } && System.currentTimeMillis() < deadline) {
                Thread.sleep(2)
            }
            Thread.sleep(10)
            input.setPaused(true)
            engine.pauseCapture()
            input.setPaused(false)
            engine.resumeCapture()
        }

        // 150 reads of 320-sample 440 Hz speech (3000 ms)
        repeat(150) {
            synchronized(blocks) {
                blocks.addLast(sineSamples(320, freqHz = 440.0, amplitude = 10000.0))
            }
        }
        val deadlineSpeech = System.currentTimeMillis() + 5000L
        while (synchronized(blocks) { blocks.isNotEmpty() } && System.currentTimeMillis() < deadlineSpeech) {
            Thread.sleep(5)
        }
        Thread.sleep(40)

        val summary = engine.stopCapture()
        // Total samples = 15 * 177 + 150 * 320 = 50655 => ceil(50655/320) = 159 frames = 3180 ms
        assertEquals(159, opus.encodedFrames)
        assertEquals(3180L, summary.totalDurationMs)
        assertEquals(1, segments.size, "Expected 1 speech segment, got ${segments.size}")

        val seg = segments.single()
        assertTrue(
            seg.endMs <= summary.totalDurationMs,
            "Segment endMs (${seg.endMs}) must not overshoot master totalDurationMs (${summary.totalDurationMs})",
        )
        assertTrue(
            seg.startMs <= 165L,
            "Segment startMs (${seg.startMs}) must include pre-roll up to speech onset (~165 ms)",
        )
        val chunkPackets = OggOpusCoalescer.extractAudioPackets(File(seg.filePath)).packets.size
        val expectedMinPackets = ((seg.endMs - seg.startMs) / 20L).toInt()
        assertTrue(
            chunkPackets >= expectedMinPackets,
            "chunk packets ($chunkPackets) truncated relative to [${seg.startMs}..${seg.endMs}] (need >= $expectedMinPackets)",
        )
    }

    @Test
    fun `stopCapture flushes partial trailing vadFill samples into VadSegmenter`(): Unit = runBlocking {
        // 46 * 512 = 23552 samples (1472 ms < 1500 ms MIN_FLUSH_VOICED_MS),
        // plus 500 trailing samples => 24052 samples (1503.25 ms >= 1500 ms).
        // Without flushing vadFill on stopCapture(), VadSegmenter stays at 1472 ms and drops the segment!
        val blocks = ArrayDeque<ShortArray>().apply {
            repeat(46) { addLast(sineSamples(512, freqHz = 440.0, amplitude = 8000.0)) }
            addLast(sineSamples(500, freqHz = 440.0, amplitude = 8000.0))
        }
        val input = ScriptedAudioInputSource(blocks)
        val vad = ScriptedVadEngine { 0.85f }
        val opus = FakeOpusEncoder()
        val segments = CopyOnWriteArrayList<SegmentReadyEvent>()

        val engine = SileroOpusAudioEngine(
            inputSourceFactory = { input },
            vadEngineFactory = { vad },
            opusEncoderFactory = { opus },
        )

        engine.startCapture(
            lectureId = "lec-trailing-vadfill",
            outputDir = tempFolder.newFolder("trailing_vadfill"),
            onSegmentReady = { segments.add(it) },
            onTelemetry = {},
            onSilencedChanged = {},
        )

        val deadline = System.currentTimeMillis() + 5000L
        while (synchronized(blocks) { blocks.isNotEmpty() } && System.currentTimeMillis() < deadline) {
            Thread.sleep(5)
        }
        Thread.sleep(30)

        val summary = engine.stopCapture()
        assertEquals(1, segments.size, "Expected trailing vadFill flush to push segment >= 1500 ms and emit")
        assertTrue(segments.single().endMs <= summary.totalDurationMs)
    }

    @Test
    fun pauseParksWorkerWithoutBusySpinAndWakesImmediatelyOnResumeAndStop(): Unit = runBlocking {
        val blocks = ArrayDeque<ShortArray>().apply {
            repeat(8) { addLast(sineSamples(320, freqHz = 350.0, amplitude = 4000.0)) }
        }
        val input = ScriptedAudioInputSource(blocks)
        val vad = ScriptedVadEngine { 0.1f }
        val opus = FakeOpusEncoder()

        val engine = SileroOpusAudioEngine(
            inputSourceFactory = { input },
            vadEngineFactory = { vad },
            opusEncoderFactory = { opus },
        )

        engine.startCapture(
            lectureId = "lec-pause-park",
            outputDir = tempFolder.newFolder("pause_park"),
            onSegmentReady = {},
            onTelemetry = {},
            onSilencedChanged = {},
        )
        var stopped = false
        try {
            val consumeDeadline = System.currentTimeMillis() + 3_000L
            while (synchronized(blocks) { blocks.isNotEmpty() } && System.currentTimeMillis() < consumeDeadline) {
                Thread.sleep(5)
            }
            val framesBeforePause = opus.encodedFrames
            assertTrue(framesBeforePause >= 8, "Expected initial frames encoded before pause, got $framesBeforePause")

            input.setPaused(true)
            engine.pauseCapture()

            val workerParkedFirst = waitForAudioWorkerState(Thread.State.WAITING, timeoutMs = 500L)
            assertTrue(
                workerParkedFirst,
                "Paused worker thread must park in Thread.State.WAITING (Condition.await), not busy-spin in TIMED_WAITING",
            )

            // Resume and verify immediate sample processing
            repeat(6) {
                synchronized(blocks) { blocks.addLast(sineSamples(320, freqHz = 350.0, amplitude = 4000.0)) }
            }
            input.setPaused(false)
            engine.resumeCapture()

            val resumeDeadline = System.currentTimeMillis() + 1_000L
            while (opus.encodedFrames < framesBeforePause + 6 && System.currentTimeMillis() < resumeDeadline) {
                Thread.sleep(5)
            }
            assertTrue(
                opus.encodedFrames >= framesBeforePause + 6,
                "Expected resumed worker to encode new frames promptly (${opus.encodedFrames} vs ${framesBeforePause + 6})",
            )

            // Pause a second time, confirm WAITING again, then stopCapture() directly while paused within 500 ms
            input.setPaused(true)
            engine.pauseCapture()
            val workerParkedSecond = waitForAudioWorkerState(Thread.State.WAITING, timeoutMs = 500L)
            assertTrue(workerParkedSecond, "Worker thread must park in Thread.State.WAITING on second pause")

            val summary = withTimeout(500L) {
                engine.stopCapture()
            }
            stopped = true
            assertEquals("lec-pause-park", summary.lectureId)
        } finally {
            if (!stopped) {
                runCatching { engine.stopCapture() }
            }
        }
    }

    private fun waitForAudioWorkerState(target: Thread.State, timeoutMs: Long): Boolean {
        val deadline = System.currentTimeMillis() + timeoutMs
        while (System.currentTimeMillis() < deadline) {
            val worker = Thread.getAllStackTraces().keys.firstOrNull {
                it.name == "VoiceNote-AudioCapture" && it.isAlive
            }
            if (worker != null && worker.state == target) {
                return true
            }
            Thread.sleep(5)
        }
        return false
    }
}
