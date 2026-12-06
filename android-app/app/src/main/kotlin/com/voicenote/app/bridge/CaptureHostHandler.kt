package com.voicenote.app.bridge

import com.voicenote.core.model.AbnormalTerminationInfo
import com.voicenote.core.model.CaptureDeltaPatch
import com.voicenote.core.model.CaptureProjection
import com.voicenote.core.model.CaptureRequestPermissionsPayload
import com.voicenote.core.model.CaptureSelectSourcePayload
import com.voicenote.core.model.CaptureStartPayload
import com.voicenote.core.model.CaptureTelemetryPayload
import com.voicenote.core.model.HostDomain
import com.voicenote.core.model.HostErrorCode
import com.voicenote.core.model.HostIntentOp
import com.voicenote.core.model.HostLinkCodec
import com.voicenote.core.model.HostPermissionKind
import com.voicenote.core.model.IntentReplyFrame
import com.voicenote.core.model.IntentRequestFrame
import com.voicenote.core.model.LectureIdPayload
import com.voicenote.core.model.StatePatchFrame
import com.voicenote.core.model.StatePatchKind
import com.voicenote.core.model.TelemetryFrame
import com.voicenote.core.model.TelemetryKind
import com.voicenote.core.model.toHostCaptureState
import com.voicenote.core.port.LecturePlayer
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.decodeFromJsonElement
import kotlinx.serialization.json.put
import java.util.concurrent.atomic.AtomicBoolean

internal class CaptureHostHandler(
    private val captureController: CaptureController,
    private val player: LecturePlayer,
    private val sessionStateStore: SessionStateStore,
    private val platformActions: PlatformActions,
    private val lastAbnormalTerminationProvider: () -> AbnormalTerminationInfo?,
    private val emitter: HostBridgeEmitter,
) {
    private val json = HostLinkCodec.strictJson
    private val notificationPromptedInSession = AtomicBoolean(false)

    @Volatile
    private var activeSourceId: String = CaptureProjection.DEFAULT_MIC_SOURCE_ID

    fun buildProjection(): CaptureProjection {
        val status = captureController.audioStatusFlow.value
        return CaptureProjection(
            lectureId = status.lectureId,
            captureState = status.captureState.toHostCaptureState(),
            activeSourceId = activeSourceId,
            captureSources = CaptureProjection.DEFAULT_ANDROID_CAPTURE_SOURCES,
            pendingChunks = status.pendingChunks,
            isSilenced = status.isSilenced,
            permissions = platformActions.currentPermissions(),
            lastAbnormalTermination = lastAbnormalTerminationProvider(),
        )
    }

    fun emitCaptureReset() {
        val projection = buildProjection()
        emitter.emitStatePatch(
            StatePatchFrame(
                kind = StatePatchKind.RESET,
                generation = emitter.nextGeneration(HostDomain.CAPTURE),
                domain = HostDomain.CAPTURE,
                patch = HostLinkCodec.encodeObject(projection),
            ),
        )
    }

    fun emitCurrentTelemetry() {
        val status = captureController.audioStatusFlow.value
        val telemetry = CaptureTelemetryPayload(
            lectureId = status.lectureId,
            captureState = status.captureState.toHostCaptureState(),
            elapsedMs = status.elapsedMs,
            rmsDb = status.rmsDb,
            pendingChunks = status.pendingChunks,
            isSilenced = status.isSilenced,
        )
        emitter.emitTelemetry(
            TelemetryFrame(
                kind = TelemetryKind.CAPTURE,
                payload = HostLinkCodec.encodeObject(telemetry),
            ),
        )
    }

    suspend fun handle(request: IntentRequestFrame) {
        when (request.op) {
            HostIntentOp.CAPTURE_START -> handleStart(request)
            HostIntentOp.CAPTURE_PAUSE -> handlePause(request)
            HostIntentOp.CAPTURE_RESUME -> handleResume(request)
            HostIntentOp.CAPTURE_STOP -> handleStop(request)
            HostIntentOp.CAPTURE_SELECT_SOURCE -> handleSelectSource(request)
            HostIntentOp.CAPTURE_REQUEST_PERMISSIONS -> handleRequestPermissions(request)
            else -> emitter.emitReply(
                IntentReplyFrame.failure(
                    request.intentId,
                    HostErrorCode.VALIDATION_ERROR,
                    "Unsupported recording action.",
                ),
            )
        }
    }

    private suspend fun handleStart(request: IntentRequestFrame) {
        val payload = json.decodeFromJsonElement<CaptureStartPayload>(request.payload)
        if (captureController.activeLectureId() != null) {
            emitCaptureReset()
            emitter.emitNotebookReset()
            emitter.emitReply(
                IntentReplyFrame.failure(
                    request.intentId,
                    HostErrorCode.CONFLICT,
                    "Recording is already in progress.",
                ),
            )
            return
        }
        val requestedSource = payload.sourceId?.takeIf { it.isNotBlank() }
        if (requestedSource != null && CaptureProjection.DEFAULT_ANDROID_CAPTURE_SOURCES.none { it.id == requestedSource }) {
            emitter.emitReply(
                IntentReplyFrame.failure(
                    request.intentId,
                    HostErrorCode.VALIDATION_ERROR,
                    "Selected audio source is not available.",
                ),
            )
            return
        }
        if (requestedSource != null) {
            activeSourceId = requestedSource
        }

        val perms = platformActions.currentPermissions()
        if (!perms.microphoneGranted) {
            val kind = if (!perms.notificationsGranted) {
                PermissionKind.ALL
            } else {
                PermissionKind.MICROPHONE
            }
            platformActions.requestPermissions(kind)
            emitCaptureReset()
            emitter.emitReply(
                IntentReplyFrame.failure(
                    request.intentId,
                    HostErrorCode.PERMISSION_DENIED,
                    "Allow microphone access to start recording.",
                ),
            )
            return
        }
        if (!perms.notificationsGranted && notificationPromptedInSession.compareAndSet(false, true)) {
            platformActions.requestPermissions(PermissionKind.NOTIFICATIONS)
        }
        player.stop()
        emitter.emitPlaybackReset()

        val lecture = captureController.startLecture(payload.courseId, payload.title)
        sessionStateStore.activeCourseId = payload.courseId
        sessionStateStore.activeLectureId = lecture.id
        emitCaptureReset()
        emitCurrentTelemetry()
        emitter.emitNotebookReset()
        emitter.emitReply(
            IntentReplyFrame.success(
                request.intentId,
                data = buildJsonObject { put("lectureId", lecture.id) },
            ),
        )
    }

    private suspend fun handlePause(request: IntentRequestFrame) {
        val payload = json.decodeFromJsonElement<LectureIdPayload>(request.payload)
        captureController.pauseLecture(payload.lectureId)
        emitCaptureReset()
        emitCurrentTelemetry()
        emitter.emitNotebookReset()
        emitter.emitReply(IntentReplyFrame.success(request.intentId))
    }

    private suspend fun handleResume(request: IntentRequestFrame) {
        val payload = json.decodeFromJsonElement<LectureIdPayload>(request.payload)
        captureController.resumeLecture(payload.lectureId)
        emitCaptureReset()
        emitCurrentTelemetry()
        emitter.emitNotebookReset()
        emitter.emitReply(IntentReplyFrame.success(request.intentId))
    }

    private suspend fun handleStop(request: IntentRequestFrame) {
        val payload = json.decodeFromJsonElement<LectureIdPayload>(request.payload)
        captureController.stopLecture(payload.lectureId)
        emitCaptureReset()
        emitCurrentTelemetry()
        emitter.emitNotebookReset()
        emitter.emitReply(IntentReplyFrame.success(request.intentId))
    }

    private fun handleSelectSource(request: IntentRequestFrame) {
        val payload = json.decodeFromJsonElement<CaptureSelectSourcePayload>(request.payload)
        if (CaptureProjection.DEFAULT_ANDROID_CAPTURE_SOURCES.none { it.id == payload.sourceId }) {
            emitter.emitReply(
                IntentReplyFrame.failure(
                    request.intentId,
                    HostErrorCode.VALIDATION_ERROR,
                    "Selected audio source is not available.",
                ),
            )
            return
        }
        activeSourceId = payload.sourceId
        val delta = CaptureDeltaPatch(activeSourceId = activeSourceId)
        emitter.emitStatePatch(
            StatePatchFrame(
                kind = StatePatchKind.DELTA,
                generation = emitter.currentGeneration(HostDomain.CAPTURE),
                domain = HostDomain.CAPTURE,
                patch = HostLinkCodec.encodeObject(delta),
            ),
        )
        emitter.emitReply(IntentReplyFrame.success(request.intentId))
    }

    private fun handleRequestPermissions(request: IntentRequestFrame) {
        val payload = json.decodeFromJsonElement<CaptureRequestPermissionsPayload>(request.payload)
        val kind = when (payload.kind) {
            HostPermissionKind.MICROPHONE -> PermissionKind.MICROPHONE
            HostPermissionKind.NOTIFICATIONS -> PermissionKind.NOTIFICATIONS
            HostPermissionKind.BATTERY -> PermissionKind.BATTERY
            HostPermissionKind.ALL -> PermissionKind.ALL
        }
        platformActions.requestPermissions(kind)
        emitCaptureReset()
        emitter.emitReply(IntentReplyFrame.success(request.intentId))
    }
}
