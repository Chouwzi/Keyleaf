package com.voicenote.app.bridge

import com.voicenote.core.model.HostDomain
import com.voicenote.core.model.HostErrorCode
import com.voicenote.core.model.HostIntentOp
import com.voicenote.core.model.HostLinkCodec
import com.voicenote.core.model.IntentReplyFrame
import com.voicenote.core.model.IntentRequestFrame
import com.voicenote.core.model.PlaybackProjection
import com.voicenote.core.model.PlaybackSeekPayload
import com.voicenote.core.model.PlaybackSetSpeedPayload
import com.voicenote.core.model.PlaybackTelemetryPayload
import com.voicenote.core.model.PlaybackTogglePlayPausePayload
import com.voicenote.core.model.StatePatchFrame
import com.voicenote.core.model.StatePatchKind
import com.voicenote.core.model.TelemetryFrame
import com.voicenote.core.model.TelemetryKind
import com.voicenote.core.port.LecturePlayer
import com.voicenote.core.port.NotebookRepository
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.decodeFromJsonElement

internal class PlaybackHostHandler(
    private val repository: NotebookRepository,
    private val player: LecturePlayer,
    private val sessionStateStore: SessionStateStore,
    private val emitter: HostBridgeEmitter,
    private val ioDispatcher: CoroutineDispatcher,
) {
    private val json = HostLinkCodec.strictJson

    suspend fun buildProjection(): PlaybackProjection {
        val progress = player.progressFlow.value
        val activeLectureId = sessionStateStore.activeLectureId
        val activeAudioAvailable = if (progress.lectureId != null) {
            true
        } else if (activeLectureId != null) {
            withContext(ioDispatcher) {
                runCatching {
                    repository.getLectureSnapshot(activeLectureId).lecture.audioPath.isNotBlank()
                }.getOrDefault(false)
            }
        } else {
            false
        }
        return PlaybackProjection(
            lectureId = progress.lectureId,
            durationMs = progress.durationMs,
            isPlaying = progress.isPlaying,
            speed = progress.speed,
            available = activeAudioAvailable,
        )
    }

    suspend fun emitPlaybackReset() {
        val projection = buildProjection()
        emitter.emitStatePatch(
            StatePatchFrame(
                kind = StatePatchKind.RESET,
                generation = emitter.nextGeneration(HostDomain.PLAYBACK),
                domain = HostDomain.PLAYBACK,
                patch = HostLinkCodec.encodeObject(projection),
            ),
        )
    }

    fun emitCurrentTelemetry() {
        val progress = player.progressFlow.value
        val telemetry = PlaybackTelemetryPayload(
            lectureId = progress.lectureId,
            positionMs = progress.positionMs,
            durationMs = progress.durationMs,
            isPlaying = progress.isPlaying,
            speed = progress.speed,
        )
        emitter.emitTelemetry(
            TelemetryFrame(
                kind = TelemetryKind.PLAYBACK,
                payload = HostLinkCodec.encodeObject(telemetry),
            ),
        )
    }

    suspend fun handle(request: IntentRequestFrame) {
        when (request.op) {
            HostIntentOp.PLAYBACK_SEEK -> handleSeek(request)
            HostIntentOp.PLAYBACK_TOGGLE_PLAY_PAUSE -> handleTogglePlayPause(request)
            HostIntentOp.PLAYBACK_SET_SPEED -> handleSetSpeed(request)
            else -> emitter.emitReply(
                IntentReplyFrame.failure(
                    request.intentId,
                    HostErrorCode.VALIDATION_ERROR,
                    "Unsupported playback action.",
                ),
            )
        }
    }

    private suspend fun handleSeek(request: IntentRequestFrame) {
        val payload = json.decodeFromJsonElement<PlaybackSeekPayload>(request.payload)
        val lecture = withContext(ioDispatcher) {
            runCatching { repository.getLectureSnapshot(payload.lectureId).lecture }.getOrNull()
        }
        if (lecture == null) {
            emitter.emitReply(
                IntentReplyFrame.failure(
                    request.intentId,
                    HostErrorCode.NOT_FOUND,
                    "Audio for that session could not be found.",
                ),
            )
            return
        }
        player.playAt(lecture.id, lecture.audioPath, payload.positionMs.coerceAtLeast(0L))
        emitPlaybackReset()
        emitCurrentTelemetry()
        emitter.emitReply(IntentReplyFrame.success(request.intentId))
    }

    private suspend fun handleTogglePlayPause(request: IntentRequestFrame) {
        val payload = json.decodeFromJsonElement<PlaybackTogglePlayPausePayload>(request.payload)
        val lectureId = payload.lectureId?.takeIf { it.isNotBlank() }
        if (lectureId == null) {
            player.stop()
            emitPlaybackReset()
            emitCurrentTelemetry()
            emitter.emitReply(IntentReplyFrame.success(request.intentId))
            return
        }
        val currentLectureId = player.progressFlow.value.lectureId
        if (currentLectureId != lectureId) {
            val lecture = withContext(ioDispatcher) {
                runCatching { repository.getLectureSnapshot(lectureId).lecture }.getOrNull()
            }
            if (lecture == null) {
                emitter.emitReply(
                    IntentReplyFrame.failure(
                        request.intentId,
                        HostErrorCode.NOT_FOUND,
                        "Audio for that session could not be found.",
                    ),
                )
                return
            }
            player.playAt(lecture.id, lecture.audioPath, 0L)
        } else {
            player.togglePlayPause()
        }
        emitPlaybackReset()
        emitCurrentTelemetry()
        emitter.emitReply(IntentReplyFrame.success(request.intentId))
    }

    private suspend fun handleSetSpeed(request: IntentRequestFrame) {
        val payload = json.decodeFromJsonElement<PlaybackSetSpeedPayload>(request.payload)
        player.setPlaybackSpeed(payload.speed)
        emitPlaybackReset()
        emitCurrentTelemetry()
        emitter.emitReply(IntentReplyFrame.success(request.intentId))
    }
}
