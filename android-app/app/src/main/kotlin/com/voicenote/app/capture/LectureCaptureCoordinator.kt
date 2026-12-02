package com.voicenote.app.capture

import com.voicenote.aipipeline.LecturePatchPipeline
import com.voicenote.app.bridge.CaptureController
import com.voicenote.app.worker.OutboxDrainScheduler
import com.voicenote.core.model.AudioStatusPayload
import com.voicenote.core.model.AudioTelemetry
import com.voicenote.core.model.BlockStatus
import com.voicenote.core.model.CaptureState
import com.voicenote.core.model.Lecture
import com.voicenote.core.model.LectureStatus
import com.voicenote.core.model.SegmentReadyEvent
import com.voicenote.core.port.LectureAudioEngine
import com.voicenote.core.port.NotebookRepository
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import java.io.File
import java.util.UUID
import java.util.concurrent.atomic.AtomicBoolean

interface CaptureServiceHook {
    fun startForegroundCapture(courseName: String)
    fun stopForegroundCapture()
}

class LectureCaptureCoordinator(
    private val repository: NotebookRepository,
    private val audioEngine: LectureAudioEngine,
    private val pipeline: LecturePatchPipeline,
    private val lecturesRootDir: File,
    private val outboxDrainScheduler: OutboxDrainScheduler,
    private val serviceHook: CaptureServiceHook,
    private val appScope: CoroutineScope,
    private val ioDispatcher: CoroutineDispatcher = Dispatchers.IO,
    private val clock: () -> Long = { System.currentTimeMillis() },
    private val folderIdGenerator: () -> String = { UUID.randomUUID().toString() },
) : CaptureController {

    private sealed interface EnqueueCommand {
        data class Segment(val event: SegmentReadyEvent) : EnqueueCommand
        data class Barrier(val ack: CompletableDeferred<Unit>) : EnqueueCommand
    }

    private class ActiveCaptureSession(
        val lectureId: String,
        val enqueueChannel: Channel<EnqueueCommand>,
        val liveDrainChannel: Channel<Unit>,
        val enqueueJob: Job,
        val drainJob: Job,
        val stopRequested: AtomicBoolean,
    ) {
        @Volatile
        var silenceStartMs: Long? = null

        @Volatile
        var lastSegmentWasSilenceFlush: Boolean = false

        @Volatile
        var consolidationInFlight: Boolean = false

        @Volatile
        var consolidationSucceededInSilence: Boolean = false

        @Volatile
        var lastConsolidationAttemptMs: Long? = null
    }

    private val lifecycleMutex = Mutex()
    private val _audioStatusFlow = MutableStateFlow(idleStatus())
    override val audioStatusFlow: StateFlow<AudioStatusPayload> = _audioStatusFlow.asStateFlow()

    @Volatile
    private var activeSession: ActiveCaptureSession? = null

    override fun activeLectureId(): String? = activeSession?.lectureId

    override fun isActivelyCapturing(lectureId: String): Boolean =
        activeSession?.lectureId == lectureId

    override suspend fun startLecture(courseId: String, title: String?): Lecture =
        lifecycleMutex.withLock {
            check(activeSession == null) { "Capture already in progress" }

            val courseName = withContext(ioDispatcher) {
                repository.listCourses().firstOrNull { it.id == courseId }?.title.orEmpty()
            }
            val lecture = withContext(ioDispatcher) {
                val existingCount = repository.listLectures(courseId).size
                val resolvedTitle = title?.trim()?.takeIf { it.isNotBlank() }
                    ?: "Lecture ${existingCount + 1}"
                val outputDir = File(lecturesRootDir, folderIdGenerator()).apply { mkdirs() }
                val masterPath = File(outputDir, MASTER_FILE_NAME).absolutePath
                repository.createLecture(
                    courseId = courseId,
                    title = resolvedTitle,
                    audioPath = masterPath,
                )
            }

            val enqueueChannel = Channel<EnqueueCommand>(Channel.UNLIMITED)
            val liveDrainChannel = Channel<Unit>(Channel.CONFLATED)
            val stopRequested = AtomicBoolean(false)

            val drainJob = appScope.launch(ioDispatcher) {
                for (signal in liveDrainChannel) {
                    if (stopRequested.get()) break
                    runCatching {
                        pipeline.drainOutboxOnce(lecture.id)
                    }.onFailure { t ->
                        if (t is CancellationException) throw t
                        t.printStackTrace()
                    }
                    refreshPendingCount(lecture.id)
                }
            }

            val enqueueJob = appScope.launch(ioDispatcher) {
                for (cmd in enqueueChannel) {
                    when (cmd) {
                        is EnqueueCommand.Segment -> {
                            val e = cmd.event
                            runCatching {
                                repository.enqueueAudioChunk(
                                    lectureId = e.lectureId,
                                    seq = e.seq,
                                    filePath = e.filePath,
                                    startMs = e.startMs,
                                    endMs = e.endMs,
                                    overlapMs = e.overlapMs,
                                )
                            }.onFailure { t ->
                                if (t is CancellationException) throw t
                                t.printStackTrace()
                            }
                            refreshPendingCount(lecture.id)
                            if (!stopRequested.get()) {
                                liveDrainChannel.trySend(Unit)
                            }
                        }
                        is EnqueueCommand.Barrier -> {
                            cmd.ack.complete(Unit)
                        }
                    }
                }
            }

            val session = ActiveCaptureSession(
                lectureId = lecture.id,
                enqueueChannel = enqueueChannel,
                liveDrainChannel = liveDrainChannel,
                enqueueJob = enqueueJob,
                drainJob = drainJob,
                stopRequested = stopRequested,
            )
            activeSession = session
            _audioStatusFlow.update {
                AudioStatusPayload(
                    lectureId = lecture.id,
                    captureState = CaptureState.RECORDING,
                    elapsedMs = 0L,
                    rmsDb = -60f,
                    pendingChunks = 0,
                    isSilenced = false,
                )
            }

            serviceHook.startForegroundCapture(courseName)
            try {
                val outputDir = File(lecture.audioPath).parentFile ?: lecturesRootDir
                withContext(ioDispatcher) {
                    audioEngine.startCapture(
                        lectureId = lecture.id,
                        outputDir = outputDir,
                        onSegmentReady = { event -> handleSegmentReady(session, event) },
                        onTelemetry = { telemetry -> handleTelemetry(session, telemetry) },
                        onSilencedChanged = { silenced -> handleSilencedChanged(session, silenced) },
                    )
                }
            } catch (ce: CancellationException) {
                cleanupFailedStart(session, lecture.id)
                throw ce
            } catch (t: Throwable) {
                cleanupFailedStart(session, lecture.id)
                throw t
            }

            lecture
        }

    override suspend fun pauseLecture(lectureId: String) {
        lifecycleMutex.withLock {
            val session = activeSession ?: return
            if (session.lectureId != lectureId) return
            withContext(ioDispatcher) {
                audioEngine.pauseCapture()
                repository.updateLectureStatus(
                    lectureId = lectureId,
                    status = LectureStatus.PAUSED,
                    durationMs = _audioStatusFlow.value.elapsedMs,
                )
            }
            resetSilenceTracking(session)
            _audioStatusFlow.update { current ->
                current.copy(
                    captureState = CaptureState.PAUSED,
                    rmsDb = -60f,
                )
            }
        }
    }

    override suspend fun resumeLecture(lectureId: String) {
        lifecycleMutex.withLock {
            val session = activeSession ?: return
            if (session.lectureId != lectureId) return
            withContext(ioDispatcher) {
                audioEngine.resumeCapture()
                repository.updateLectureStatus(
                    lectureId = lectureId,
                    status = LectureStatus.RECORDING,
                    durationMs = _audioStatusFlow.value.elapsedMs,
                )
            }
            resetSilenceTracking(session)
            _audioStatusFlow.update { current ->
                current.copy(
                    captureState = CaptureState.RECORDING,
                    isSilenced = false,
                )
            }
        }
    }

    override suspend fun stopLecture(lectureId: String) {
        lifecycleMutex.withLock {
            val session = activeSession ?: return
            if (session.lectureId != lectureId) return

            var totalDurationMs = _audioStatusFlow.value.elapsedMs
            var stopFailure: Throwable? = null
            try {
                val summary = withContext(ioDispatcher) {
                    audioEngine.stopCapture()
                }
                totalDurationMs = summary.totalDurationMs
            } catch (t: Throwable) {
                stopFailure = t
            } finally {
                withContext(NonCancellable) {
                    session.stopRequested.set(true)
                    val barrier = CompletableDeferred<Unit>()
                    val barrierSent = session.enqueueChannel.trySend(EnqueueCommand.Barrier(barrier)).isSuccess
                    if (barrierSent && session.enqueueJob.isActive) {
                        withTimeoutOrNull(ENQUEUE_BARRIER_TIMEOUT_MS) { barrier.await() }
                    }

                    session.enqueueChannel.close()
                    session.liveDrainChannel.close()
                    if (withTimeoutOrNull(ENQUEUE_BARRIER_TIMEOUT_MS) { session.enqueueJob.join() } == null) {
                        session.enqueueJob.cancelAndJoin()
                    }
                    if (withTimeoutOrNull(DRAIN_JOIN_TIMEOUT_MS) { session.drainJob.join() } == null) {
                        session.drainJob.cancelAndJoin()
                    }

                    val needsBackgroundDrain = runCatching {
                        withContext(ioDispatcher) {
                            repository.updateLectureStatus(
                                lectureId = lectureId,
                                status = LectureStatus.COMPLETED,
                                durationMs = totalDurationMs,
                            )
                            val snapshot = repository.getLectureSnapshot(lectureId)
                            snapshot.pendingOutboxCount > 0 ||
                                snapshot.blocks.any { it.status == BlockStatus.DRAFT }
                        }
                    }.getOrDefault(true)

                    activeSession = null
                    _audioStatusFlow.update { idleStatus() }
                    serviceHook.stopForegroundCapture()

                    if (needsBackgroundDrain) {
                        outboxDrainScheduler.enqueueDrain()
                    }
                    appScope.launch(ioDispatcher) {
                        val finalized = runCatching { pipeline.finalizeLecture(lectureId) }.isSuccess
                        val remaining = runCatching {
                            val snapshot = repository.getLectureSnapshot(lectureId)
                            snapshot.pendingOutboxCount > 0 ||
                                snapshot.blocks.any { it.status == BlockStatus.DRAFT }
                        }.getOrElse { t ->
                            if (t is CancellationException) throw t
                            t !is NoSuchElementException && t !is IllegalArgumentException
                        }
                        if (!finalized || remaining) {
                            outboxDrainScheduler.enqueueDrain()
                        }
                    }
                }
            }

            if (stopFailure != null) {
                throw stopFailure
            }
        }
    }

    private fun handleSegmentReady(session: ActiveCaptureSession, event: SegmentReadyEvent) {
        if (activeSession !== session) return
        session.lastSegmentWasSilenceFlush = event.isSilenceFlush
        session.enqueueChannel.trySend(EnqueueCommand.Segment(event))
    }

    private fun handleTelemetry(session: ActiveCaptureSession, telemetry: AudioTelemetry) {
        if (activeSession !== session || telemetry.lectureId != session.lectureId) return
        var effectiveState = telemetry.captureState
        _audioStatusFlow.update { current ->
            val nextState = if (telemetry.captureState == CaptureState.IDLE && activeSession === session) {
                current.captureState
            } else {
                telemetry.captureState
            }
            effectiveState = nextState
            current.copy(
                lectureId = session.lectureId,
                captureState = nextState,
                elapsedMs = telemetry.elapsedMs.coerceAtLeast(0L),
                rmsDb = if (telemetry.rmsDb.isFinite()) telemetry.rmsDb else current.rmsDb,
                isSilenced = telemetry.isSilenced,
            )
        }

        if (effectiveState == CaptureState.RECORDING && !telemetry.isSilenced && !telemetry.isSpeechActive) {
            val nowMs = clock()
            val startedAt = session.silenceStartMs ?: run {
                val seed = if (session.lastSegmentWasSilenceFlush) SILENCE_FLUSH_SEED_MS else 0L
                (nowMs - seed).also { session.silenceStartMs = it }
            }
            val silenceMs = (nowMs - startedAt).coerceAtLeast(0L)
            val lastAttempt = session.lastConsolidationAttemptMs
            val cooldownElapsed = lastAttempt == null ||
                (nowMs - lastAttempt) >= SILENCE_CONSOLIDATION_RETRY_COOLDOWN_MS
            if (
                !session.consolidationInFlight &&
                !session.consolidationSucceededInSilence &&
                cooldownElapsed &&
                silenceMs >= LecturePatchPipeline.IDLE_CONSOLIDATION_SILENCE_MS
            ) {
                session.consolidationInFlight = true
                session.lastConsolidationAttemptMs = nowMs
                appScope.launch(ioDispatcher) {
                    try {
                        val result = pipeline.onSilenceDetected(session.lectureId, silenceMs)
                        if (result.committed) {
                            session.consolidationSucceededInSilence = true
                        }
                    } catch (ce: CancellationException) {
                        throw ce
                    } catch (_: Throwable) {
                        // Retry after cooldown while continued silence persists
                    } finally {
                        session.consolidationInFlight = false
                    }
                }
            }
        } else {
            resetSilenceTracking(session)
        }
    }

    private fun handleSilencedChanged(session: ActiveCaptureSession, silenced: Boolean) {
        if (activeSession !== session) return
        if (silenced) {
            resetSilenceTracking(session)
        }
        _audioStatusFlow.update { current ->
            if (current.lectureId == session.lectureId) {
                current.copy(isSilenced = silenced)
            } else {
                current
            }
        }
    }

    private suspend fun refreshPendingCount(lectureId: String) {
        val pendingCount = runCatching { repository.listPendingChunks(lectureId).size }.getOrNull() ?: return
        val session = activeSession ?: return
        if (session.lectureId != lectureId) return
        _audioStatusFlow.update { current ->
            if (current.lectureId == lectureId && current.pendingChunks != pendingCount) {
                current.copy(pendingChunks = pendingCount)
            } else {
                current
            }
        }
    }

    private fun resetSilenceTracking(session: ActiveCaptureSession) {
        session.silenceStartMs = null
        session.lastSegmentWasSilenceFlush = false
        session.consolidationInFlight = false
        session.consolidationSucceededInSilence = false
        session.lastConsolidationAttemptMs = null
    }

    private suspend fun cleanupFailedStart(session: ActiveCaptureSession, lectureId: String) {
        session.stopRequested.set(true)
        session.enqueueChannel.close()
        session.liveDrainChannel.close()
        session.enqueueJob.cancel()
        session.drainJob.cancel()
        activeSession = null
        _audioStatusFlow.update { idleStatus() }
        serviceHook.stopForegroundCapture()
        withContext(ioDispatcher) {
            runCatching { repository.updateLectureStatus(lectureId, LectureStatus.COMPLETED, 0L) }
        }
    }

    companion object {
        private const val MASTER_FILE_NAME = "lecture_master.ogg"
        private const val SILENCE_FLUSH_SEED_MS = 2_500L
        private const val ENQUEUE_BARRIER_TIMEOUT_MS = 3_000L
        private const val DRAIN_JOIN_TIMEOUT_MS = 10_000L
        private const val SILENCE_CONSOLIDATION_RETRY_COOLDOWN_MS = 10_000L

        private fun idleStatus(): AudioStatusPayload = AudioStatusPayload(
            lectureId = null,
            captureState = CaptureState.IDLE,
            elapsedMs = 0L,
            rmsDb = -60f,
            pendingChunks = 0,
            isSilenced = false,
        )
    }
}
