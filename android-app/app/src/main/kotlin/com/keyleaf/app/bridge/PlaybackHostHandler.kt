package com.keyleaf.app.bridge

import com.keyleaf.audioplayback.MetadataAwareLecturePlayer
import com.keyleaf.core.model.HostDomain
import com.keyleaf.core.model.HostErrorCode
import com.keyleaf.core.model.HostIntentOp
import com.keyleaf.core.model.HostLinkCodec
import com.keyleaf.core.model.IntentReplyFrame
import com.keyleaf.core.model.IntentRequestFrame
import com.keyleaf.core.model.Lecture
import com.keyleaf.core.model.PlaybackProjection
import com.keyleaf.core.model.PlaybackSeekPayload
import com.keyleaf.core.model.PlaybackSetSpeedPayload
import com.keyleaf.core.model.PlaybackTelemetryPayload
import com.keyleaf.core.model.PlaybackTogglePlayPausePayload
import com.keyleaf.core.model.StatePatchFrame
import com.keyleaf.core.model.StatePatchKind
import com.keyleaf.core.model.TelemetryFrame
import com.keyleaf.core.model.TelemetryKind
import com.keyleaf.core.port.LecturePlayer
import com.keyleaf.core.port.NotebookRepository
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.decodeFromJsonElement

internal class PlaybackHostHandler(
    private val repository: NotebookRepository,
    private val player: LecturePlayer,
    private val sessionStateStore: SessionStateStore,
    private val platformActions: PlatformActions,
    private val emitter: HostBridgeEmitter,
    private val ioDispatcher: CoroutineDispatcher,
) {
    private val json = HostLinkCodec.strictJson
    private data class Attachment(val lectureId: String, val mediaId: String, val durationMs: Long)
    private var playingMedia: Attachment? = null

    private fun mediaIdFor(lectureId: String?): String? =
        playingMedia?.takeIf { it.lectureId == lectureId }?.mediaId

    private fun durationFor(lectureId: String?, playerDurationMs: Long): Long =
        playingMedia?.takeIf { it.lectureId == lectureId }?.durationMs ?: playerDurationMs

    suspend fun buildProjection(): PlaybackProjection {
        val progress = player.progressFlow.value
        val activeLectureId = sessionStateStore.activeLectureId
        val activeAudioAvailable = if (progress.lectureId != null) {
            true
        } else if (activeLectureId != null) {
            withContext(ioDispatcher) {
                runCatching {
                    repository.getLectureSnapshot(activeLectureId).lecture.audioPath.isNotBlank() ||
                        platformActions.listLectureMedia(activeLectureId).any { (it.durationMs ?: 0L) > 0L }
                }.getOrDefault(false)
            }
        } else {
            false
        }
        return PlaybackProjection(
            lectureId = progress.lectureId,
            durationMs = durationFor(progress.lectureId, progress.durationMs),
            isPlaying = progress.isPlaying,
            speed = progress.speed,
            available = activeAudioAvailable,
            mediaId = mediaIdFor(progress.lectureId),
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
            durationMs = durationFor(progress.lectureId, progress.durationMs),
            isPlaying = progress.isPlaying,
            speed = progress.speed,
            mediaId = mediaIdFor(progress.lectureId),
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
        val lectureWithCourse = loadLectureWithCourseTitle(payload.lectureId, payload.mediaId)
        if (rejectStaleSelection(request, payload.lectureId)) return
        if (lectureWithCourse == null) {
            emitter.emitReply(
                IntentReplyFrame.failure(
                    request.intentId,
                    HostErrorCode.NOT_FOUND,
                    "Audio for that session could not be found.",
                ),
            )
            return
        }
        val (lecture, courseTitle) = lectureWithCourse
        playLectureAt(lecture, courseTitle, payload.positionMs.coerceAtLeast(0L), payload.mediaId)
        emitPlaybackReset()
        emitCurrentTelemetry()
        emitter.emitReply(IntentReplyFrame.success(request.intentId))
    }

    private suspend fun handleTogglePlayPause(request: IntentRequestFrame) {
        val payload = json.decodeFromJsonElement<PlaybackTogglePlayPausePayload>(request.payload)
        val lectureId = payload.lectureId?.takeIf { it.isNotBlank() }
        if (lectureId == null) {
            playingMedia = null
            player.stop()
            emitPlaybackReset()
            emitCurrentTelemetry()
            emitter.emitReply(IntentReplyFrame.success(request.intentId))
            return
        }
        if (rejectStaleSelection(request, lectureId)) return
        val currentLectureId = player.progressFlow.value.lectureId
        if (currentLectureId != lectureId || mediaIdFor(lectureId) != payload.mediaId) {
            val lectureWithCourse = loadLectureWithCourseTitle(lectureId, payload.mediaId)
            if (rejectStaleSelection(request, lectureId)) return
            if (lectureWithCourse == null) {
                emitter.emitReply(
                    IntentReplyFrame.failure(
                        request.intentId,
                        HostErrorCode.NOT_FOUND,
                        "Audio for that session could not be found.",
                    ),
                )
                return
            }
            val (lecture, courseTitle) = lectureWithCourse
            playLectureAt(lecture, courseTitle, 0L, payload.mediaId)
        } else {
            player.togglePlayPause()
        }
        emitPlaybackReset()
        emitCurrentTelemetry()
        emitter.emitReply(IntentReplyFrame.success(request.intentId))
    }

    private fun rejectStaleSelection(request: IntentRequestFrame, lectureId: String): Boolean {
        val selected = sessionStateStore.activeLectureId ?: return false
        if (selected == lectureId) return false
        emitter.emitReply(
            IntentReplyFrame.failure(
                request.intentId,
                HostErrorCode.CONFLICT,
                "Open this lecture to play its audio.",
            ),
        )
        return true
    }

    private suspend fun loadLectureWithCourseTitle(lectureId: String, mediaId: String?): Pair<Lecture, String?>? =
        withContext(ioDispatcher) {
            val lecture = try {
                repository.getLectureSnapshot(lectureId).lecture
            } catch (ce: CancellationException) {
                throw ce
            } catch (_: Throwable) {
                return@withContext null
            }
            val courseTitle = try {
                repository.listCourses().firstOrNull { it.id == lecture.courseId }?.title
            } catch (ce: CancellationException) {
                throw ce
            } catch (_: Throwable) {
                null
            }
            if (mediaId == null) {
                if (lecture.audioPath.isBlank()) return@withContext null
                lecture to courseTitle
            } else {
                val (media, path) = platformActions.findLectureMedia(lectureId, mediaId)
                    ?: return@withContext null
                val duration = media.durationMs ?: return@withContext null
                lecture.copy(title = media.title, audioPath = path, durationMs = duration) to courseTitle
            }
        }

    private fun playLectureAt(lecture: Lecture, courseTitle: String?, startMs: Long, mediaId: String?) {
        playingMedia = mediaId?.let { Attachment(lecture.id, it, lecture.durationMs) }
        if (player is MetadataAwareLecturePlayer) {
            player.playAt(
                lectureId = lecture.id,
                audioPath = lecture.audioPath,
                startMs = startMs,
                lectureTitle = lecture.title,
                courseTitle = courseTitle,
            )
        } else {
            player.playAt(lecture.id, lecture.audioPath, startMs)
        }
    }

    private suspend fun handleSetSpeed(request: IntentRequestFrame) {
        val payload = json.decodeFromJsonElement<PlaybackSetSpeedPayload>(request.payload)
        player.setPlaybackSpeed(payload.speed)
        emitPlaybackReset()
        emitCurrentTelemetry()
        emitter.emitReply(IntentReplyFrame.success(request.intentId))
    }
}
