package com.keyleaf.app.bridge

import com.keyleaf.aipipeline.PipelineEvent
import com.keyleaf.core.model.AbnormalTerminationInfo
import com.keyleaf.core.model.BlockDelta
import com.keyleaf.core.model.CaptionSource
import com.keyleaf.core.model.CaptionTelemetryPayload
import com.keyleaf.core.model.CaptureProjection
import com.keyleaf.core.model.CaptureSourceOption
import com.keyleaf.core.model.CaptureTelemetryPayload
import com.keyleaf.core.model.CasCommitStatus
import com.keyleaf.core.model.DocumentProjection
import com.keyleaf.core.model.HostDomain
import com.keyleaf.core.model.HostErrorCode
import com.keyleaf.core.model.HostIntentOp
import com.keyleaf.core.model.HostLinkCodec
import com.keyleaf.core.model.HostLinkFrame
import com.keyleaf.core.model.IntentReplyFrame
import com.keyleaf.core.model.IntentRequestFrame
import com.keyleaf.core.model.NotebookDeltaPatch
import com.keyleaf.core.model.PlaybackTelemetryPayload
import com.keyleaf.core.model.StatePatchFrame
import com.keyleaf.core.model.StatePatchKind
import com.keyleaf.core.model.TelemetryFrame
import com.keyleaf.core.model.TelemetryKind
import com.keyleaf.core.model.toHostCaptureState
import com.keyleaf.core.port.AiCompletionPort
import com.keyleaf.core.port.LecturePlayer
import com.keyleaf.core.port.NotebookRepository
import com.keyleaf.core.port.SettingsRepository
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.drop
import kotlinx.coroutines.launch
import kotlinx.coroutines.yield
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicLong

internal interface HostBridgeEmitter {
    fun nextGeneration(domain: HostDomain): Long
    fun currentGeneration(domain: HostDomain): Long
    fun emitStatePatch(frame: StatePatchFrame)
    fun emitReply(reply: IntentReplyFrame)
    fun emitTelemetry(frame: TelemetryFrame)
    fun clearSentRevision(lectureId: String)
    suspend fun emitNotebookReset(): DocumentProjection
    suspend fun emitPlaybackReset()
    suspend fun emitAllDomainResets(): DocumentProjection
    fun emitNotebookBlockDeltaOrResync(lectureId: String, revision: Long, mutations: List<BlockDelta>)
}

class WebBridge(
    private val repository: NotebookRepository,
    private val settingsRepository: SettingsRepository,
    private val aiPort: AiCompletionPort,
    private val player: LecturePlayer,
    private val captureController: CaptureController,
    private val sessionStateStore: SessionStateStore,
    private val platformActions: PlatformActions,
    private val transport: BridgeTransport,
    private val pipelineEvents: Flow<PipelineEvent>,
    private val scope: CoroutineScope,
    private val ioDispatcher: CoroutineDispatcher = Dispatchers.IO,
    private val clock: () -> Long = { System.currentTimeMillis() },
    private val lastAbnormalTerminationFlow: StateFlow<AbnormalTerminationInfo?> = MutableStateFlow(null),
    private val captureSourcesProvider: () -> List<CaptureSourceOption> = {
        CaptureProjection.DEFAULT_ANDROID_CAPTURE_SOURCES
    },
    private val onSourceSelected: (String) -> Unit = {},
    private val summarizeSavedAudio: (suspend (String) -> Boolean)? = null,
) {
    private val observing = AtomicBoolean(false)
    private val actorLock = Any()
    private val sendOrderLock = Any()
    private val lastSentRevisionByLecture = mutableMapOf<String, Long>()
    private val generations: Map<HostDomain, AtomicLong> =
        HostDomain.entries.associateWith { AtomicLong(0L) }
    private val mutationQueue = Channel<suspend () -> Unit>(Channel.UNLIMITED)
    private var mutationActorJob: Job? = null
    private var observerJobs: List<Job> = emptyList()

    private val emitter: HostBridgeEmitter = object : HostBridgeEmitter {
        override fun nextGeneration(domain: HostDomain): Long =
            generations.getValue(domain).incrementAndGet()

        override fun currentGeneration(domain: HostDomain): Long =
            generations.getValue(domain).get()

        override fun emitStatePatch(frame: StatePatchFrame) {
            sendFrame(frame)
        }

        override fun emitReply(reply: IntentReplyFrame) {
            sendFrame(reply)
        }

        override fun emitTelemetry(frame: TelemetryFrame) {
            sendFrame(frame)
        }

        override fun clearSentRevision(lectureId: String) {
            synchronized(sendOrderLock) {
                lastSentRevisionByLecture.remove(lectureId)
            }
        }

        override suspend fun emitNotebookReset(): DocumentProjection =
            this@WebBridge.emitNotebookResetInternal()

        override suspend fun emitPlaybackReset() {
            playbackHandler.emitPlaybackReset()
        }

        override suspend fun emitAllDomainResets(): DocumentProjection {
            vaultHandler.emitVaultReset()
            captureHandler.emitCaptureReset()
            playbackHandler.emitPlaybackReset()
            val doc = emitNotebookResetInternal()
            if (captureController.audioStatusFlow.value.lectureId != null) {
                captureHandler.emitCurrentTelemetry()
            }
            if (player.progressFlow.value.lectureId != null) {
                playbackHandler.emitCurrentTelemetry()
            }
            return doc
        }

        override fun emitNotebookBlockDeltaOrResync(
            lectureId: String,
            revision: Long,
            mutations: List<BlockDelta>,
        ) {
            this@WebBridge.emitNotebookBlockDeltaOrResyncInternal(lectureId, revision, mutations)
        }
    }

    private val notebookHandler: NotebookHostHandler = NotebookHostHandler(
        repository = repository,
        settingsRepository = settingsRepository,
        player = player,
        captureController = captureController,
        sessionStateStore = sessionStateStore,
        platformActions = platformActions,
        emitter = emitter,
        ioDispatcher = ioDispatcher,
        clock = clock,
        summarizeSavedAudio = summarizeSavedAudio,
    )

    private val captureHandler: CaptureHostHandler = CaptureHostHandler(
        captureController = captureController,
        player = player,
        sessionStateStore = sessionStateStore,
        platformActions = platformActions,
        lastAbnormalTerminationProvider = { lastAbnormalTerminationFlow.value },
        emitter = emitter,
        captureSourcesProvider = captureSourcesProvider,
        onSourceSelected = onSourceSelected,
    )

    private val playbackHandler: PlaybackHostHandler = PlaybackHostHandler(
        repository = repository,
        player = player,
        sessionStateStore = sessionStateStore,
        platformActions = platformActions,
        emitter = emitter,
        ioDispatcher = ioDispatcher,
    )

    private val vaultHandler: VaultHostHandler = VaultHostHandler(
        settingsRepository = settingsRepository,
        aiPort = aiPort,
        sessionStateStore = sessionStateStore,
        platformActions = platformActions,
        emitter = emitter,
        ioDispatcher = ioDispatcher,
    )

    fun startObserving() {
        if (!observing.compareAndSet(false, true)) return
        observerJobs = listOf(
            scope.launch {
                var prevColdKey = captureColdKey(captureController.audioStatusFlow.value)
                captureController.audioStatusFlow.drop(1).collect { status ->
                    val telemetry = CaptureTelemetryPayload(
                        lectureId = status.lectureId,
                        captureState = status.captureState.toHostCaptureState(),
                        elapsedMs = status.elapsedMs,
                        rmsDb = status.rmsDb,
                        pendingChunks = status.pendingChunks,
                        isSilenced = status.isSilenced,
                    )
                    sendFrame(
                        TelemetryFrame(
                            kind = TelemetryKind.CAPTURE,
                            payload = HostLinkCodec.encodeObject(telemetry),
                        ),
                    )
                    val nextColdKey = captureColdKey(status)
                    if (nextColdKey != prevColdKey) {
                        prevColdKey = nextColdKey
                        enqueueMutation {
                            captureHandler.emitCaptureReset()
                        }
                    }
                }
            },
            scope.launch {
                var prevColdKey = playbackColdKey(player.progressFlow.value)
                player.progressFlow.drop(1).collect { progress ->
                    val telemetry = PlaybackTelemetryPayload(
                        lectureId = progress.lectureId,
                        positionMs = progress.positionMs,
                        durationMs = progress.durationMs,
                        isPlaying = progress.isPlaying,
                        speed = progress.speed,
                    )
                    sendFrame(
                        TelemetryFrame(
                            kind = TelemetryKind.PLAYBACK,
                            payload = HostLinkCodec.encodeObject(telemetry),
                        ),
                    )
                    val nextColdKey = playbackColdKey(progress)
                    if (nextColdKey != prevColdKey) {
                        prevColdKey = nextColdKey
                        enqueueMutation {
                            playbackHandler.emitPlaybackReset()
                        }
                    }
                }
            },
            scope.launch {
                pipelineEvents.collect { event ->
                    handlePipelineEvent(event)
                }
            },
            scope.launch {
                lastAbnormalTerminationFlow.drop(1).collect { info ->
                    if (info != null) {
                        enqueueMutation {
                            captureHandler.emitCaptureReset()
                        }
                    }
                }
            },
        )
    }

    fun stopObserving() {
        observing.set(false)
        observerJobs.forEach { it.cancel() }
        observerJobs = emptyList()
        synchronized(actorLock) {
            mutationActorJob?.cancel()
            mutationActorJob = null
        }
    }

    fun refreshPermissions() {
        enqueueMutation {
            captureHandler.emitCaptureReset()
        }
    }

    fun refreshCaptureSources() {
        enqueueMutation {
            captureHandler.emitCaptureReset()
        }
    }

    fun onFileExportCompleted(ok: Boolean) {
        notebookHandler.onFileExportCompleted(ok)
    }

    fun onRawMessage(rawJson: String) {
        val frame = try {
            HostLinkCodec.decodeAndValidate(rawJson)
        } catch (_: Throwable) {
            extractFallbackIntentId(rawJson)?.let { intentId ->
                sendFrame(
                    IntentReplyFrame.failure(
                        intentId = intentId,
                        code = HostErrorCode.VALIDATION_ERROR,
                        userMessage = "Request could not be processed.",
                    ),
                )
            }
            return
        }
        val request = frame as? IntentRequestFrame ?: return

        if (
            request.op == HostIntentOp.VAULT_TEST_ENDPOINT ||
            request.op == HostIntentOp.NOTEBOOK_SEARCH ||
            request.op == HostIntentOp.NOTEBOOK_RUN_ASSISTANT ||
            request.op == HostIntentOp.NOTEBOOK_IMPORT_AUDIO ||
            request.op == HostIntentOp.NOTEBOOK_SUMMARIZE_MEDIA ||
            request.op == HostIntentOp.NOTEBOOK_SEARCH_TASKS
        ) {
            scope.launch {
                runCatching {
                    dispatchIntent(request)
                }.onFailure { t ->
                    if (t is CancellationException) throw t
                    sendFrame(
                        IntentReplyFrame.failure(
                            intentId = request.intentId,
                            code = HostErrorCode.INTERNAL_ERROR,
                            userMessage = "Something went wrong. Please try again.",
                        ),
                    )
                }
            }
        } else {
            enqueueMutation {
                dispatchIntent(request)
            }
        }
    }

    private fun enqueueMutation(task: suspend () -> Unit) {
        mutationQueue.trySend(task)
        synchronized(actorLock) {
            if (mutationActorJob?.isActive != true) {
                mutationActorJob = scope.launch {
                    for (work in mutationQueue) {
                        runCatching {
                            work()
                        }.onFailure { t ->
                            if (t is CancellationException) throw t
                            t.printStackTrace()
                        }
                    }
                }
            }
        }
    }

    private suspend fun dispatchIntent(request: IntentRequestFrame) {
        try {
            when (request.domain) {
                HostDomain.NOTEBOOK -> notebookHandler.handle(request)
                HostDomain.CAPTURE -> captureHandler.handle(request)
                HostDomain.PLAYBACK -> playbackHandler.handle(request)
                HostDomain.VAULT -> vaultHandler.handle(request)
            }
        } catch (ce: CancellationException) {
            throw ce
        } catch (_: IllegalArgumentException) {
            sendFrame(
                IntentReplyFrame.failure(
                    intentId = request.intentId,
                    code = HostErrorCode.VALIDATION_ERROR,
                    userMessage = "Request could not be processed.",
                ),
            )
        } catch (t: Throwable) {
            t.printStackTrace()
            sendFrame(
                IntentReplyFrame.failure(
                    intentId = request.intentId,
                    code = HostErrorCode.INTERNAL_ERROR,
                    userMessage = "Something went wrong. Please try again.",
                ),
            )
        }
    }

    private fun handlePipelineEvent(event: PipelineEvent) {
        when (event) {
            is PipelineEvent.TranscriptUpdated -> {
                val payload = CaptionTelemetryPayload(
                    lectureId = event.lectureId,
                    text = event.text,
                    timestampMs = event.timestampMs,
                    source = CaptionSource.LIVE_AUDIO,
                )
                sendFrame(
                    TelemetryFrame(
                        kind = TelemetryKind.CAPTION,
                        payload = HostLinkCodec.encodeObject(payload),
                    ),
                )
            }
            is PipelineEvent.PatchCommitted -> {
                if (event.result.deltas.isEmpty()) return
                emitNotebookBlockDeltaOrResyncInternal(
                    lectureId = event.lectureId,
                    revision = event.result.newRevision,
                    mutations = event.result.deltas,
                )
            }
            is PipelineEvent.ConsolidationCommitted -> {
                val rev = event.result.newRevision ?: return
                if (event.result.status != CasCommitStatus.COMMITTED || event.result.deltas.isEmpty()) {
                    return
                }
                emitNotebookBlockDeltaOrResyncInternal(
                    lectureId = event.lectureId,
                    revision = rev,
                    mutations = event.result.deltas,
                )
            }
            is PipelineEvent.ChunkBookmarked,
            is PipelineEvent.SyncStateChanged,
            -> Unit
        }
    }

    private suspend fun emitNotebookResetInternal(): DocumentProjection {
        var attempt = 0
        while (true) {
            val projection = notebookHandler.buildProjection()
            val sent = synchronized(sendOrderLock) {
                val activeLecId = projection.activeLectureId
                val prev = if (activeLecId != null) {
                    lastSentRevisionByLecture[activeLecId] ?: -1L
                } else {
                    -1L
                }
                if (activeLecId == null || projection.revision >= prev) {
                    if (activeLecId != null) {
                        lastSentRevisionByLecture[activeLecId] = projection.revision
                    }
                    val frame = StatePatchFrame(
                        kind = StatePatchKind.RESET,
                        generation = emitter.nextGeneration(HostDomain.NOTEBOOK),
                        domain = HostDomain.NOTEBOOK,
                        revision = projection.revision,
                        patch = HostLinkCodec.encodeObject(projection),
                    )
                    transport.sendToWeb(HostLinkCodec.encodeFrame(frame))
                    true
                } else {
                    false
                }
            }
            if (sent) return projection
            attempt++
            if (attempt >= MAX_HYDRATE_SYNC_RETRIES) {
                enqueueMutation {
                    emitNotebookResetInternal()
                }
                return projection
            }
            yield()
        }
    }

    private fun emitNotebookBlockDeltaOrResyncInternal(
        lectureId: String,
        revision: Long,
        mutations: List<BlockDelta>,
    ) {
        val inOrder = synchronized(sendOrderLock) {
            val prev = lastSentRevisionByLecture[lectureId] ?: -1L
            if (revision > prev) {
                lastSentRevisionByLecture[lectureId] = revision
                val delta = NotebookDeltaPatch(
                    lectureId = lectureId,
                    revision = revision,
                    mutations = mutations,
                )
                val frame = StatePatchFrame(
                    kind = StatePatchKind.DELTA,
                    generation = emitter.currentGeneration(HostDomain.NOTEBOOK),
                    domain = HostDomain.NOTEBOOK,
                    revision = revision,
                    patch = HostLinkCodec.encodeObject(delta),
                )
                transport.sendToWeb(HostLinkCodec.encodeFrame(frame))
                true
            } else {
                false
            }
        }
        if (!inOrder && sessionStateStore.activeLectureId == lectureId) {
            enqueueMutation {
                emitNotebookResetInternal()
            }
        }
    }

    private fun sendFrame(frame: HostLinkFrame) {
        val encoded = HostLinkCodec.encodeFrame(frame)
        synchronized(sendOrderLock) {
            transport.sendToWeb(encoded)
        }
    }

    private fun extractFallbackIntentId(rawJson: String): String? {
        val obj = runCatching {
            HostLinkCodec.strictJson.parseToJsonElement(rawJson) as? JsonObject
        }.getOrNull() ?: return null
        val frameKind = (obj["frame"] as? JsonPrimitive)?.contentOrNull
        if (frameKind != "intent_req") return null
        return (obj["intentId"] as? JsonPrimitive)?.contentOrNull?.takeIf { it.isNotEmpty() }
    }

    private fun captureColdKey(status: com.keyleaf.core.model.AudioStatusPayload): List<Any?> =
        listOf(status.lectureId, status.captureState, status.pendingChunks, status.isSilenced)

    private fun playbackColdKey(progress: com.keyleaf.core.model.PlaybackProgress): List<Any?> =
        listOf(progress.lectureId, progress.durationMs, progress.isPlaying, progress.speed)

    companion object {
        private const val MAX_HYDRATE_SYNC_RETRIES = 16
    }
}
