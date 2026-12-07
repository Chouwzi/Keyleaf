package com.keyleaf.audiocapture

import android.content.Context
import android.os.Process
import com.keyleaf.audiocapture.audio.AndroidMicSource
import com.keyleaf.audiocapture.audio.AudioInputSource
import com.keyleaf.audiocapture.dsp.ButterworthHighPassFilter
import com.keyleaf.audiocapture.dsp.RmsNormalizer
import com.keyleaf.audiocapture.ogg.DualSinkOpusRecorder
import com.keyleaf.audiocapture.opus.JniOpusFrameEncoder
import com.keyleaf.audiocapture.opus.OpusFrameEncoder
import com.keyleaf.audiocapture.vad.OnnxSileroVadEngine
import com.keyleaf.audiocapture.vad.VadProbabilityEngine
import com.keyleaf.audiocapture.vad.VadSegment
import com.keyleaf.audiocapture.vad.VadSegmenter
import com.keyleaf.core.model.AudioTelemetry
import com.keyleaf.core.model.CaptureState
import com.keyleaf.core.model.MasterAudioSummary
import com.keyleaf.core.model.SegmentReadyEvent
import com.keyleaf.core.port.LectureAudioEngine
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import java.io.File
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicLong
import java.util.concurrent.atomic.AtomicReference
import java.util.concurrent.locks.ReentrantLock
import kotlin.concurrent.withLock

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

    constructor(
        context: Context,
        preferredSourceIdProvider: () -> String? = { com.keyleaf.audiocapture.audio.AudioInputDeviceSelector.DEFAULT_SOURCE_ID },
    ) : this(
        inputSourceFactory = { AndroidMicSource(context.applicationContext, preferredSourceIdProvider = preferredSourceIdProvider) },
        vadEngineFactory = { OnnxSileroVadEngine.fromAssets(context.applicationContext) },
        opusEncoderFactory = { JniOpusFrameEncoder() },
    )

    private val lifecycleMutex = Mutex()
    private val pauseLock = ReentrantLock()
    private val pauseCondition = pauseLock.newCondition()
    private val captureState = AtomicReference(CaptureState.IDLE)
    private val running = AtomicBoolean(false)
    private val paused = AtomicBoolean(false)
    private val isSilenced = AtomicBoolean(false)
    private val nextSegmentSeq = AtomicLong(0L)

    @Volatile private var activeSession: CaptureSession? = null

    private inner class CaptureSession(
        val lectureId: String,
        val inputSource: AudioInputSource,
        val vadEngine: VadProbabilityEngine,
        val opusEncoder: OpusFrameEncoder,
        val recorder: DualSinkOpusRecorder,
        val onSegmentReady: (SegmentReadyEvent) -> Unit,
        val onTelemetry: (AudioTelemetry) -> Unit,
        val onSilencedChanged: (Boolean) -> Unit,
    ) {
        val hpf = ButterworthHighPassFilter()
        val normalizer = RmsNormalizer(sampleRateHz = inputSource.sampleRateHz)
        val segmenter = VadSegmenter()
        val pendingSegments = ArrayDeque<VadSegment>()

        val pendingPauseAck = AtomicReference<CompletableDeferred<Unit>?>(null)
        val stopSummary = CompletableDeferred<MasterAudioSummary>()
        var workerThread: Thread? = null

        var totalSamplesProcessed: Long = 0L
        var lastRmsDb: Float = -120f
        var lastTelemetryAtMs: Long = 0L

        fun start() {
            inputSource.start { silenced ->
                isSilenced.set(silenced)
                onSilencedChanged(silenced)
                emitTelemetry(force = true)
            }

            workerThread = Thread(::runLoop, "Keyleaf-AudioCapture").apply {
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
                        pendingPauseAck.getAndSet(null)?.let { ack ->
                            try {
                                // Keep vadFill & opusFill intact across pause/resume so both sample clocks stay 1:1 aligned
                                drainReadySegments(maxEndSample = recorder.encodedSamples)
                                enqueueOrFlushSegment(segmenter.flush(), maxEndSample = recorder.encodedSamples)
                                recorder.syncNow()
                                hpf.reset()
                                vadEngine.reset()
                                emitTelemetry(force = true)
                            } finally {
                                ack.complete(Unit)
                            }
                        }
                        pauseLock.withLock {
                            while (running.get() && paused.get() && pendingPauseAck.get() == null) {
                                try {
                                    pauseCondition.await()
                                } catch (_: InterruptedException) {
                                    if (!running.get()) break
                                }
                            }
                        }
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
                                drainReadySegments()
                            }
                        }

                        if (vadFill == VAD_FRAME_SAMPLES) {
                            val prob = vadEngine.probability(vadFrame)
                            val rmsLinear = RmsNormalizer.computeRmsLinear(vadFrame, VAD_FRAME_SAMPLES)
                            val segment = segmenter.processFrame(prob, rmsLinear)
                            enqueueOrFlushSegment(segment)
                            vadFill = 0
                        }

                        offset += vadTake
                    }

                    totalSamplesProcessed += readCount.toLong()
                    emitTelemetry(force = false)
                }

                // Flush remaining partial Opus frame (zero-padded) first so ringBuffer covers trailing samples
                if (opusFill > 0) {
                    opusFrame.fill(0, opusFill, opusFrameSize)
                    recorder.writePcmFrame(opusFrame, 0)
                    opusFill = 0
                }
                val masterEncodedSamples = recorder.encodedSamples
                drainReadySegments(maxEndSample = masterEncodedSamples)

                // Flush remaining partial VAD frame so trailing speech energy is evaluated before final segment flush
                if (vadFill > 0) {
                    vadFrame.fill(0f, vadFill, VAD_FRAME_SAMPLES)
                    val prob = vadEngine.probability(vadFrame)
                    val rmsLinear = RmsNormalizer.computeRmsLinear(vadFrame, VAD_FRAME_SAMPLES)
                    enqueueOrFlushSegment(
                        segmenter.processFrame(prob, rmsLinear),
                        maxEndSample = masterEncodedSamples,
                    )
                    vadFill = 0
                }
                enqueueOrFlushSegment(
                    segmenter.flush(),
                    maxEndSample = masterEncodedSamples,
                )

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
                running.set(false)
                captureState.set(CaptureState.IDLE)
                pendingPauseAck.getAndSet(null)?.complete(Unit)
                runCatching { vadEngine.close() }
                runCatching { inputSource.close() }
            }
        }

        private fun enqueueOrFlushSegment(segment: VadSegment?, maxEndSample: Long? = null) {
            if (segment == null) return
            if (maxEndSample != null) {
                val clampedEnd = minOf(segment.endSample, maxEndSample)
                if (clampedEnd > segment.startSample) {
                    emitChunk(segment.copy(endSample = clampedEnd))
                }
                return
            }
            if (segment.endSample <= recorder.encodedSamples) {
                emitChunk(segment)
            } else {
                pendingSegments.addLast(segment)
            }
        }

        private fun drainReadySegments(maxEndSample: Long? = null) {
            while (pendingSegments.isNotEmpty()) {
                val head = pendingSegments.first()
                if (maxEndSample == null && head.endSample > recorder.encodedSamples) {
                    break
                }
                pendingSegments.removeFirst()
                val clampedEnd = if (maxEndSample != null) minOf(head.endSample, maxEndSample) else head.endSample
                if (clampedEnd > head.startSample) {
                    emitChunk(head.copy(endSample = clampedEnd))
                }
            }
        }

        private fun emitChunk(segment: VadSegment) {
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
        check(lifecycleMutex.tryLock()) { "Capture lifecycle transition in progress" }
        try {
            check(captureState.get() == CaptureState.IDLE && activeSession == null) {
                "Capture already active (${captureState.get()})"
            }
            var inputSource: AudioInputSource? = null
            var vadEngine: VadProbabilityEngine? = null
            var opusEncoder: OpusFrameEncoder? = null
            var recorder: DualSinkOpusRecorder? = null
            try {
                inputSource = inputSourceFactory()
                vadEngine = vadEngineFactory()
                opusEncoder = opusEncoderFactory()
                recorder = DualSinkOpusRecorder(outputDir, opusEncoder)

                val session = CaptureSession(
                    lectureId = lectureId,
                    inputSource = inputSource,
                    vadEngine = vadEngine,
                    opusEncoder = opusEncoder,
                    recorder = recorder,
                    onSegmentReady = onSegmentReady,
                    onTelemetry = onTelemetry,
                    onSilencedChanged = onSilencedChanged,
                )
                nextSegmentSeq.set(0L)
                isSilenced.set(false)
                paused.set(false)
                running.set(true)
                activeSession = session
                captureState.set(CaptureState.RECORDING)
                session.start()
            } catch (t: Throwable) {
                running.set(false)
                paused.set(false)
                activeSession = null
                captureState.set(CaptureState.IDLE)
                if (recorder != null) {
                    runCatching { recorder.close(lectureId, 0L) }
                } else {
                    runCatching { opusEncoder?.close() }
                }
                runCatching { vadEngine?.close() }
                runCatching { inputSource?.close() }
                throw t
            }
        } finally {
            lifecycleMutex.unlock()
        }
    }

    override suspend fun pauseCapture() {
        lifecycleMutex.withLock {
            val session = activeSession ?: return
            val ack = CompletableDeferred<Unit>()
            session.pendingPauseAck.set(ack)
            if (!captureState.compareAndSet(CaptureState.RECORDING, CaptureState.PAUSED)) {
                session.pendingPauseAck.compareAndSet(ack, null)
                return
            }
            pauseLock.withLock {
                paused.set(true)
                pauseCondition.signalAll()
            }
            session.inputSource.pause()
            ack.await()
        }
    }

    override suspend fun resumeCapture() {
        lifecycleMutex.withLock {
            val session = activeSession ?: return
            if (!captureState.compareAndSet(CaptureState.PAUSED, CaptureState.RECORDING)) return
            session.inputSource.resume()
            pauseLock.withLock {
                paused.set(false)
                pauseCondition.signalAll()
            }
        }
    }

    override suspend fun stopCapture(): MasterAudioSummary {
        return lifecycleMutex.withLock {
            val session = activeSession
                ?: error("stopCapture() called while no capture session is active")
            try {
                pauseLock.withLock {
                    paused.set(false)
                    running.set(false)
                    pauseCondition.signalAll()
                }
                session.pendingPauseAck.getAndSet(null)?.complete(Unit)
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
