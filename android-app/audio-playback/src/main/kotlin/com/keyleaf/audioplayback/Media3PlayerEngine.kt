package com.keyleaf.audioplayback

import android.content.ComponentName
import android.content.Context
import android.net.Uri
import android.os.Handler
import android.os.Looper
import androidx.media3.common.C
import androidx.media3.common.MediaItem
import androidx.media3.common.MediaMetadata
import androidx.media3.common.PlaybackException
import androidx.media3.common.Player
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.session.MediaController
import androidx.media3.session.SessionToken
import java.io.File
import java.util.concurrent.Executor
import java.util.concurrent.atomic.AtomicBoolean

internal interface LooperScheduler {
    fun isOnLooperThread(): Boolean
    fun post(action: () -> Unit)
}

internal fun interface ControllerFutureHandle {
    fun releaseFuture()
}

internal interface PlaybackBackend {
    interface Callbacks {
        fun onPlaybackStateChanged()
        fun onIsPlayingChanged(isPlaying: Boolean)
        fun onPositionDiscontinuity()
        fun onPlayerError()
    }

    fun attachListener(callbacks: Callbacks)
    fun detachListener()
    fun setMediaItemAndPreparePlay(
        audioPath: String,
        startMs: Long,
        speed: Float,
        metadata: PlaybackMediaMetadata,
    )

    fun updateMediaMetadata(metadata: PlaybackMediaMetadata)
    fun play()
    fun pause()
    fun stopAndClear()
    fun seekTo(positionMs: Long)
    fun setPlaybackSpeed(speed: Float)
    fun currentPositionMs(): Long
    fun durationMs(): Long
    fun playbackState(): EnginePlaybackState
    fun isPlaying(): Boolean
    fun release()
}

internal interface PlaybackBackendConnector {
    fun connectMediaController(
        onConnected: (PlaybackBackend) -> Unit,
        onFailure: (Throwable) -> Unit,
        onDisconnected: () -> Unit,
    ): ControllerFutureHandle

    fun createLocalFallback(): PlaybackBackend
}

internal class Media3PlayerEngine internal constructor(
    private val looperScheduler: LooperScheduler,
    private val backendConnector: PlaybackBackendConnector,
) : PlayerEngine {

    constructor(
        context: Context,
        looper: Looper = Looper.getMainLooper(),
    ) : this(
        looperScheduler = AndroidLooperScheduler(looper),
        backendConnector = AndroidPlaybackBackendConnector(
            appContext = context.applicationContext,
            looper = looper,
        ),
    )

    private sealed class PendingCommand(val generation: Long) {
        class LoadAndPlay(
            generation: Long,
            val audioPath: String,
            val startMs: Long,
            val speed: Float,
            val metadata: PlaybackMediaMetadata,
        ) : PendingCommand(generation)

        class UpdateMetadata(
            generation: Long,
            val metadata: PlaybackMediaMetadata,
        ) : PendingCommand(generation)

        class Play(generation: Long) : PendingCommand(generation)
        class Pause(generation: Long) : PendingCommand(generation)
        class SeekTo(generation: Long, val positionMs: Long) : PendingCommand(generation)
        class SetPlaybackSpeed(generation: Long, val speed: Float) : PendingCommand(generation)
        class Stop(generation: Long) : PendingCommand(generation)
    }

    @Volatile
    private var listener: PlayerEngine.Listener? = null

    @Volatile
    private var cachedState: EnginePlaybackState = EnginePlaybackState.IDLE

    @Volatile
    private var cachedPositionMs: Long = 0L

    @Volatile
    private var cachedDurationMs: Long = 0L

    @Volatile
    private var cachedIsPlaying: Boolean = false

    @Volatile
    private var intendedSpeed: Float = 1.0f

    private val released = AtomicBoolean(false)
    private val callbackGate = EngineCallbackGate()

    // Mutated strictly on the configured Looper thread; @Volatile allows safe off-looper reads.
    private val pendingCommands = ArrayDeque<PendingCommand>()
    @Volatile
    private var activeBackend: PlaybackBackend? = null
    private var activeBackendIsController: Boolean = false
    private var controllerHandle: ControllerFutureHandle? = null
    @Volatile
    private var connectionInFlight: Boolean = false
    private var activeConnectionToken: Long = 0L

    private val backendCallbacks = object : PlaybackBackend.Callbacks {
        override fun onPlaybackStateChanged() {
            if (released.get() || !callbackGate.shouldDeliverCallback()) return
            val backend = activeBackend ?: return
            syncSnapshotsFromBackend(backend)
            listener?.onStateChanged(cachedState, cachedPositionMs, cachedDurationMs)
        }

        override fun onIsPlayingChanged(isPlaying: Boolean) {
            if (released.get() || !callbackGate.shouldDeliverCallback()) return
            val backend = activeBackend ?: return
            syncSnapshotsFromBackend(backend)
            cachedIsPlaying = isPlaying
            listener?.onIsPlayingChanged(isPlaying, cachedPositionMs, cachedDurationMs)
        }

        override fun onPositionDiscontinuity() {
            if (released.get() || !callbackGate.shouldDeliverCallback()) return
            val backend = activeBackend ?: return
            syncSnapshotsFromBackend(backend)
        }

        override fun onPlayerError() {
            if (released.get() || !callbackGate.shouldDeliverCallback()) return
            cachedState = EnginePlaybackState.IDLE
            cachedPositionMs = 0L
            cachedDurationMs = 0L
            cachedIsPlaying = false
            listener?.onError(Media3LecturePlayer.ERROR_UNAVAILABLE)
        }
    }

    init {
        runOnLooper {
            if (!released.get()) {
                beginControllerConnectionOnLooper()
            }
        }
    }

    override fun setListener(listener: PlayerEngine.Listener?) {
        this.listener = listener
    }

    override fun loadAndPlay(audioPath: String, startMs: Long, speed: Float) {
        loadAndPlay(audioPath, startMs, speed, PlaybackMediaMetadata.DEFAULT)
    }

    override fun loadAndPlay(
        audioPath: String,
        startMs: Long,
        speed: Float,
        metadata: PlaybackMediaMetadata,
    ) {
        if (released.get()) return
        val safeStart = startMs.coerceAtLeast(0L)
        val gen = callbackGate.nextCommandGeneration()
        intendedSpeed = speed
        cachedState = EnginePlaybackState.BUFFERING
        cachedPositionMs = safeStart
        cachedDurationMs = 0L
        cachedIsPlaying = true
        val command = PendingCommand.LoadAndPlay(
            generation = gen,
            audioPath = audioPath,
            startMs = safeStart,
            speed = speed,
            metadata = metadata,
        )
        runOnLooper {
            if (released.get() || !callbackGate.isCurrentCommand(gen)) return@runOnLooper
            val backend = activeBackend
            if (backend != null) {
                executeCommandOnLooper(backend, command)
            } else {
                pendingCommands.clear()
                pendingCommands.addLast(command)
                ensureControllerConnectionOnLooper()
            }
        }
    }

    override fun updateMetadata(metadata: PlaybackMediaMetadata) {
        if (released.get()) return
        val gen = callbackGate.currentCommandGeneration()
        val command = PendingCommand.UpdateMetadata(gen, metadata)
        runOnLooper {
            if (released.get() || !callbackGate.isCurrentCommand(gen)) return@runOnLooper
            val backend = activeBackend
            if (backend != null) {
                executeCommandOnLooper(backend, command)
            } else if (pendingCommands.any { it is PendingCommand.LoadAndPlay && it.generation == gen }) {
                pendingCommands.addLast(command)
            }
        }
    }

    override fun play() {
        if (released.get()) return
        val gen = callbackGate.currentCommandGeneration()
        if (activeBackend != null || connectionInFlight || cachedState != EnginePlaybackState.IDLE) {
            cachedIsPlaying = true
        }
        val command = PendingCommand.Play(gen)
        runOnLooper {
            if (released.get() || !callbackGate.isCurrentCommand(gen)) return@runOnLooper
            val backend = activeBackend
            if (backend != null) {
                cachedIsPlaying = true
                executeCommandOnLooper(backend, command)
            } else if (connectionInFlight || pendingCommands.isNotEmpty()) {
                cachedIsPlaying = true
                pendingCommands.addLast(command)
            } else {
                cachedIsPlaying = false
            }
        }
    }

    override fun pause() {
        if (released.get()) return
        val gen = callbackGate.currentCommandGeneration()
        cachedIsPlaying = false
        val command = PendingCommand.Pause(gen)
        runOnLooper {
            if (released.get() || !callbackGate.isCurrentCommand(gen)) return@runOnLooper
            val backend = activeBackend
            if (backend != null) {
                executeCommandOnLooper(backend, command)
            } else if (connectionInFlight || pendingCommands.isNotEmpty()) {
                pendingCommands.addLast(command)
            }
        }
    }

    override fun stop() {
        if (released.get()) return
        val gen = callbackGate.nextCommandGeneration()
        cachedState = EnginePlaybackState.IDLE
        cachedPositionMs = 0L
        cachedDurationMs = 0L
        cachedIsPlaying = false
        val command = PendingCommand.Stop(gen)
        runOnLooper {
            if (released.get() || !callbackGate.isCurrentCommand(gen)) return@runOnLooper
            val backend = activeBackend
            if (backend != null) {
                executeCommandOnLooper(backend, command)
            } else {
                pendingCommands.clear()
                callbackGate.deactivateLooperGeneration(gen)
                if (connectionInFlight) {
                    pendingCommands.addLast(command)
                }
            }
        }
    }

    override fun seekTo(positionMs: Long) {
        if (released.get()) return
        val safePos = positionMs.coerceAtLeast(0L)
        val gen = callbackGate.currentCommandGeneration()
        if (activeBackend != null || connectionInFlight || cachedState != EnginePlaybackState.IDLE) {
            cachedPositionMs = if (cachedDurationMs > 0L) safePos.coerceIn(0L, cachedDurationMs) else safePos
        }
        val command = PendingCommand.SeekTo(gen, safePos)
        runOnLooper {
            if (released.get() || !callbackGate.isCurrentCommand(gen)) return@runOnLooper
            val backend = activeBackend
            if (backend != null) {
                executeCommandOnLooper(backend, command)
            } else if (connectionInFlight || pendingCommands.isNotEmpty()) {
                cachedPositionMs = if (cachedDurationMs > 0L) safePos.coerceIn(0L, cachedDurationMs) else safePos
                pendingCommands.addLast(command)
            } else {
                cachedPositionMs = 0L
            }
        }
    }

    override fun setPlaybackSpeed(speed: Float) {
        if (released.get()) return
        intendedSpeed = speed
        val gen = callbackGate.currentCommandGeneration()
        val command = PendingCommand.SetPlaybackSpeed(gen, speed)
        runOnLooper {
            if (released.get() || !callbackGate.isCurrentCommand(gen)) return@runOnLooper
            val backend = activeBackend
            if (backend != null) {
                executeCommandOnLooper(backend, command)
            } else if (connectionInFlight || pendingCommands.isNotEmpty()) {
                pendingCommands.addLast(command)
            }
        }
    }

    override fun currentPositionMs(): Long {
        if (looperScheduler.isOnLooperThread() && callbackGate.shouldDeliverCallback()) {
            activeBackend?.let { cachedPositionMs = normalizePosition(it.currentPositionMs()) }
        }
        return cachedPositionMs
    }

    override fun durationMs(): Long {
        if (looperScheduler.isOnLooperThread() && callbackGate.shouldDeliverCallback()) {
            activeBackend?.let { cachedDurationMs = normalizeDuration(it.durationMs()) }
        }
        return cachedDurationMs
    }

    override fun playbackState(): EnginePlaybackState {
        if (looperScheduler.isOnLooperThread() && callbackGate.shouldDeliverCallback()) {
            activeBackend?.let { cachedState = it.playbackState() }
        }
        return cachedState
    }

    override fun isPlaying(): Boolean {
        if (looperScheduler.isOnLooperThread() && callbackGate.shouldDeliverCallback()) {
            activeBackend?.let { cachedIsPlaying = it.isPlaying() }
        }
        return cachedIsPlaying
    }

    override fun release() {
        if (!released.compareAndSet(false, true)) return
        callbackGate.deactivateAll()
        listener = null
        cachedState = EnginePlaybackState.IDLE
        cachedPositionMs = 0L
        cachedDurationMs = 0L
        cachedIsPlaying = false
        runOnLooper {
            teardownOnLooper()
        }
    }

    private fun ensureControllerConnectionOnLooper() {
        if (released.get() || activeBackend != null || connectionInFlight) return
        beginControllerConnectionOnLooper()
    }

    private fun beginControllerConnectionOnLooper() {
        if (released.get() || activeBackend != null || connectionInFlight) return
        val token = ++activeConnectionToken
        connectionInFlight = true
        val handle = try {
            backendConnector.connectMediaController(
                onConnected = { backend ->
                    runOnLooper { onControllerConnectedOnLooper(token, backend) }
                },
                onFailure = {
                    runOnLooper { onControllerFailedOnLooper(token) }
                },
                onDisconnected = {
                    runOnLooper { onControllerDisconnectedOnLooper(token) }
                },
            )
        } catch (_: Throwable) {
            connectionInFlight = false
            activateLocalFallbackOnLooper(token)
            return
        }
        if (released.get() || token != activeConnectionToken) {
            runCatching { handle.releaseFuture() }
            return
        }
        controllerHandle = OnceControllerFutureHandle(handle)
    }

    private fun onControllerConnectedOnLooper(token: Long, backend: PlaybackBackend) {
        if (released.get() || token != activeConnectionToken) {
            runCatching { backend.detachListener() }
            return
        }
        connectionInFlight = false
        activeBackend = backend
        activeBackendIsController = true
        backend.attachListener(backendCallbacks)
        drainPendingCommandsOnLooper(backend)
    }

    private fun onControllerFailedOnLooper(token: Long) {
        if (released.get() || token != activeConnectionToken) return
        val fallbackToken = ++activeConnectionToken
        connectionInFlight = false
        val failedHandle = controllerHandle
        controllerHandle = null
        runCatching { failedHandle?.releaseFuture() }
        activateLocalFallbackOnLooper(fallbackToken)
    }

    private fun activateLocalFallbackOnLooper(token: Long) {
        if (released.get() || token != activeConnectionToken || activeBackend != null) return
        val fallback = runCatching { backendConnector.createLocalFallback() }.getOrNull()
        if (fallback == null) {
            val pendingLoadGen = pendingCommands
                .filterIsInstance<PendingCommand.LoadAndPlay>()
                .lastOrNull()
                ?.generation
            pendingCommands.clear()
            cachedState = EnginePlaybackState.IDLE
            cachedPositionMs = 0L
            cachedDurationMs = 0L
            cachedIsPlaying = false
            if (pendingLoadGen != null && callbackGate.isCurrentCommand(pendingLoadGen)) {
                callbackGate.deactivateAll()
                listener?.onError(Media3LecturePlayer.ERROR_UNAVAILABLE)
            }
            return
        }
        activeBackend = fallback
        activeBackendIsController = false
        fallback.attachListener(backendCallbacks)
        drainPendingCommandsOnLooper(fallback)
    }

    private fun onControllerDisconnectedOnLooper(token: Long) {
        if (released.get() || token != activeConnectionToken) return
        activeConnectionToken += 1L
        connectionInFlight = false
        val hadPendingLoad = pendingCommands.any {
            it is PendingCommand.LoadAndPlay && callbackGate.isCurrentCommand(it.generation)
        }
        pendingCommands.clear()
        val disconnectedBackend = activeBackend
        activeBackend = null
        activeBackendIsController = false
        runCatching { disconnectedBackend?.detachListener() }
        val staleHandle = controllerHandle
        controllerHandle = null
        runCatching { staleHandle?.releaseFuture() }
        val wasActive = callbackGate.shouldDeliverCallback()
        cachedState = EnginePlaybackState.IDLE
        cachedPositionMs = 0L
        cachedDurationMs = 0L
        cachedIsPlaying = false
        if (wasActive || hadPendingLoad) {
            callbackGate.deactivateAll()
            listener?.onDisconnected()
            listener?.onStateChanged(EnginePlaybackState.IDLE, 0L, 0L)
        }
    }

    private fun drainPendingCommandsOnLooper(backend: PlaybackBackend) {
        while (pendingCommands.isNotEmpty()) {
            if (released.get() || activeBackend !== backend) {
                pendingCommands.clear()
                return
            }
            val next = pendingCommands.removeFirst()
            executeCommandOnLooper(backend, next)
        }
    }

    private fun executeCommandOnLooper(backend: PlaybackBackend, command: PendingCommand) {
        when (command) {
            is PendingCommand.LoadAndPlay -> {
                if (!callbackGate.activateLooperGeneration(command.generation)) return
                backend.setMediaItemAndPreparePlay(
                    audioPath = command.audioPath,
                    startMs = command.startMs,
                    speed = command.speed,
                    metadata = command.metadata,
                )
                syncSnapshotsFromBackend(backend, preserveBufferingIfIdle = true)
            }
            is PendingCommand.UpdateMetadata -> {
                if (!callbackGate.isCurrentCommand(command.generation)) return
                backend.updateMediaMetadata(command.metadata)
            }
            is PendingCommand.Play -> {
                if (!callbackGate.isCurrentCommand(command.generation)) return
                backend.play()
                syncSnapshotsFromBackend(backend)
            }
            is PendingCommand.Pause -> {
                if (!callbackGate.isCurrentCommand(command.generation)) return
                backend.pause()
                syncSnapshotsFromBackend(backend)
            }
            is PendingCommand.Stop -> {
                if (!callbackGate.deactivateLooperGeneration(command.generation)) return
                if (activeBackendIsController || backend.playbackState() != EnginePlaybackState.IDLE) {
                    backend.stopAndClear()
                }
                cachedState = EnginePlaybackState.IDLE
                cachedPositionMs = 0L
                cachedDurationMs = 0L
                cachedIsPlaying = false
            }
            is PendingCommand.SeekTo -> {
                if (!callbackGate.isCurrentCommand(command.generation)) return
                backend.seekTo(command.positionMs)
                val duration = normalizeDuration(backend.durationMs())
                val rawPos = normalizePosition(backend.currentPositionMs())
                cachedPositionMs = if (duration > 0L) rawPos.coerceIn(0L, duration) else rawPos
            }
            is PendingCommand.SetPlaybackSpeed -> {
                if (!callbackGate.isCurrentCommand(command.generation)) return
                intendedSpeed = command.speed
                backend.setPlaybackSpeed(command.speed)
            }
        }
    }

    private fun teardownOnLooper() {
        pendingCommands.clear()
        connectionInFlight = false
        activeConnectionToken += 1L
        val backend = activeBackend
        val isController = activeBackendIsController
        activeBackend = null
        activeBackendIsController = false
        runCatching { backend?.detachListener() }
        val handle = controllerHandle
        controllerHandle = null
        runCatching { handle?.releaseFuture() }
        if (!isController) {
            runCatching { backend?.release() }
        }
    }

    private fun runOnLooper(action: () -> Unit) {
        if (looperScheduler.isOnLooperThread()) {
            action()
        } else {
            looperScheduler.post(action)
        }
    }

    private fun syncSnapshotsFromBackend(
        backend: PlaybackBackend,
        preserveBufferingIfIdle: Boolean = false,
    ) {
        val reportedState = backend.playbackState()
        cachedState = if (preserveBufferingIfIdle && reportedState == EnginePlaybackState.IDLE) {
            EnginePlaybackState.BUFFERING
        } else {
            reportedState
        }
        cachedDurationMs = normalizeDuration(backend.durationMs())
        val rawPos = normalizePosition(backend.currentPositionMs())
        cachedPositionMs = if (cachedDurationMs > 0L) rawPos.coerceIn(0L, cachedDurationMs) else rawPos
        cachedIsPlaying = backend.isPlaying()
    }

    private fun normalizeDuration(raw: Long): Long =
        if (raw == C.TIME_UNSET || raw < 0L) 0L else raw

    private fun normalizePosition(raw: Long): Long =
        if (raw == C.TIME_UNSET || raw < 0L) 0L else raw

    private class OnceControllerFutureHandle(
        private val delegate: ControllerFutureHandle,
    ) : ControllerFutureHandle {
        private val released = AtomicBoolean(false)

        override fun releaseFuture() {
            if (released.compareAndSet(false, true)) {
                delegate.releaseFuture()
            }
        }
    }

    private class AndroidLooperScheduler(
        private val looper: Looper,
    ) : LooperScheduler {
        private val handler = Handler(looper)

        override fun isOnLooperThread(): Boolean = Looper.myLooper() == looper

        override fun post(action: () -> Unit) {
            handler.post(action)
        }
    }

    private class AndroidPlaybackBackendConnector(
        private val appContext: Context,
        private val looper: Looper,
    ) : PlaybackBackendConnector {
        private val looperHandler = Handler(looper)
        private val looperExecutor = Executor { runnable ->
            if (Looper.myLooper() == looper) {
                runnable.run()
            } else {
                looperHandler.post(runnable)
            }
        }

        override fun connectMediaController(
            onConnected: (PlaybackBackend) -> Unit,
            onFailure: (Throwable) -> Unit,
            onDisconnected: () -> Unit,
        ): ControllerFutureHandle {
            val sessionToken = SessionToken(
                appContext,
                ComponentName(appContext, KeyleafPlaybackService::class.java),
            )
            val controllerListener = object : MediaController.Listener {
                override fun onDisconnected(controller: MediaController) {
                    onDisconnected()
                }
            }
            val controllerFuture = MediaController.Builder(appContext, sessionToken)
                .setApplicationLooper(looper)
                .setListener(controllerListener)
                .buildAsync()
            val handle = OnceControllerFutureHandle {
                MediaController.releaseFuture(controllerFuture)
            }
            controllerFuture.addListener(
                {
                    val controller = try {
                        controllerFuture.get()
                    } catch (ie: InterruptedException) {
                        Thread.currentThread().interrupt()
                        onFailure(ie)
                        return@addListener
                    } catch (t: Throwable) {
                        onFailure(t)
                        return@addListener
                    }
                    onConnected(PlayerPlaybackBackend(controller))
                },
                looperExecutor,
            )
            return handle
        }

        override fun createLocalFallback(): PlaybackBackend {
            val exoPlayer = ExoPlayer.Builder(appContext)
                .setAudioAttributes(
                    PlaybackSessionPolicy.buildAudioAttributes(),
                    PlaybackSessionPolicy.HANDLE_AUDIO_FOCUS,
                )
                .setHandleAudioBecomingNoisy(PlaybackSessionPolicy.HANDLE_AUDIO_BECOMING_NOISY)
                .setLooper(looper)
                .build()
            return PlayerPlaybackBackend(exoPlayer)
        }
    }

    private class PlayerPlaybackBackend(
        private val player: Player,
    ) : PlaybackBackend {
        private var playerListener: Player.Listener? = null

        override fun attachListener(callbacks: PlaybackBackend.Callbacks) {
            detachListener()
            val registered = object : Player.Listener {
                override fun onPlaybackStateChanged(playbackState: Int) {
                    callbacks.onPlaybackStateChanged()
                }

                override fun onIsPlayingChanged(isPlaying: Boolean) {
                    callbacks.onIsPlayingChanged(isPlaying)
                }

                override fun onPositionDiscontinuity(
                    oldPosition: Player.PositionInfo,
                    newPosition: Player.PositionInfo,
                    reason: Int,
                ) {
                    callbacks.onPositionDiscontinuity()
                }

                override fun onPlayerError(error: PlaybackException) {
                    callbacks.onPlayerError()
                }
            }
            playerListener = registered
            player.addListener(registered)
        }

        override fun detachListener() {
            val registered = playerListener ?: return
            playerListener = null
            player.removeListener(registered)
        }

        override fun setMediaItemAndPreparePlay(
            audioPath: String,
            startMs: Long,
            speed: Float,
            metadata: PlaybackMediaMetadata,
        ) {
            val uri = if (audioPath.contains("://")) {
                Uri.parse(audioPath)
            } else {
                Uri.fromFile(File(audioPath))
            }
            val mediaItem = MediaItem.Builder()
                .setUri(uri)
                .setMediaMetadata(buildMedia3Metadata(metadata))
                .build()
            player.setMediaItem(mediaItem, startMs)
            player.setPlaybackSpeed(speed)
            player.prepare()
            player.play()
        }

        override fun updateMediaMetadata(metadata: PlaybackMediaMetadata) {
            val index = player.currentMediaItemIndex
            if (player.mediaItemCount <= 0 || index !in 0 until player.mediaItemCount) return
            val current = player.currentMediaItem ?: return
            if (current.localConfiguration?.uri == null) return
            if (
                current.mediaMetadata.title?.toString() == metadata.title &&
                current.mediaMetadata.artist?.toString() == metadata.artist
            ) {
                return
            }
            val updatedMetadata = current.mediaMetadata.buildUpon()
                .setTitle(metadata.title)
                .setArtist(metadata.artist)
                .build()
            val updatedItem = current.buildUpon()
                .setMediaMetadata(updatedMetadata)
                .build()
            player.replaceMediaItem(index, updatedItem)
        }

        override fun play() {
            player.play()
        }

        override fun pause() {
            player.pause()
        }

        override fun stopAndClear() {
            player.stop()
            player.clearMediaItems()
        }

        override fun seekTo(positionMs: Long) {
            player.seekTo(positionMs)
        }

        override fun setPlaybackSpeed(speed: Float) {
            player.setPlaybackSpeed(speed)
        }

        override fun currentPositionMs(): Long = player.currentPosition

        override fun durationMs(): Long = player.duration

        override fun playbackState(): EnginePlaybackState = when (player.playbackState) {
            Player.STATE_BUFFERING -> EnginePlaybackState.BUFFERING
            Player.STATE_READY -> EnginePlaybackState.READY
            Player.STATE_ENDED -> EnginePlaybackState.ENDED
            else -> EnginePlaybackState.IDLE
        }

        override fun isPlaying(): Boolean = player.isPlaying

        override fun release() {
            player.release()
        }

        private fun buildMedia3Metadata(metadata: PlaybackMediaMetadata): MediaMetadata =
            MediaMetadata.Builder()
                .setTitle(metadata.title)
                .setArtist(metadata.artist)
                .build()
    }
}
