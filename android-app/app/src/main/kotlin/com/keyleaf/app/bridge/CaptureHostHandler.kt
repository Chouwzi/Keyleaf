package com.keyleaf.app.bridge

import com.keyleaf.audiocapture.audio.AudioInputDeviceSelector
import com.keyleaf.core.model.AbnormalTerminationInfo
import com.keyleaf.core.model.CaptureDeltaPatch
import com.keyleaf.core.model.CaptureProjection
import com.keyleaf.core.model.CaptureRequestPermissionsPayload
import com.keyleaf.core.model.CaptureSelectSourcePayload
import com.keyleaf.core.model.CaptureSourceOption
import com.keyleaf.core.model.CaptureStartPayload
import com.keyleaf.core.model.CaptureTelemetryPayload
import com.keyleaf.core.model.HostDomain
import com.keyleaf.core.model.HostErrorCode
import com.keyleaf.core.model.HostIntentOp
import com.keyleaf.core.model.HostLinkCodec
import com.keyleaf.core.model.HostPermissionKind
import com.keyleaf.core.model.IntentReplyFrame
import com.keyleaf.core.model.IntentRequestFrame
import com.keyleaf.core.model.LectureIdPayload
import com.keyleaf.core.model.StatePatchFrame
import com.keyleaf.core.model.StatePatchKind
import com.keyleaf.core.model.TelemetryFrame
import com.keyleaf.core.model.TelemetryKind
import com.keyleaf.core.model.toHostCaptureState
import com.keyleaf.core.port.LecturePlayer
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
    private val captureSourcesProvider: () -> List<CaptureSourceOption> = {
        CaptureProjection.DEFAULT_ANDROID_CAPTURE_SOURCES
    },
    private val onSourceSelected: (String) -> Unit = {},
) {
    private val json = HostLinkCodec.strictJson
    private val notificationPromptedInSession = AtomicBoolean(false)

    @Volatile
    private var activeSourceId: String = CaptureProjection.DEFAULT_MIC_SOURCE_ID

    private fun availableCaptureSources(): List<CaptureSourceOption> =
        captureSourcesProvider().ifEmpty { CaptureProjection.DEFAULT_ANDROID_CAPTURE_SOURCES }

    fun buildProjection(): CaptureProjection {
        val status = captureController.audioStatusFlow.value
        val sources = availableCaptureSources()
        val activeSourcePermitted = !isBluetoothSourceId(activeSourceId) ||
            platformActions.isBluetoothConnectGranted()
        val resolvedActiveSourceId = if (activeSourcePermitted && sources.any { it.id == activeSourceId }) {
            activeSourceId
        } else {
            if (activeSourceId != CaptureProjection.DEFAULT_MIC_SOURCE_ID) {
                activeSourceId = CaptureProjection.DEFAULT_MIC_SOURCE_ID
                onSourceSelected(CaptureProjection.DEFAULT_MIC_SOURCE_ID)
            }
            CaptureProjection.DEFAULT_MIC_SOURCE_ID
        }
        return CaptureProjection(
            lectureId = status.lectureId,
            captureState = status.captureState.toHostCaptureState(),
            activeSourceId = resolvedActiveSourceId,
            captureSources = sources,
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
        val availableSources = availableCaptureSources()
        val requestedSource = payload.sourceId?.takeIf { it.isNotBlank() }
        val targetSource = requestedSource ?: activeSourceId
        if (isBluetoothSourceId(targetSource) && !platformActions.isBluetoothConnectGranted()) {
            requestBluetoothConnectAndFallBack(request)
            return
        }
        if (requestedSource != null && availableSources.none { it.id == requestedSource }) {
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
            onSourceSelected(requestedSource)
        } else if (availableSources.none { it.id == activeSourceId }) {
            activeSourceId = CaptureProjection.DEFAULT_MIC_SOURCE_ID
            onSourceSelected(CaptureProjection.DEFAULT_MIC_SOURCE_ID)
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
        if (isBluetoothSourceId(payload.sourceId) && !platformActions.isBluetoothConnectGranted()) {
            requestBluetoothConnectAndFallBack(request)
            return
        }
        val availableSources = availableCaptureSources()
        if (availableSources.none { it.id == payload.sourceId }) {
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
        onSourceSelected(activeSourceId)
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

    private fun requestBluetoothConnectAndFallBack(request: IntentRequestFrame) {
        activeSourceId = CaptureProjection.DEFAULT_MIC_SOURCE_ID
        onSourceSelected(CaptureProjection.DEFAULT_MIC_SOURCE_ID)
        platformActions.requestPermissions(PermissionKind.BLUETOOTH_CONNECT)
        emitCaptureReset()
        emitter.emitReply(
            IntentReplyFrame.failure(
                request.intentId,
                HostErrorCode.PERMISSION_DENIED,
                BLUETOOTH_PERMISSION_REQUIRED_MESSAGE,
            ),
        )
    }

    companion object {
        internal const val BLUETOOTH_PERMISSION_REQUIRED_MESSAGE: String =
            "Allow Bluetooth access to use a wireless headset. Using the built-in microphone for now."

        internal fun isBluetoothSourceId(sourceId: String): Boolean {
            val suffix = when {
                sourceId.startsWith(AudioInputDeviceSelector.BLE_PREFIX) ->
                    sourceId.removePrefix(AudioInputDeviceSelector.BLE_PREFIX)
                sourceId.startsWith(AudioInputDeviceSelector.SCO_PREFIX) ->
                    sourceId.removePrefix(AudioInputDeviceSelector.SCO_PREFIX)
                else -> return false
            }
            val deviceId = suffix.toIntOrNull() ?: return false
            return deviceId > 0 && suffix == deviceId.toString()
        }
    }
}
