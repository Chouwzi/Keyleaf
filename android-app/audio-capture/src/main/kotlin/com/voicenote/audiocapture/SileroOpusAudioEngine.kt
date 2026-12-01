package com.voicenote.audiocapture

import android.content.Context
import android.os.Process
import com.voicenote.audiocapture.audio.AndroidMicSource
import com.voicenote.audiocapture.audio.AudioInputSource
import com.voicenote.audiocapture.dsp.ButterworthHighPassFilter
import com.voicenote.audiocapture.dsp.RmsNormalizer
import com.voicenote.audiocapture.ogg.DualSinkOpusRecorder
import com.voicenote.audiocapture.opus.JniOpusFrameEncoder
import com.voicenote.audiocapture.opus.OpusFrameEncoder
import com.voicenote.audiocapture.vad.OnnxSileroVadEngine
import com.voicenote.audiocapture.vad.VadProbabilityEngine
import com.voicenote.audiocapture.vad.VadSegment
import com.voicenote.audiocapture.vad.VadSegmenter
import com.voicenote.core.model.AudioTelemetry
import com.voicenote.core.model.CaptureState
import com.voicenote.core.model.MasterAudioSummary
import com.voicenote.core.model.SegmentReadyEvent
import com.voicenote.core.port.LectureAudioEngine
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import java.io.File
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicLong
import java.util.concurrent.atomic.AtomicReference

/**
 * Autonomous lecture audio capture engine implementing [LectureAudioEngine]:
 * - 16 kHz Mono PCM capture ([AudioInputSource])
 * - 80 Hz 2nd-order Butterworth HPF -> Silero VAD v5 (`[1, 576]`) + [VadSegmenter]
 * - HPF -> Slow-release RMS Normalizer (`-18 dBFS`, `+15 dB` cap, `-1 dBFS` soft limiter)
 * - Single-pass JNI libopus (`22 kbps` VBR, 20 ms) -> Dual-sink RFC 7845 Ogg muxer
 *   (`lecture_master.ogg` with 1.0 s fsync + atomic `chunk_<seq>.ogg` segments).
 */
class SileroOpusAudioEngine(
    private val inputSourceFactory: () -> AudioInputSource,
    private val vadEngineFactory: () -> VadProbabilityEngine,
    private val opusEncoderFactory: () -> OpusFrameEncoder,
    private val telemetryIntervalMs: Long = DEFAULT_TELEMETRY_INTERVAL_MS,
) : LectureAudioEngine {

    constructor(context: Context) : this(
        inputSourceFactory = { AndroidMicSource(context.applicationContext) },
        vadEngineFactory = { OnnxSileroVadEngine.fromAssets(context.applicationContext) },
        opusEncoderFactory = { JniOpusFrameEncoder() },
    )

    private val lifecycleMutex = Mutex()
    private val captureState = AtomicReference(CaptureState.IDLE)
    private val running = AtomicBoolean(false)
    private val paused = AtomicBoolean(false)
    private val isSilenced = AtomicBoolean(false)
    private val nextSegmentSeq = AtomicLong(0L)

    @Volatile private var activeSession: CaptureSession? = null

    private inner class CaptureSession(
        val lectureId: String,
        val outputDir: File,
        val onSegmentReady: (SegmentReadyEvent) -> Unit,
        val onTelemetry: (AudioTelemetry) -> Unit,
        val onSilencedChanged: (Boolean) -> Unit,
    ) {
        val inputSource: AudioInputSource = inputSourceFactory()
        val vadEngine: VadProbabilityEngine = vadEngineFactory()
        val opusEncoder: OpusFrameEncoder = opusEncoderFactory()
        val recorder: DualSinkOpusRecorder = DualSinkOpusRecorder(outputDir, opusEncoder)
        val hpf = ButterworthHighPassFilter()
        val normalizer = RmsNormalizer(sampleRateHz = inputSource.sampleRateHz)
        val segmenter = VadSegmenter()

        @Volatile var pendingPauseAck: CompletableDeferred<Unit>? = null
        val stopSummary = CompletableDeferred<MasterAudioSummary>()
        var workerThread: Thread? = null

        var totalSamplesProcessed: Long = 0L
        var lastRmsDb: Float = -120f
        var lastTelemetryAtMs: Long = 0L

        fun start() {
            nextSegmentSeq.set(0L)
            isSilenced.set(false)
            paused.set(false)
            running.set(true)
            captureState.set(CaptureState.RECORDING)

            inputSource.start { silenced ->
                isSilenced.set(silenced)
                onSilencedChanged(silenced)
                emitTelemetry(force = true)
            }

            workerThread = Thread(::runLoop, "VoiceNote-AudioCapture").apply {
                priority = Thread.MAX_PRIORITY
                start()
            }
        }

        private fun runLoop() {
            runCatching { Process.setThreadPriority(Process.THREAD_PRIORITY_AUDIO) }

            val readBuffer = ShortArray(VAD_FRAME_SAMPLES)
            val floatBuf = FloatArray(VAD_FRAME_SAMPLES)
            val hpfBuf = FloatArray(VAD_FRAME_SAMPLES)

            val vadFrame = FloatArray(VAD_FRAME_SAMPLES)
            var vadFill = 0

            val opusFrameSize = opusEncoder.frameSizeSamples
            val opusFrame = ShortArray(opusFrameSize)
            var opusFill = 0

            try {
                while (running.get()) {
                    if (paused.get()) {
                        pendingPauseAck?.let { ack ->
                            if (vadFill > 0) {
                                vadFrame.fill(0f, vadFill, VAD_FRAME_SAMPLES)
                                val prob = vadEngine.probability(vadFrame)
                                val rmsLinear = RmsNormalizer.computeRmsLinear(vadFrame, VAD_FRAME_SAMPLES)
                                flushVadSegment(segmenter.processFrame(prob, rmsLinear))
                                vadFill = 0
                            }
                            flushVadSegment(segmenter.flush())
                            recorder.syncNow()
                            hpf.reset()
                            vadEngine.reset()
                            pendingPauseAck = null
                            emitTelemetry(force = true)
                            ack.complete(Unit)
                        }
                        Thread.sleep(10L)
                        continue
                    }

                    val readCount = inputSource.read(readBuffer, 0, readBuffer.size)
                    if (readCount < 0) {
                        break
                    }
                    if (readCount == 0) {
                        continue
                    }

                    ButterworthHighPassFilter.pcm16ToNormalizedFloat(
                        pcm = readBuffer,
                        count = readCount,
                        offset = 0,
                        out = floatBuf,
                    )
                    hpf.process(floatBuf, count = readCount, output = hpfBuf)
                    lastRmsDb = RmsNormalizer.computeRmsDbfs(hpfBuf, readCount)
                    val normPcm = normalizer.processToPcm16(hpfBuf, count = readCount)

                    var offset = 0
                    while (offset < readCount) {
                        // Feed VAD 512-sample frames
                        val vadTake = minOf(VAD_FRAME_SAMPLES - vadFill, readCount - offset)
                        hpfBuf.copyInto(vadFrame, vadFill, offset, offset + vadTake)
                        vadFill += vadTake

                        // Feed Opus 320-sample frames
                        var opusOffset = offset
                        val opusLimit = offset + vadTake
                        while (opusOffset < opusLimit) {
                            val opusTake = minOf(opusFrameSize - opusFill, opusLimit - opusOffset)
                            normPcm.copyInto(opusFrame, opusFill, opusOffset, opusOffset + opusTake)
                            opusFill += opusTake
                            opusOffset += opusTake
                            if (opusFill == opusFrameSize) {
                                recorder.writePcmFrame(opusFrame, 0)
                                opusFill = 0
                            }
                        }

                        if (vadFill == VAD_FRAME_SAMPLES) {
                            val prob = vadEngine.probability(vadFrame)
                            val rmsLinear = RmsNormalizer.computeRmsLinear(vadFrame, VAD_FRAME_SAMPLES)
                            val segment = segmenter.processFrame(prob, rmsLinear)
                            flushVadSegment(segment)
                            vadFill = 0
                        }

                        offset += vadTake
                    }

                    totalSamplesProcessed += readCount.toLong()
                    emitTelemetry(force = false)
                }

                // Flush remaining partial Opus frame (zero-padded) so trailing speech is never truncated
                if (opusFill > 0) {
                    opusFrame.fill(0, opusFill, opusFrameSize)
                    recorder.writePcmFrame(opusFrame, 0)
                    opusFill = 0
                }
                flushVadSegment(segmenter.flush())

                val summary = recorder.close(
                    lectureId = lectureId,
                    segmentsEmitted = nextSegmentSeq.get(),
                )
                captureState.set(CaptureState.IDLE)
                emitTelemetry(force = true)
                stopSummary.complete(summary)
            } catch (t: Throwable) {
                runCatching { recorder.close(lectureId, nextSegmentSeq.get()) }
                captureState.set(CaptureState.IDLE)
                stopSummary.completeExceptionally(t)
            } finally {
                runCatching { vadEngine.close() }
                runCatching { inputSource.close() }
            }
        }

        private fun flushVadSegment(segment: VadSegment?) {
            if (segment == null) return
            val seq = nextSegmentSeq.getAndIncrement()
            val chunkFile = recorder.writeChunk(
                seq = seq,
                startSample = segment.startSample,
                endSample = segment.endSample,
            )
            val startMs = (segment.startSample / SAMPLES_PER_MS).coerceAtLeast(0L)
            val endMs = (segment.endSample / SAMPLES_PER_MS).coerceAtLeast(startMs)
            onSegmentReady(
                SegmentReadyEvent(
                    lectureId = lectureId,
                    seq = seq,
                    filePath = chunkFile.absolutePath,
                    startMs = startMs,
                    endMs = endMs,
                    overlapMs = segment.overlapMs,
                    byteSize = chunkFile.length(),
                    isSilenceFlush = segment.isSilenceFlush,
                ),
            )
        }

        private fun emitTelemetry(force: Boolean) {
            val now = System.currentTimeMillis()
            if (!force && (now - lastTelemetryAtMs) < telemetryIntervalMs) {
                return
            }
            lastTelemetryAtMs = now
            onTelemetry(
                AudioTelemetry(
                    lectureId = lectureId,
                    captureState = captureState.get(),
                    elapsedMs = (totalSamplesProcessed / SAMPLES_PER_MS).coerceAtLeast(0L),
                    rmsDb = lastRmsDb,
                    isSpeechActive = segmenter.isSpeechActive,
                    isSilenced = isSilenced.get(),
                ),
            )
        }
    }

    override fun startCapture(
        lectureId: String,
        outputDir: File,
        onSegmentReady: (SegmentReadyEvent) -> Unit,
        onTelemetry: (AudioTelemetry) -> Unit,
        onSilencedChanged: (Boolean) -> Unit,
    ) {
        require(lectureId.isNotBlank()) { "lectureId must not be blank" }
        check(captureState.get() == CaptureState.IDLE && activeSession == null) {
            "Capture already active (${captureState.get()})"
        }
        val session = CaptureSession(
            lectureId = lectureId,
            outputDir = outputDir,
            onSegmentReady = onSegmentReady,
            onTelemetry = onTelemetry,
            onSilencedChanged = onSilencedChanged,
        )
        activeSession = session
        session.start()
    }

    override suspend fun pauseCapture() {
        lifecycleMutex.withLock {
            val session = activeSession ?: return
            if (captureState.get() != CaptureState.RECORDING) return
            val ack = CompletableDeferred<Unit>()
            session.pendingPauseAck = ack
            captureState.set(CaptureState.PAUSED)
            paused.set(true)
            session.inputSource.pause()
            ack.await()
        }
    }

    override suspend fun resumeCapture() {
        lifecycleMutex.withLock {
            val session = activeSession ?: return
            if (captureState.get() != CaptureState.PAUSED) return
            captureState.set(CaptureState.RECORDING)
            session.inputSource.resume()
            paused.set(false)
        }
    }

    override suspend fun stopCapture(): MasterAudioSummary {
        return lifecycleMutex.withLock {
            val session = activeSession
                ?: error("stopCapture() called while no capture session is active")
            try {
                paused.set(false)
                session.pendingPauseAck?.complete(Unit)
                session.pendingPauseAck = null
                running.set(false)
                session.inputSource.stop()
                val summary = session.stopSummary.await()
                session.workerThread?.join(2000L)
                summary
            } finally {
                activeSession = null
                captureState.set(CaptureState.IDLE)
            }
        }
    }

    companion object {
        const val VAD_FRAME_SAMPLES: Int = 512
        const val SAMPLES_PER_MS: Long = 16L
        const val DEFAULT_TELEMETRY_INTERVAL_MS: Long = 100L
    }
}
