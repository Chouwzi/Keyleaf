package com.keyleaf.audioplayback

import android.content.Context
import com.keyleaf.core.model.PlaybackProgress
import com.keyleaf.core.port.LecturePlayer
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import java.io.File
import java.net.URI

data class PlaybackError(
    val audioPath: String,
    val message: String,
)

/**
 * Optional extension of [LecturePlayer] exposed inside `:audio-playback` so host handlers can
 * forward lecture/course display metadata without modifying frozen `:core-model` ports.
 */
interface MetadataAwareLecturePlayer : LecturePlayer {
    fun playAt(
        lectureId: String,
        audioPath: String,
        startMs: Long,
        lectureTitle: String?,
        courseTitle: String?,
    )

    fun setMediaMetadata(lectureTitle: String?, courseTitle: String?)
}

class Media3LecturePlayer internal constructor(
    private val engine: PlayerEngine,
    private val scope: CoroutineScope,
    private val pollIntervalMs: Long = DEFAULT_POLL_INTERVAL_MS,
    private val ownsScope: Boolean = false,
) : MetadataAwareLecturePlayer {

    constructor(
        context: Context,
        coroutineDispatcher: CoroutineDispatcher = Dispatchers.Main.immediate,
    ) : this(
        engine = Media3PlayerEngine(context.applicationContext),
        scope = CoroutineScope(SupervisorJob() + coroutineDispatcher),
        pollIntervalMs = DEFAULT_POLL_INTERVAL_MS,
        ownsScope = true,
    )

    private val stateLock = Any()

    private val _progressFlow = MutableStateFlow(PlaybackProgress())
    override val progressFlow: StateFlow<PlaybackProgress> = _progressFlow.asStateFlow()

    private val _errorFlow = MutableStateFlow<PlaybackError?>(null)
    val errorFlow: StateFlow<PlaybackError?> = _errorFlow.asStateFlow()

    private var currentAudioPath: String? = null
    private var currentLectureId: String? = null
    private var currentMetadata: PlaybackMediaMetadata = PlaybackMediaMetadata.DEFAULT
    private var pendingMetadata: PlaybackMediaMetadata? = null
    private var currentSpeed: Float = 1.0f
    private var pendingSeekMs: Long? = null
    private var desiredPlaying: Boolean = false
    private var awaitingLoad: Boolean = false
    private var hasError: Boolean = false
    private var released: Boolean = false
    private var tickerJob: Job? = null

    private val engineListener = object : PlayerEngine.Listener {
        override fun onStateChanged(state: EnginePlaybackState, positionMs: Long, durationMs: Long) {
            synchronized(stateLock) {
                if (released || hasError || currentAudioPath == null) return
                val safeDuration = durationMs.coerceAtLeast(0L)
                when (state) {
                    EnginePlaybackState.READY -> {
                        val wasAwaitingLoad = awaitingLoad
                        awaitingLoad = false
                        if (wasAwaitingLoad) {
                            engine.setPlaybackSpeed(currentSpeed)
                        }
                        val deferredSeek = pendingSeekMs
                        val effectivePosition = if (deferredSeek != null) {
                            pendingSeekMs = null
                            val clamped = if (safeDuration > 0L) deferredSeek.coerceIn(0L, safeDuration) else 0L
                            if (clamped != positionMs) {
                                engine.seekTo(clamped)
                            }
                            clamped
                        } else {
                            clampPosition(positionMs, safeDuration)
                        }
                        if (wasAwaitingLoad) {
                            if (desiredPlaying && !engine.isPlaying()) {
                                engine.play()
                            } else if (!desiredPlaying && engine.isPlaying()) {
                                engine.pause()
                            }
                        } else {
                            desiredPlaying = engine.isPlaying()
                        }
                        val playing = if (wasAwaitingLoad) desiredPlaying else engine.isPlaying()
                        emitProgress(effectivePosition, safeDuration, playing)
                        if (playing) startPollingLocked() else stopPollingLocked()
                    }
                    EnginePlaybackState.ENDED -> {
                        awaitingLoad = false
                        pendingSeekMs = null
                        desiredPlaying = false
                        stopPollingLocked()
                        emitProgress(safeDuration, safeDuration, isPlaying = false)
                    }
                    EnginePlaybackState.BUFFERING -> {
                        val playing = if (awaitingLoad) desiredPlaying else engine.isPlaying()
                        emitProgress(clampPosition(positionMs, safeDuration), safeDuration, isPlaying = playing)
                    }
                    EnginePlaybackState.IDLE -> {
                        if (!awaitingLoad) {
                            clearActiveSessionLocked()
                        }
                    }
                }
            }
        }

        override fun onIsPlayingChanged(isPlaying: Boolean, positionMs: Long, durationMs: Long) {
            synchronized(stateLock) {
                if (released || hasError || currentAudioPath == null) return
                val safeDuration = durationMs.coerceAtLeast(0L)
                val safePosition = clampPosition(positionMs, safeDuration)
                val effectivePlaying = if (awaitingLoad) {
                    desiredPlaying
                } else {
                    desiredPlaying = isPlaying
                    isPlaying
                }
                emitProgress(safePosition, safeDuration, effectivePlaying)
                if (effectivePlaying && engine.playbackState() == EnginePlaybackState.READY) {
                    startPollingLocked()
                } else if (!effectivePlaying) {
                    stopPollingLocked()
                }
            }
        }

        override fun onError(userMessage: String) {
            synchronized(stateLock) {
                if (released || hasError || currentAudioPath == null) return
                handlePlaybackFailureLocked(currentAudioPath.orEmpty(), targetLectureId = currentLectureId)
            }
        }

        override fun onDisconnected() {
            synchronized(stateLock) {
                if (released || hasError || currentAudioPath == null) return
                clearActiveSessionLocked()
            }
        }
    }

    init {
        engine.setListener(engineListener)
    }

    override fun setMediaMetadata(lectureTitle: String?, courseTitle: String?) {
        synchronized(stateLock) {
            if (released) return
            val sanitized = PlaybackMediaMetadata.create(lectureTitle, courseTitle)
            if (currentAudioPath != null && !hasError) {
                pendingMetadata = null
                if (sanitized != currentMetadata) {
                    currentMetadata = sanitized
                    engine.updateMetadata(sanitized)
                }
            } else {
                pendingMetadata = sanitized
            }
        }
    }

    override fun playAt(lectureId: String, audioPath: String, startMs: Long) {
        playAtInternal(lectureId, audioPath, startMs, explicitMetadata = null)
    }

    override fun playAt(
        lectureId: String,
        audioPath: String,
        startMs: Long,
        lectureTitle: String?,
        courseTitle: String?,
    ) {
        playAtInternal(
            lectureId = lectureId,
            audioPath = audioPath,
            startMs = startMs,
            explicitMetadata = PlaybackMediaMetadata.create(lectureTitle, courseTitle),
        )
    }

    private fun playAtInternal(
        lectureId: String,
        audioPath: String,
        startMs: Long,
        explicitMetadata: PlaybackMediaMetadata?,
    ) {
        synchronized(stateLock) {
            if (released) return
            val file = resolvePlayableFile(audioPath)
            if (file == null) {
                handlePlaybackFailureLocked(audioPath, targetLectureId = lectureId)
                return
            }

            _errorFlow.value = null
            hasError = false

            val preRolledMs = (startMs.coerceAtLeast(0L) - PRE_ROLL_MS).coerceAtLeast(0L)
            val engineState = engine.playbackState()
            val isSameActiveFile = currentAudioPath == file.absolutePath &&
                (engineState != EnginePlaybackState.IDLE || awaitingLoad)

            if (isSameActiveFile) {
                currentLectureId = lectureId
                if (explicitMetadata != null) {
                    pendingMetadata = null
                    if (explicitMetadata != currentMetadata) {
                        currentMetadata = explicitMetadata
                        engine.updateMetadata(explicitMetadata)
                    }
                }
                desiredPlaying = true
                val duration = engine.durationMs().coerceAtLeast(0L)
                if (engineState == EnginePlaybackState.READY || (engineState == EnginePlaybackState.ENDED && duration > 0L)) {
                    pendingSeekMs = null
                    val clamped = clampPosition(preRolledMs, duration)
                    engine.seekTo(clamped)
                    engine.play()
                    val playing = engine.isPlaying() || desiredPlaying
                    emitProgress(clamped, duration, playing)
                    if (playing) startPollingLocked()
                } else {
                    pendingSeekMs = preRolledMs
                    engine.seekTo(preRolledMs)
                    engine.play()
                    val pos = clampPosition(preRolledMs, duration)
                    emitProgress(pos, duration, isPlaying = true)
                    if (engine.isPlaying()) startPollingLocked()
                }
            } else {
                stopPollingLocked()
                val resolvedMetadata = explicitMetadata ?: pendingMetadata ?: PlaybackMediaMetadata.DEFAULT
                pendingMetadata = null
                currentMetadata = resolvedMetadata
                currentAudioPath = file.absolutePath
                currentLectureId = lectureId
                pendingSeekMs = preRolledMs
                desiredPlaying = true
                awaitingLoad = true
                engine.loadAndPlay(file.absolutePath, preRolledMs, currentSpeed, resolvedMetadata)
                val duration = engine.durationMs().coerceAtLeast(0L)
                val position = clampPosition(engine.currentPositionMs(), duration)
                emitProgress(position, duration, isPlaying = desiredPlaying)
                if (engine.isPlaying()) startPollingLocked()
            }
        }
    }

    override fun togglePlayPause() {
        synchronized(stateLock) {
            if (released || hasError || currentAudioPath == null) return
            val state = engine.playbackState()
            if (state == EnginePlaybackState.IDLE && !awaitingLoad) return

            if (state == EnginePlaybackState.IDLE || state == EnginePlaybackState.BUFFERING) {
                desiredPlaying = !desiredPlaying
                if (desiredPlaying) {
                    engine.play()
                } else {
                    engine.pause()
                    stopPollingLocked()
                }
                val duration = engine.durationMs().coerceAtLeast(0L)
                val pos = clampPosition(pendingSeekMs ?: engine.currentPositionMs(), duration)
                emitProgress(pos, duration, desiredPlaying)
                return
            }

            if (engine.isPlaying()) {
                desiredPlaying = false
                engine.pause()
                stopPollingLocked()
                val duration = engine.durationMs().coerceAtLeast(0L)
                emitProgress(clampPosition(engine.currentPositionMs(), duration), duration, isPlaying = false)
            } else {
                desiredPlaying = true
                if (state == EnginePlaybackState.ENDED) {
                    engine.seekTo(0L)
                }
                engine.play()
                val duration = engine.durationMs().coerceAtLeast(0L)
                val pos = if (state == EnginePlaybackState.ENDED) 0L else clampPosition(engine.currentPositionMs(), duration)
                val playing = engine.isPlaying() || desiredPlaying
                emitProgress(pos, duration, playing)
                if (playing) startPollingLocked()
            }
        }
    }

    override fun seekTo(ms: Long) {
        synchronized(stateLock) {
            if (released || hasError || currentAudioPath == null) return
            val state = engine.playbackState()
            if (state == EnginePlaybackState.IDLE && !awaitingLoad) return

            val safeTarget = ms.coerceAtLeast(0L)
            val duration = engine.durationMs().coerceAtLeast(0L)
            if (state == EnginePlaybackState.IDLE || (state == EnginePlaybackState.BUFFERING && duration == 0L)) {
                pendingSeekMs = safeTarget
                engine.seekTo(safeTarget)
                emitProgress(0L, 0L, isPlaying = desiredPlaying)
                return
            }

            pendingSeekMs = null
            val clamped = clampPosition(safeTarget, duration)
            engine.seekTo(clamped)
            emitProgress(clamped, duration, isPlaying = engine.isPlaying())
        }
    }

    override fun setPlaybackSpeed(speed: Float) {
        synchronized(stateLock) {
            if (released || !speed.isFinite()) return
            val clamped = speed.coerceIn(MIN_SPEED, MAX_SPEED)
            currentSpeed = clamped
            if (currentAudioPath != null && !hasError) {
                engine.setPlaybackSpeed(clamped)
            }
            val current = _progressFlow.value
            _progressFlow.value = current.copy(speed = clamped)
        }
    }

    override fun stop() {
        synchronized(stateLock) {
            if (released) return
            stopPollingLocked()
            pendingSeekMs = null
            desiredPlaying = false
            awaitingLoad = false
            currentAudioPath = null
            currentLectureId = null
            currentMetadata = PlaybackMediaMetadata.DEFAULT
            pendingMetadata = null
            hasError = false
            _errorFlow.value = null
            engine.stop()
            _progressFlow.value = PlaybackProgress(
                lectureId = null,
                positionMs = 0L,
                durationMs = 0L,
                isPlaying = false,
                speed = currentSpeed,
            )
        }
    }

    fun release() {
        synchronized(stateLock) {
            if (released) return
            released = true
            stopPollingLocked()
            pendingSeekMs = null
            desiredPlaying = false
            awaitingLoad = false
            currentAudioPath = null
            currentLectureId = null
            currentMetadata = PlaybackMediaMetadata.DEFAULT
            pendingMetadata = null
            engine.setListener(null)
            engine.release()
            if (ownsScope) {
                scope.cancel()
            }
        }
    }

    private fun clearActiveSessionLocked() {
        stopPollingLocked()
        pendingSeekMs = null
        desiredPlaying = false
        awaitingLoad = false
        currentAudioPath = null
        currentLectureId = null
        currentMetadata = PlaybackMediaMetadata.DEFAULT
        pendingMetadata = null
        emitProgress(0L, 0L, isPlaying = false)
    }

    private fun handlePlaybackFailureLocked(audioPath: String, targetLectureId: String? = null) {
        stopPollingLocked()
        pendingSeekMs = null
        desiredPlaying = false
        awaitingLoad = false
        currentAudioPath = null
        currentLectureId = targetLectureId
        currentMetadata = PlaybackMediaMetadata.DEFAULT
        pendingMetadata = null
        hasError = true
        engine.stop()
        _errorFlow.value = PlaybackError(audioPath = audioPath, message = ERROR_UNAVAILABLE)
        _progressFlow.value = PlaybackProgress(
            lectureId = targetLectureId,
            positionMs = 0L,
            durationMs = 0L,
            isPlaying = false,
            speed = currentSpeed,
        )
    }

    private fun startPollingLocked() {
        if (tickerJob?.isActive == true) return
        tickerJob = scope.launch {
            while (isActive) {
                delay(pollIntervalMs)
                synchronized(stateLock) {
                    if (released || hasError || currentAudioPath == null || !engine.isPlaying()) {
                        tickerJob = null
                        return@launch
                    }
                    val duration = engine.durationMs().coerceAtLeast(0L)
                    val position = clampPosition(engine.currentPositionMs(), duration)
                    emitProgress(position, duration, isPlaying = true)
                }
            }
        }
    }

    private fun stopPollingLocked() {
        tickerJob?.cancel()
        tickerJob = null
    }

    private fun emitProgress(positionMs: Long, durationMs: Long, isPlaying: Boolean) {
        val safeDuration = durationMs.coerceAtLeast(0L)
        val safePosition = clampPosition(positionMs, safeDuration)
        _progressFlow.value = PlaybackProgress(
            lectureId = currentLectureId,
            positionMs = safePosition,
            durationMs = safeDuration,
            isPlaying = isPlaying,
            speed = currentSpeed,
        )
    }

    private fun clampPosition(positionMs: Long, durationMs: Long): Long =
        if (durationMs > 0L) positionMs.coerceIn(0L, durationMs) else 0L

    private fun resolvePlayableFile(audioPath: String): File? {
        val trimmed = audioPath.trim()
        if (trimmed.isEmpty()) return null
        val file = if (trimmed.startsWith("file://")) {
            runCatching { File(URI(trimmed)) }.getOrNull() ?: return null
        } else {
            File(trimmed)
        }
        return if (file.exists() && file.isFile && file.canRead() && file.length() > 0L) file else null
    }

    companion object {
        const val PRE_ROLL_MS = 80L
        const val MIN_SPEED = 0.5f
        const val MAX_SPEED = 2.5f
        const val DEFAULT_POLL_INTERVAL_MS = 200L
        const val ERROR_UNAVAILABLE = "Audio file unavailable"
    }
}
