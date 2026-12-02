package com.voicenote.audioplayback

import android.content.Context
import android.net.Uri
import android.os.Handler
import android.os.Looper
import androidx.media3.common.AudioAttributes
import androidx.media3.common.C
import androidx.media3.common.MediaItem
import androidx.media3.common.PlaybackException
import androidx.media3.common.Player
import androidx.media3.exoplayer.ExoPlayer
import java.io.File

internal class Media3PlayerEngine(
    context: Context,
    looper: Looper = Looper.getMainLooper(),
) : PlayerEngine {

    private val handler = Handler(looper)
    private val exoPlayer: ExoPlayer = ExoPlayer.Builder(context.applicationContext)
        .setAudioAttributes(
            AudioAttributes.Builder()
                .setUsage(C.USAGE_MEDIA)
                .setContentType(C.AUDIO_CONTENT_TYPE_SPEECH)
                .build(),
            /* handleAudioFocus = */ true,
        )
        .setHandleAudioBecomingNoisy(true)
        .setLooper(looper)
        .build()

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

    private val callbackGate = EngineCallbackGate()

    private val playerListener = object : Player.Listener {
        override fun onPlaybackStateChanged(playbackState: Int) {
            if (!callbackGate.shouldDeliverCallback()) return
            syncSnapshotsFromPlayer()
            listener?.onStateChanged(cachedState, cachedPositionMs, cachedDurationMs)
        }

        override fun onIsPlayingChanged(isPlaying: Boolean) {
            if (!callbackGate.shouldDeliverCallback()) return
            syncSnapshotsFromPlayer()
            cachedIsPlaying = isPlaying
            listener?.onIsPlayingChanged(isPlaying, cachedPositionMs, cachedDurationMs)
        }

        override fun onPositionDiscontinuity(
            oldPosition: Player.PositionInfo,
            newPosition: Player.PositionInfo,
            reason: Int,
        ) {
            if (!callbackGate.shouldDeliverCallback()) return
            syncSnapshotsFromPlayer()
        }

        override fun onPlayerError(error: PlaybackException) {
            if (!callbackGate.shouldDeliverCallback()) return
            cachedState = EnginePlaybackState.IDLE
            cachedPositionMs = 0L
            cachedDurationMs = 0L
            cachedIsPlaying = false
            listener?.onError(Media3LecturePlayer.ERROR_UNAVAILABLE)
        }
    }

    init {
        runOnLooper {
            exoPlayer.addListener(playerListener)
        }
    }

    override fun setListener(listener: PlayerEngine.Listener?) {
        this.listener = listener
    }

    override fun loadAndPlay(audioPath: String, startMs: Long, speed: Float) {
        val uri = if (audioPath.contains("://")) {
            Uri.parse(audioPath)
        } else {
            Uri.fromFile(File(audioPath))
        }
        val safeStart = startMs.coerceAtLeast(0L)
        val gen = callbackGate.nextCommandGeneration()
        intendedSpeed = speed
        cachedState = EnginePlaybackState.BUFFERING
        cachedPositionMs = safeStart
        cachedDurationMs = 0L
        cachedIsPlaying = true
        runOnLooper {
            if (!callbackGate.activateLooperGeneration(gen)) return@runOnLooper
            exoPlayer.setMediaItem(MediaItem.fromUri(uri), safeStart)
            exoPlayer.setPlaybackSpeed(intendedSpeed)
            exoPlayer.prepare()
            exoPlayer.play()
            syncSnapshotsFromPlayer()
        }
    }

    override fun play() {
        val gen = callbackGate.currentCommandGeneration()
        cachedIsPlaying = true
        runOnLooper {
            if (!callbackGate.isCurrentCommand(gen)) return@runOnLooper
            exoPlayer.play()
            syncSnapshotsFromPlayer()
        }
    }

    override fun pause() {
        val gen = callbackGate.currentCommandGeneration()
        cachedIsPlaying = false
        runOnLooper {
            if (!callbackGate.isCurrentCommand(gen)) return@runOnLooper
            exoPlayer.pause()
            syncSnapshotsFromPlayer()
        }
    }

    override fun stop() {
        val gen = callbackGate.nextCommandGeneration()
        cachedState = EnginePlaybackState.IDLE
        cachedPositionMs = 0L
        cachedDurationMs = 0L
        cachedIsPlaying = false
        runOnLooper {
            if (!callbackGate.deactivateLooperGeneration(gen)) return@runOnLooper
            exoPlayer.stop()
            exoPlayer.clearMediaItems()
            cachedState = EnginePlaybackState.IDLE
            cachedPositionMs = 0L
            cachedDurationMs = 0L
            cachedIsPlaying = false
        }
    }

    override fun seekTo(positionMs: Long) {
        val safePos = positionMs.coerceAtLeast(0L)
        val gen = callbackGate.currentCommandGeneration()
        cachedPositionMs = if (cachedDurationMs > 0L) safePos.coerceIn(0L, cachedDurationMs) else safePos
        runOnLooper {
            if (!callbackGate.isCurrentCommand(gen)) return@runOnLooper
            exoPlayer.seekTo(safePos)
            val duration = normalizeDuration(exoPlayer.duration)
            val rawPos = normalizePosition(exoPlayer.currentPosition)
            cachedPositionMs = if (duration > 0L) rawPos.coerceIn(0L, duration) else rawPos
        }
    }

    override fun setPlaybackSpeed(speed: Float) {
        intendedSpeed = speed
        val gen = callbackGate.currentCommandGeneration()
        runOnLooper {
            if (!callbackGate.isCurrentCommand(gen)) return@runOnLooper
            exoPlayer.setPlaybackSpeed(intendedSpeed)
        }
    }

    override fun currentPositionMs(): Long {
        if (Looper.myLooper() == exoPlayer.applicationLooper) {
            cachedPositionMs = normalizePosition(exoPlayer.currentPosition)
        }
        return cachedPositionMs
    }

    override fun durationMs(): Long {
        if (Looper.myLooper() == exoPlayer.applicationLooper) {
            cachedDurationMs = normalizeDuration(exoPlayer.duration)
        }
        return cachedDurationMs
    }

    override fun playbackState(): EnginePlaybackState {
        if (Looper.myLooper() == exoPlayer.applicationLooper) {
            cachedState = mapState(exoPlayer.playbackState)
        }
        return cachedState
    }

    override fun isPlaying(): Boolean {
        if (Looper.myLooper() == exoPlayer.applicationLooper) {
            cachedIsPlaying = exoPlayer.isPlaying
        }
        return cachedIsPlaying
    }

    override fun release() {
        callbackGate.deactivateAll()
        listener = null
        runOnLooper {
            exoPlayer.removeListener(playerListener)
            exoPlayer.release()
        }
    }

    private fun runOnLooper(action: () -> Unit) {
        if (Looper.myLooper() == exoPlayer.applicationLooper) {
            action()
        } else {
            handler.post(action)
        }
    }

    private fun syncSnapshotsFromPlayer() {
        cachedState = mapState(exoPlayer.playbackState)
        cachedDurationMs = normalizeDuration(exoPlayer.duration)
        val rawPos = normalizePosition(exoPlayer.currentPosition)
        cachedPositionMs = if (cachedDurationMs > 0L) rawPos.coerceIn(0L, cachedDurationMs) else rawPos
        cachedIsPlaying = exoPlayer.isPlaying
    }

    private fun mapState(state: Int): EnginePlaybackState = when (state) {
        Player.STATE_BUFFERING -> EnginePlaybackState.BUFFERING
        Player.STATE_READY -> EnginePlaybackState.READY
        Player.STATE_ENDED -> EnginePlaybackState.ENDED
        else -> EnginePlaybackState.IDLE
    }

    private fun normalizeDuration(raw: Long): Long =
        if (raw == C.TIME_UNSET || raw < 0L) 0L else raw

    private fun normalizePosition(raw: Long): Long =
        if (raw == C.TIME_UNSET || raw < 0L) 0L else raw
}
