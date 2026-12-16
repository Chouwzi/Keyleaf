package com.keyleaf.core.model

import kotlinx.serialization.EncodeDefault
import kotlinx.serialization.ExperimentalSerializationApi
import kotlinx.serialization.KSerializer
import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.SerializationException
import kotlinx.serialization.descriptors.SerialDescriptor
import kotlinx.serialization.descriptors.buildClassSerialDescriptor
import kotlinx.serialization.encodeToString
import kotlinx.serialization.encoding.Decoder
import kotlinx.serialization.encoding.Encoder
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonClassDiscriminator
import kotlinx.serialization.json.JsonDecoder
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonEncoder
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.decodeFromJsonElement
import kotlinx.serialization.json.encodeToJsonElement
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject

// ─── Canonical 4-Frame HostLink Enums & Errors ──────────────────────────────

@Serializable
enum class HostDomain {
    @SerialName("notebook")
    NOTEBOOK,

    @SerialName("capture")
    CAPTURE,

    @SerialName("playback")
    PLAYBACK,

    @SerialName("vault")
    VAULT,
}

@Serializable
enum class HostErrorCode {
    UNSUPPORTED_CAPABILITY,
    VALIDATION_ERROR,
    CONFLICT,
    VAULT_CORRUPTED,
    PERMISSION_DENIED,
    NOT_FOUND,
    NETWORK_ERROR,
    INTERNAL_ERROR,
}

@Serializable
data class HostError(
    val code: HostErrorCode,
    val userMessage: String,
) {
    init {
        require(userMessage.isNotEmpty()) { "HostError userMessage must not be empty" }
    }
}

@Serializable
enum class StatePatchKind {
    @SerialName("reset")
    RESET,

    @SerialName("delta")
    DELTA,
}

@Serializable
enum class TelemetryKind {
    @SerialName("capture")
    CAPTURE,

    @SerialName("playback")
    PLAYBACK,

    @SerialName("caption")
    CAPTION,
}

/**
 * Transient capture lifecycle for HostLink v2 (includes FINALIZING).
 * Persisted LectureStatus remains RECORDING | PAUSED | COMPLETED.
 */
@Serializable
enum class HostCaptureState {
    IDLE,
    RECORDING,
    PAUSED,
    FINALIZING,
}

fun CaptureState.toHostCaptureState(): HostCaptureState = when (this) {
    CaptureState.IDLE -> HostCaptureState.IDLE
    CaptureState.RECORDING -> HostCaptureState.RECORDING
    CaptureState.PAUSED -> HostCaptureState.PAUSED
}

// ─── StudioPreferences, Capabilities & Vault Models ─────────────────────────

@Serializable
enum class NoteSummaryStyle {
    @SerialName("auto")
    AUTO,

    @SerialName("study")
    STUDY,

    @SerialName("meeting")
    MEETING,

    @SerialName("concise")
    CONCISE,

    @SerialName("custom")
    CUSTOM,
}

@Serializable
enum class FinalReviewDepth {
    @SerialName("thorough")
    THOROUGH,

    @SerialName("standard")
    STANDARD,

    @SerialName("off")
    OFF,
}

@Serializable
enum class CapturePace {
    @SerialName("balanced")
    BALANCED,

    @SerialName("fast")
    FAST,
}

@Serializable
data class StudioPreferences(
    val summaryStyle: NoteSummaryStyle = NoteSummaryStyle.AUTO,
    val customSummaryPrompt: String = "",
    val finalReviewDepth: FinalReviewDepth = FinalReviewDepth.THOROUGH,
    val capturePace: CapturePace = CapturePace.BALANCED,
    val micSensitivity: Int = DEFAULT_MIC_SENSITIVITY,
    val noiseSuppression: Boolean = true,
    val autoRecordMeetings: Boolean = true,
    val saveLocalAudioBackup: Boolean = false,
) {
    init {
        require(micSensitivity in MIN_MIC_SENSITIVITY..MAX_MIC_SENSITIVITY) {
            "micSensitivity must be in $MIN_MIC_SENSITIVITY..$MAX_MIC_SENSITIVITY, got $micSensitivity"
        }
        require(customSummaryPrompt.length <= MAX_CUSTOM_SUMMARY_PROMPT_LENGTH) {
            "customSummaryPrompt length must be <= $MAX_CUSTOM_SUMMARY_PROMPT_LENGTH"
        }
    }

    fun applyPatch(patch: StudioPreferencesPatch): StudioPreferences = StudioPreferences(
        summaryStyle = patch.summaryStyle ?: summaryStyle,
        customSummaryPrompt = patch.customSummaryPrompt ?: customSummaryPrompt,
        finalReviewDepth = patch.finalReviewDepth ?: finalReviewDepth,
        capturePace = patch.capturePace ?: capturePace,
        micSensitivity = patch.micSensitivity ?: micSensitivity,
        noiseSuppression = patch.noiseSuppression ?: noiseSuppression,
        autoRecordMeetings = patch.autoRecordMeetings ?: autoRecordMeetings,
        saveLocalAudioBackup = patch.saveLocalAudioBackup ?: saveLocalAudioBackup,
    )

    companion object {
        const val MIN_MIC_SENSITIVITY = 0
        const val MAX_MIC_SENSITIVITY = 100
        const val DEFAULT_MIC_SENSITIVITY = 75
        const val MAX_CUSTOM_SUMMARY_PROMPT_LENGTH = 600
    }
}

@OptIn(ExperimentalSerializationApi::class)
@Serializable
data class StudioPreferencesPatch(
    @EncodeDefault(EncodeDefault.Mode.NEVER)
    val summaryStyle: NoteSummaryStyle? = null,
    @EncodeDefault(EncodeDefault.Mode.NEVER)
    val customSummaryPrompt: String? = null,
    @EncodeDefault(EncodeDefault.Mode.NEVER)
    val finalReviewDepth: FinalReviewDepth? = null,
    @EncodeDefault(EncodeDefault.Mode.NEVER)
    val capturePace: CapturePace? = null,
    @EncodeDefault(EncodeDefault.Mode.NEVER)
    val micSensitivity: Int? = null,
    @EncodeDefault(EncodeDefault.Mode.NEVER)
    val noiseSuppression: Boolean? = null,
    @EncodeDefault(EncodeDefault.Mode.NEVER)
    val autoRecordMeetings: Boolean? = null,
    @EncodeDefault(EncodeDefault.Mode.NEVER)
    val saveLocalAudioBackup: Boolean? = null,
) {
    init {
        if (micSensitivity != null) {
            require(micSensitivity in StudioPreferences.MIN_MIC_SENSITIVITY..StudioPreferences.MAX_MIC_SENSITIVITY) {
                "micSensitivity must be in 0..100, got $micSensitivity"
            }
        }
        if (customSummaryPrompt != null) {
            require(customSummaryPrompt.length <= StudioPreferences.MAX_CUSTOM_SUMMARY_PROMPT_LENGTH) {
                "customSummaryPrompt length must be <= ${StudioPreferences.MAX_CUSTOM_SUMMARY_PROMPT_LENGTH}"
            }
        }
    }
}

@Serializable
data class EndpointConfig(
    val baseUrl: String = "",
    val liveModel: String = AppSettings.DEFAULT_LIVE_MODEL,
    val consolidatorModel: String = AppSettings.DEFAULT_CONSOLIDATOR_MODEL,
    val cfAccessClientId: String = "",
    val thinkingEffortMode: ThinkingEffortMode = ThinkingEffortMode.MODEL_DEFAULT,
    val customThinkingEffort: String = "",
) {
    init { require(customThinkingEffort.length <= 48) }
}

@OptIn(ExperimentalSerializationApi::class)
@Serializable
data class EndpointConfigPatch(
    @EncodeDefault(EncodeDefault.Mode.NEVER)
    val baseUrl: String? = null,
    @EncodeDefault(EncodeDefault.Mode.NEVER)
    val liveModel: String? = null,
    @EncodeDefault(EncodeDefault.Mode.NEVER)
    val consolidatorModel: String? = null,
    @EncodeDefault(EncodeDefault.Mode.NEVER)
    val cfAccessClientId: String? = null,
    @EncodeDefault(EncodeDefault.Mode.NEVER)
    val thinkingEffortMode: ThinkingEffortMode? = null,
    @EncodeDefault(EncodeDefault.Mode.NEVER)
    val customThinkingEffort: String? = null,
) {
    init { require(customThinkingEffort == null || customThinkingEffort.length <= 48) }
}

sealed interface SecretUpdate {
    data object Preserve : SecretUpdate
    data object Clear : SecretUpdate
    data class Overwrite(val value: String) : SecretUpdate {
        init {
            require(value.isNotEmpty()) { "Secret overwrite value must be non-empty" }
        }
    }
}

object WriteOnlySecretsSerializer : KSerializer<WriteOnlySecrets> {
    override val descriptor: SerialDescriptor = buildClassSerialDescriptor("WriteOnlySecrets")

    private val allowedKeys = setOf("apiKey", "cfAccessClientSecret")

    override fun deserialize(decoder: Decoder): WriteOnlySecrets {
        val jsonDecoder = decoder as? JsonDecoder
            ?: throw SerializationException("WriteOnlySecrets requires JSON decoding")
        val element = jsonDecoder.decodeJsonElement()
        val obj = element as? JsonObject
            ?: throw SerializationException("WriteOnlySecrets must be a JSON object")
        for (key in obj.keys) {
            if (key !in allowedKeys) {
                throw SerializationException("Unknown key in WriteOnlySecrets: $key")
            }
        }
        return WriteOnlySecrets(
            apiKey = parseField(obj, "apiKey"),
            cfAccessClientSecret = parseField(obj, "cfAccessClientSecret"),
        )
    }

    override fun serialize(encoder: Encoder, value: WriteOnlySecrets) {
        val jsonEncoder = encoder as? JsonEncoder
            ?: throw SerializationException("WriteOnlySecrets requires JSON encoding")
        val obj = buildJsonObject {
            putField("apiKey", value.apiKey)
            putField("cfAccessClientSecret", value.cfAccessClientSecret)
        }
        jsonEncoder.encodeJsonElement(obj)
    }

    private fun parseField(obj: JsonObject, key: String): SecretUpdate {
        if (!obj.containsKey(key)) return SecretUpdate.Preserve
        val el = obj.getValue(key)
        if (el is JsonNull) return SecretUpdate.Clear
        val prim = el as? JsonPrimitive
            ?: throw SerializationException("WriteOnlySecrets.$key must be a non-empty string or null")
        if (!prim.isString || prim.content.isEmpty()) {
            throw SerializationException("WriteOnlySecrets.$key must be a non-empty string or null")
        }
        return SecretUpdate.Overwrite(prim.content)
    }

    private fun kotlinx.serialization.json.JsonObjectBuilder.putField(key: String, update: SecretUpdate) {
        when (update) {
            SecretUpdate.Preserve -> Unit
            SecretUpdate.Clear -> put(key, JsonNull)
            is SecretUpdate.Overwrite -> put(key, JsonPrimitive(update.value))
        }
    }
}

@Serializable(with = WriteOnlySecretsSerializer::class)
data class WriteOnlySecrets(
    val apiKey: SecretUpdate = SecretUpdate.Preserve,
    val cfAccessClientSecret: SecretUpdate = SecretUpdate.Preserve,
) {
    override fun toString(): String =
        "WriteOnlySecrets(apiKey=${apiKey::class.simpleName}, cfAccessClientSecret=${cfAccessClientSecret::class.simpleName})"
}

/**
 * Lean host capability flags (ZERO nativePlayback or backgroundCapture flags).
 */
@Serializable
data class HostCapabilities(
    val cloudSync: Boolean = false,
    val byokMode: Boolean = true,
    val assistantAvailable: Boolean = false,
)

@Serializable
data class VaultProjection(
    val theme: AppTheme,
    val endpoint: EndpointConfig,
    val hasApiKey: Boolean,
    val hasCfAccess: Boolean,
    val vaultStatus: VaultStatus,
    val preferences: StudioPreferences,
    val capabilities: HostCapabilities,
)

@OptIn(ExperimentalSerializationApi::class)
@Serializable
data class VaultDeltaPatch(
    @EncodeDefault(EncodeDefault.Mode.NEVER)
    val theme: AppTheme? = null,
    @EncodeDefault(EncodeDefault.Mode.NEVER)
    val endpoint: EndpointConfig? = null,
    @EncodeDefault(EncodeDefault.Mode.NEVER)
    val hasApiKey: Boolean? = null,
    @EncodeDefault(EncodeDefault.Mode.NEVER)
    val hasCfAccess: Boolean? = null,
    @EncodeDefault(EncodeDefault.Mode.NEVER)
    val vaultStatus: VaultStatus? = null,
    @EncodeDefault(EncodeDefault.Mode.NEVER)
    val preferences: StudioPreferences? = null,
    @EncodeDefault(EncodeDefault.Mode.NEVER)
    val capabilities: HostCapabilities? = null,
)

// ─── Capture & Playback Models ──────────────────────────────────────────────

@Serializable
enum class CaptureSourceKind {
    @SerialName("mic")
    MIC,

    @SerialName("meeting")
    MEETING,

    @SerialName("system")
    SYSTEM,

    @SerialName("app")
    APP,
}

@Serializable
data class CaptureSourceOption(
    val id: String,
    val label: String,
    val kind: CaptureSourceKind,
) {
    init {
        require(id.isNotEmpty()) { "CaptureSourceOption id must not be empty" }
        require(label.isNotEmpty()) { "CaptureSourceOption label must not be empty" }
    }
}

@OptIn(ExperimentalSerializationApi::class)
@Serializable
data class AbnormalTerminationInfo(
    val occurredAtMs: Long,
    @EncodeDefault(EncodeDefault.Mode.NEVER)
    val lectureId: String? = null,
    val reason: String,
    val oemGuidanceAvailable: Boolean,
) {
    init {
        require(occurredAtMs >= 0L) { "occurredAtMs must be non-negative" }
        require(reason.isNotEmpty()) { "reason must not be empty" }
    }
}

@OptIn(ExperimentalSerializationApi::class)
@Serializable
data class CaptureProjection(
    val lectureId: String? = null,
    val captureState: HostCaptureState = HostCaptureState.IDLE,
    val activeSourceId: String = DEFAULT_MIC_SOURCE_ID,
    val captureSources: List<CaptureSourceOption> = DEFAULT_ANDROID_CAPTURE_SOURCES,
    val pendingChunks: Int = 0,
    val isSilenced: Boolean = false,
    val permissions: PermissionStatus = PermissionStatus(
        microphoneGranted = false,
        notificationsGranted = false,
        batteryUnrestricted = false,
    ),
    @EncodeDefault(EncodeDefault.Mode.NEVER)
    val lastAbnormalTermination: AbnormalTerminationInfo? = null,
) {
    init {
        require(activeSourceId.isNotEmpty()) { "activeSourceId must not be empty" }
        require(pendingChunks >= 0) { "pendingChunks must be non-negative" }
    }

    companion object {
        const val DEFAULT_MIC_SOURCE_ID = "mic_default"
        val DEFAULT_ANDROID_CAPTURE_SOURCES = listOf(
            CaptureSourceOption(
                id = DEFAULT_MIC_SOURCE_ID,
                label = "Microphone",
                kind = CaptureSourceKind.MIC,
            ),
        )
    }
}

@OptIn(ExperimentalSerializationApi::class)
@Serializable
data class CaptureDeltaPatch(
    @EncodeDefault(EncodeDefault.Mode.NEVER)
    val lectureId: String? = null,
    @EncodeDefault(EncodeDefault.Mode.NEVER)
    val captureState: HostCaptureState? = null,
    @EncodeDefault(EncodeDefault.Mode.NEVER)
    val activeSourceId: String? = null,
    @EncodeDefault(EncodeDefault.Mode.NEVER)
    val captureSources: List<CaptureSourceOption>? = null,
    @EncodeDefault(EncodeDefault.Mode.NEVER)
    val pendingChunks: Int? = null,
    @EncodeDefault(EncodeDefault.Mode.NEVER)
    val isSilenced: Boolean? = null,
    @EncodeDefault(EncodeDefault.Mode.NEVER)
    val permissions: PermissionStatus? = null,
    @EncodeDefault(EncodeDefault.Mode.NEVER)
    val lastAbnormalTermination: AbnormalTerminationInfo? = null,
) {
    init {
        if (activeSourceId != null) require(activeSourceId.isNotEmpty()) { "activeSourceId must not be empty" }
        if (pendingChunks != null) require(pendingChunks >= 0) { "pendingChunks must be non-negative" }
    }
}

@OptIn(ExperimentalSerializationApi::class)
@Serializable
data class PlaybackProjection(
    val lectureId: String? = null,
    val durationMs: Long = 0L,
    val isPlaying: Boolean = false,
    val speed: Float = 1.0f,
    val available: Boolean = false,
    @EncodeDefault(EncodeDefault.Mode.NEVER)
    val mediaId: String? = null,
) {
    init {
        require(durationMs >= 0L) { "durationMs must be non-negative" }
        require(speed.isFinite() && speed > 0f) { "speed must be finite and positive" }
    }
}

@OptIn(ExperimentalSerializationApi::class)
@Serializable
data class PlaybackDeltaPatch(
    @EncodeDefault(EncodeDefault.Mode.NEVER)
    val lectureId: String? = null,
    @EncodeDefault(EncodeDefault.Mode.NEVER)
    val durationMs: Long? = null,
    @EncodeDefault(EncodeDefault.Mode.NEVER)
    val isPlaying: Boolean? = null,
    @EncodeDefault(EncodeDefault.Mode.NEVER)
    val speed: Float? = null,
    @EncodeDefault(EncodeDefault.Mode.NEVER)
    val available: Boolean? = null,
) {
    init {
        if (durationMs != null) require(durationMs >= 0L) { "durationMs must be non-negative" }
        if (speed != null) require(speed.isFinite() && speed > 0f) { "speed must be finite and positive" }
    }
}

// ─── Notebook Projection & Assistant Models ─────────────────────────────────

@Serializable
enum class RefinementPhase {
    @SerialName("idle")
    IDLE,

    @SerialName("refining_window")
    REFINING_WINDOW,

    @SerialName("finishing_audio")
    FINISHING_AUDIO,

    @SerialName("deep_review")
    DEEP_REVIEW,

    @SerialName("completed")
    COMPLETED,
}

@Serializable
data class RefinementStatus(
    val lectureId: String? = null,
    val phase: RefinementPhase = RefinementPhase.IDLE,
    val label: String = "",
    val progress: Double = 0.0,
) {
    init {
        require(progress.isFinite() && progress in 0.0..1.0) { "progress must be in 0..1" }
    }
}

@OptIn(ExperimentalSerializationApi::class)
@Serializable
data class QaCitation(
    val label: String,
    @EncodeDefault(EncodeDefault.Mode.NEVER)
    val blockId: String? = null,
    @EncodeDefault(EncodeDefault.Mode.NEVER)
    val audioStartMs: Long? = null,
) {
    init {
        require(label.isNotEmpty()) { "QaCitation label must not be empty" }
        if (audioStartMs != null) require(audioStartMs >= 0L) { "audioStartMs must be non-negative" }
    }
}

@OptIn(ExperimentalSerializationApi::class)
@Serializable
data class QaAppliedEditSummary(
    val actionId: String,
    val summary: String,
    val changedCount: Int,
    @EncodeDefault(EncodeDefault.Mode.NEVER)
    val undone: Boolean? = null,
) {
    init {
        require(actionId.isNotEmpty()) { "actionId must not be empty" }
        require(summary.isNotEmpty()) { "summary must not be empty" }
        require(changedCount >= 0) { "changedCount must be non-negative" }
    }
}

@Serializable
enum class QaRole {
    @SerialName("user")
    USER,

    @SerialName("assistant")
    ASSISTANT,
}

@OptIn(ExperimentalSerializationApi::class)
@Serializable
data class QaTurn(
    val id: String,
    val lectureId: String,
    val role: QaRole,
    val contentMd: String,
    val createdAt: Long,
    @EncodeDefault(EncodeDefault.Mode.NEVER)
    val citations: List<QaCitation>? = null,
    @EncodeDefault(EncodeDefault.Mode.NEVER)
    val appliedEdit: QaAppliedEditSummary? = null,
) {
    init {
        require(id.isNotEmpty()) { "QaTurn id must not be empty" }
        require(lectureId.isNotEmpty()) { "QaTurn lectureId must not be empty" }
    }
}

@OptIn(ExperimentalSerializationApi::class)
@Serializable
data class DocumentProjection(
    val courses: List<Course> = emptyList(),
    val activeCourseId: String? = null,
    val lectures: List<Lecture> = emptyList(),
    val activeLectureId: String? = null,
    val blocks: List<NoteBlock> = emptyList(),
    val revision: Long = 0L,
    val qaTurns: List<QaTurn> = emptyList(),
    val refinement: RefinementStatus = RefinementStatus(),
    @EncodeDefault(EncodeDefault.Mode.NEVER)
    val searchQuery: String? = null,
    @EncodeDefault(EncodeDefault.Mode.NEVER)
    val searchHits: List<SearchHit>? = null,
) {
    init {
        require(revision >= 0L) { "revision must be non-negative" }
    }
}

@OptIn(ExperimentalSerializationApi::class)
@Serializable
data class NotebookDeltaPatch(
    @EncodeDefault(EncodeDefault.Mode.NEVER)
    val lectureId: String? = null,
    @EncodeDefault(EncodeDefault.Mode.NEVER)
    val revision: Long? = null,
    @EncodeDefault(EncodeDefault.Mode.NEVER)
    val mutations: List<BlockDelta>? = null,
    @EncodeDefault(EncodeDefault.Mode.NEVER)
    val courses: List<Course>? = null,
    @EncodeDefault(EncodeDefault.Mode.NEVER)
    val activeCourseId: String? = null,
    @EncodeDefault(EncodeDefault.Mode.NEVER)
    val lectures: List<Lecture>? = null,
    @EncodeDefault(EncodeDefault.Mode.NEVER)
    val activeLectureId: String? = null,
    @EncodeDefault(EncodeDefault.Mode.NEVER)
    val qaTurns: List<QaTurn>? = null,
    @EncodeDefault(EncodeDefault.Mode.NEVER)
    val refinement: RefinementStatus? = null,
    @EncodeDefault(EncodeDefault.Mode.NEVER)
    val searchQuery: String? = null,
    @EncodeDefault(EncodeDefault.Mode.NEVER)
    val searchHits: List<SearchHit>? = null,
) {
    init {
        if (lectureId != null) require(lectureId.isNotEmpty()) { "lectureId must not be empty" }
        if (revision != null) require(revision >= 0L) { "revision must be non-negative" }
    }
}

// ─── Telemetry Payloads ─────────────────────────────────────────────────────

@OptIn(ExperimentalSerializationApi::class)
@Serializable
data class CaptureTelemetryPayload(
    val lectureId: String? = null,
    val captureState: HostCaptureState,
    val elapsedMs: Long,
    val rmsDb: Float,
    val pendingChunks: Int,
    val isSilenced: Boolean,
    @EncodeDefault(EncodeDefault.Mode.NEVER)
    val isSpeechActive: Boolean? = null,
) {
    init {
        require(elapsedMs >= 0L) { "elapsedMs must be non-negative" }
        require(rmsDb.isFinite()) { "rmsDb must be finite" }
        require(pendingChunks >= 0) { "pendingChunks must be non-negative" }
    }
}

@OptIn(ExperimentalSerializationApi::class)
@Serializable
data class PlaybackTelemetryPayload(
    val lectureId: String? = null,
    val positionMs: Long,
    val durationMs: Long,
    val isPlaying: Boolean,
    val speed: Float,
    @EncodeDefault(EncodeDefault.Mode.NEVER)
    val mediaId: String? = null,
) {
    init {
        require(positionMs >= 0L) { "positionMs must be non-negative" }
        require(durationMs >= 0L) { "durationMs must be non-negative" }
        require(speed.isFinite() && speed > 0f) { "speed must be finite and positive" }
    }
}

@Serializable
enum class CaptionSource {
    @SerialName("live_audio")
    LIVE_AUDIO,

    @SerialName("meet_caption")
    MEET_CAPTION,
}

@OptIn(ExperimentalSerializationApi::class)
@Serializable
data class CaptionTelemetryPayload(
    val lectureId: String? = null,
    @EncodeDefault(EncodeDefault.Mode.NEVER)
    val lineId: String? = null,
    @EncodeDefault(EncodeDefault.Mode.NEVER)
    val speaker: String? = null,
    val text: String,
    val timestampMs: Long,
    val source: CaptionSource,
) {
    init {
        require(timestampMs >= 0L) { "timestampMs must be non-negative" }
    }
}

// ─── Typed Intent Payloads ──────────────────────────────────────────────────

@OptIn(ExperimentalSerializationApi::class)
@Serializable
data class NotebookReadyPayload(
    @EncodeDefault(EncodeDefault.Mode.NEVER)
    val anchorBlockId: String? = null,
)

@Serializable
data class CourseIdPayload(
    val courseId: String,
) {
    init {
        require(courseId.isNotEmpty()) { "courseId must not be empty" }
    }
}

@OptIn(ExperimentalSerializationApi::class)
@Serializable
data class SaveCoursePayload(
    @EncodeDefault(EncodeDefault.Mode.NEVER)
    val id: String? = null,
    val title: String,
    val colorHex: String,
    @EncodeDefault(EncodeDefault.Mode.NEVER)
    val glossaryHint: String? = null,
) {
    init {
        require(title.isNotEmpty()) { "title must not be empty" }
        require(colorHex.isNotEmpty()) { "colorHex must not be empty" }
    }
}

@Serializable
data class LectureIdPayload(
    val lectureId: String,
) {
    init {
        require(lectureId.isNotEmpty()) { "lectureId must not be empty" }
    }
}

@Serializable
data class NotebookRenameLecturePayload(
    val lectureId: String,
    val title: String,
) {
    init {
        require(lectureId.isNotEmpty()) { "lectureId must not be empty" }
        require(title.isNotEmpty()) { "title must not be empty" }
    }
}

@OptIn(ExperimentalSerializationApi::class)
@Serializable
data class NotebookEditBlockPayload(
    val lectureId: String,
    val blockId: String,
    @EncodeDefault(EncodeDefault.Mode.NEVER)
    val type: BlockType? = null,
    val contentMd: String,
    @EncodeDefault(EncodeDefault.Mode.NEVER)
    val codeLang: String? = null,
) {
    init {
        require(lectureId.isNotEmpty()) { "lectureId must not be empty" }
        require(blockId.isNotEmpty()) { "blockId must not be empty" }
    }
}

@OptIn(ExperimentalSerializationApi::class)
@Serializable
data class NotebookCreateBlockPayload(
    val lectureId: String,
    @EncodeDefault(EncodeDefault.Mode.NEVER)
    val afterBlockId: String? = null,
    val type: BlockType,
    val contentMd: String,
    @EncodeDefault(EncodeDefault.Mode.NEVER)
    val codeLang: String? = null,
    @EncodeDefault(EncodeDefault.Mode.NEVER)
    val calloutKind: CalloutKind? = null,
) {
    init {
        require(lectureId.isNotEmpty()) { "lectureId must not be empty" }
    }
}

@Serializable
data class NotebookDeleteBlockPayload(
    val lectureId: String,
    val blockId: String,
) {
    init {
        require(lectureId.isNotEmpty()) { "lectureId must not be empty" }
        require(blockId.isNotEmpty()) { "blockId must not be empty" }
    }
}

@Serializable
data class NotebookSearchPayload(
    val query: String,
)

@Serializable
data object NotebookSearchTasksPayload

@Serializable
data class TaskSearchResults(val hits: List<SearchHit>)

@Serializable
data class NotebookExportMarkdownPayload(
    val lectureId: String,
    val mode: ExportMode,
) {
    init {
        require(lectureId.isNotEmpty()) { "lectureId must not be empty" }
    }
}

@Serializable
data class NotebookSaveAnchorPayload(
    val lectureId: String,
    val blockId: String? = null,
) {
    init {
        require(lectureId.isNotEmpty()) { "lectureId must not be empty" }
    }
}

@OptIn(ExperimentalSerializationApi::class)
@JsonClassDiscriminator("action")
@Serializable
sealed interface RunAssistantPayload {
    val lectureId: String

    @Serializable
    @SerialName("ask")
    data class Ask(
        override val lectureId: String,
        val question: String,
    ) : RunAssistantPayload {
        init {
            require(lectureId.isNotEmpty()) { "lectureId must not be empty" }
            require(question.isNotEmpty()) { "question must not be empty" }
        }
    }

    @Serializable
    @SerialName("undoQa")
    data class UndoQa(
        override val lectureId: String,
        val actionId: String,
    ) : RunAssistantPayload {
        init {
            require(lectureId.isNotEmpty()) { "lectureId must not be empty" }
            require(actionId.isNotEmpty()) { "actionId must not be empty" }
        }
    }

    @Serializable
    @SerialName("clearQa")
    data class ClearQa(
        override val lectureId: String,
    ) : RunAssistantPayload {
        init {
            require(lectureId.isNotEmpty()) { "lectureId must not be empty" }
        }
    }

    @Serializable
    @SerialName("polish")
    data class Polish(
        override val lectureId: String,
    ) : RunAssistantPayload {
        init {
            require(lectureId.isNotEmpty()) { "lectureId must not be empty" }
        }
    }

    @Serializable
    @SerialName("rebuild")
    data class Rebuild(
        override val lectureId: String,
    ) : RunAssistantPayload {
        init {
            require(lectureId.isNotEmpty()) { "lectureId must not be empty" }
        }
    }
}

@OptIn(ExperimentalSerializationApi::class)
@Serializable
data class CaptureStartPayload(
    val courseId: String,
    @EncodeDefault(EncodeDefault.Mode.NEVER)
    val title: String? = null,
    @EncodeDefault(EncodeDefault.Mode.NEVER)
    val sourceId: String? = null,
) {
    init {
        require(courseId.isNotEmpty()) { "courseId must not be empty" }
    }
}

@Serializable
data class CaptureSelectSourcePayload(
    val sourceId: String,
) {
    init {
        require(sourceId.isNotEmpty()) { "sourceId must not be empty" }
    }
}

@Serializable
enum class HostPermissionKind {
    @SerialName("microphone")
    MICROPHONE,

    @SerialName("notifications")
    NOTIFICATIONS,

    @SerialName("battery")
    BATTERY,

    @SerialName("all")
    ALL,
}

@Serializable
data class CaptureRequestPermissionsPayload(
    val kind: HostPermissionKind,
)

@OptIn(ExperimentalSerializationApi::class)
@Serializable
data class PlaybackSeekPayload(
    val lectureId: String,
    val positionMs: Long,
    @EncodeDefault(EncodeDefault.Mode.NEVER)
    val mediaId: String? = null,
) {
    init {
        require(lectureId.isNotEmpty()) { "lectureId must not be empty" }
        require(positionMs >= 0L) { "positionMs must be non-negative" }
    }
}

@OptIn(ExperimentalSerializationApi::class)
@Serializable
data class PlaybackTogglePlayPausePayload(
    @EncodeDefault(EncodeDefault.Mode.NEVER)
    val lectureId: String? = null,
    @EncodeDefault(EncodeDefault.Mode.NEVER)
    val mediaId: String? = null,
)

@OptIn(ExperimentalSerializationApi::class)
@Serializable
data class NotebookImportAudioPayload(
    val courseId: String,
    @EncodeDefault(EncodeDefault.Mode.NEVER)
    val lectureId: String? = null,
    @EncodeDefault(EncodeDefault.Mode.NEVER)
    val selection: String? = null,
    @EncodeDefault(EncodeDefault.Mode.NEVER)
    val selectionId: String? = null,
) {
    init {
        require(courseId.isNotBlank())
        require(lectureId == null || lectureId.isNotBlank())
        require(when (selection) {
            null, "pick" -> selectionId == null
            "import", "cancel", "progress" -> !selectionId.isNullOrBlank()
            "summarizeSaved" -> lectureId != null && !selectionId.isNullOrBlank()
            else -> false
        })
    }
}

@Serializable
data class AndroidSelectedFile(val selectionId: String, val name: String, val type: String, val size: Long)

@Serializable
data class AndroidImportProgress(val stage: String, val percent: Int? = null)

@Serializable
data class LectureMedia(val id: String, val title: String, val durationMs: Long?, val mimeType: String)

@Serializable
data class LectureMediaPayload(val lectureId: String, val mediaId: String) {
    init {
        require(lectureId.isNotBlank() && mediaId.isNotBlank())
    }
}

@OptIn(ExperimentalSerializationApi::class)
@Serializable
data class PlaybackSetSpeedPayload(
    @EncodeDefault(EncodeDefault.Mode.NEVER)
    val lectureId: String? = null,
    val speed: Float,
) {
    init {
        require(speed.isFinite() && speed > 0f) { "speed must be finite and positive" }
    }
}

@Serializable
data class VaultSetThemePayload(
    val theme: AppTheme,
)

@OptIn(ExperimentalSerializationApi::class)
@Serializable
data class VaultUpdateEndpointPayload(
    val config: EndpointConfigPatch,
    @EncodeDefault(EncodeDefault.Mode.NEVER)
    val writeOnlySecrets: WriteOnlySecrets? = null,
)

@OptIn(ExperimentalSerializationApi::class)
@Serializable
data class VaultTestEndpointPayload(
    @EncodeDefault(EncodeDefault.Mode.NEVER)
    val config: EndpointConfigPatch? = null,
    @EncodeDefault(EncodeDefault.Mode.NEVER)
    val writeOnlySecrets: WriteOnlySecrets? = null,
)

@Serializable
class VaultResetPayload {
    override fun equals(other: Any?): Boolean = other is VaultResetPayload
    override fun hashCode(): Int = 0
}

// ─── Canonical 4 Wire Frames ────────────────────────────────────────────────

@OptIn(ExperimentalSerializationApi::class)
@JsonClassDiscriminator("frame")
@Serializable
sealed interface HostLinkFrame

@Serializable
@SerialName("intent_req")
data class IntentRequestFrame(
    val intentId: String,
    val domain: HostDomain,
    val op: String,
    val payload: JsonObject,
) : HostLinkFrame {
    init {
        require(intentId.isNotEmpty()) { "intentId must not be empty" }
        require(op.isNotEmpty()) { "op must not be empty" }
    }
}

@OptIn(ExperimentalSerializationApi::class)
@Serializable
@SerialName("intent_res")
data class IntentReplyFrame(
    val intentId: String,
    val ok: Boolean,
    @EncodeDefault(EncodeDefault.Mode.NEVER)
    val data: JsonElement? = null,
    @EncodeDefault(EncodeDefault.Mode.NEVER)
    val error: HostError? = null,
) : HostLinkFrame {
    init {
        require(intentId.isNotEmpty()) { "intentId must not be empty" }
        if (ok) {
            require(error == null) { "IntentReply ok=true must not include error" }
        } else {
            require(error != null) { "IntentReply ok=false must include structured error" }
            require(data == null) { "IntentReply ok=false must not include data" }
        }
    }

    companion object {
        fun success(intentId: String, data: JsonElement? = null): IntentReplyFrame =
            IntentReplyFrame(intentId = intentId, ok = true, data = data, error = null)

        fun failure(intentId: String, code: HostErrorCode, userMessage: String): IntentReplyFrame =
            IntentReplyFrame(
                intentId = intentId,
                ok = false,
                data = null,
                error = HostError(code = code, userMessage = userMessage),
            )
    }
}

@OptIn(ExperimentalSerializationApi::class)
@Serializable
@SerialName("state_patch")
data class StatePatchFrame(
    val kind: StatePatchKind,
    val generation: Long,
    val domain: HostDomain,
    @EncodeDefault(EncodeDefault.Mode.NEVER)
    val revision: Long? = null,
    val patch: JsonObject,
) : HostLinkFrame {
    init {
        require(generation >= 0L) { "generation must be non-negative" }
        if (revision != null) require(revision >= 0L) { "revision must be non-negative" }
    }
}

@Serializable
@SerialName("telemetry")
data class TelemetryFrame(
    val kind: TelemetryKind,
    val payload: JsonObject,
) : HostLinkFrame

// ─── Canonical Operation Names & Strict Codec ───────────────────────────────

object HostIntentOp {
    const val NOTEBOOK_READY = "notebook.ready"
    const val NOTEBOOK_IMPORT_AUDIO = "notebook.importAudio"
    const val NOTEBOOK_LIST_MEDIA = "notebook.listMedia"
    const val NOTEBOOK_OPEN_MEDIA = "notebook.openMedia"
    const val NOTEBOOK_SUMMARIZE_MEDIA = "notebook.summarizeMedia"
    const val NOTEBOOK_SELECT_COURSE = "notebook.selectCourse"
    const val NOTEBOOK_SAVE_COURSE = "notebook.saveCourse"
    const val NOTEBOOK_DELETE_COURSE = "notebook.deleteCourse"
    const val NOTEBOOK_SELECT_LECTURE = "notebook.selectLecture"
    const val NOTEBOOK_DELETE_LECTURE = "notebook.deleteLecture"
    const val NOTEBOOK_RENAME_LECTURE = "notebook.renameLecture"
    const val NOTEBOOK_EDIT_BLOCK = "notebook.editBlock"
    const val NOTEBOOK_CREATE_BLOCK = "notebook.createBlock"
    const val NOTEBOOK_DELETE_BLOCK = "notebook.deleteBlock"
    const val NOTEBOOK_SEARCH = "notebook.search"
    const val NOTEBOOK_SEARCH_TASKS = "notebook.searchTasks"
    const val NOTEBOOK_EXPORT_MARKDOWN = "notebook.exportMarkdown"
    const val NOTEBOOK_SAVE_ANCHOR = "notebook.saveAnchor"
    const val NOTEBOOK_RUN_ASSISTANT = "notebook.runAssistant"

    const val CAPTURE_START = "capture.start"
    const val CAPTURE_PAUSE = "capture.pause"
    const val CAPTURE_RESUME = "capture.resume"
    const val CAPTURE_STOP = "capture.stop"
    const val CAPTURE_SELECT_SOURCE = "capture.selectSource"
    const val CAPTURE_REQUEST_PERMISSIONS = "capture.requestPermissions"

    const val PLAYBACK_SEEK = "playback.seek"
    const val PLAYBACK_TOGGLE_PLAY_PAUSE = "playback.togglePlayPause"
    const val PLAYBACK_SET_SPEED = "playback.setSpeed"

    const val VAULT_SET_THEME = "vault.setTheme"
    const val VAULT_UPDATE_PREFERENCES = "vault.updatePreferences"
    const val VAULT_UPDATE_ENDPOINT = "vault.updateEndpoint"
    const val VAULT_TEST_ENDPOINT = "vault.testEndpoint"
    const val VAULT_RESET = "vault.reset"
}

object HostLinkCodec {
    @OptIn(ExperimentalSerializationApi::class)
    val strictJson: Json = Json {
        encodeDefaults = true
        ignoreUnknownKeys = false
        explicitNulls = true
    }

    /**
     * Decodes a raw JSON string into one of the 4 canonical HostLinkFrames and
     * strictly validates its inner domain payload/patch against the seam schema models.
     */
    fun decodeAndValidate(rawJson: String): HostLinkFrame {
        val frame = strictJson.decodeFromString<HostLinkFrame>(rawJson)
        validateInnerPayload(frame)
        return frame
    }

    fun encodeFrame(frame: HostLinkFrame): String =
        strictJson.encodeToString<HostLinkFrame>(frame)

    fun validateInnerPayload(frame: HostLinkFrame) {
        when (frame) {
            is IntentRequestFrame -> validateIntentRequest(frame)
            is IntentReplyFrame -> Unit
            is StatePatchFrame -> validateStatePatch(frame)
            is TelemetryFrame -> validateTelemetry(frame)
        }
    }

    private fun validateIntentRequest(req: IntentRequestFrame) {
        when (req.domain) {
            HostDomain.NOTEBOOK -> when (req.op) {
                HostIntentOp.NOTEBOOK_READY -> strictJson.decodeFromJsonElement<NotebookReadyPayload>(req.payload)
                HostIntentOp.NOTEBOOK_IMPORT_AUDIO ->
                    strictJson.decodeFromJsonElement<NotebookImportAudioPayload>(req.payload)
                HostIntentOp.NOTEBOOK_LIST_MEDIA ->
                    strictJson.decodeFromJsonElement<LectureIdPayload>(req.payload)
                HostIntentOp.NOTEBOOK_OPEN_MEDIA,
                HostIntentOp.NOTEBOOK_SUMMARIZE_MEDIA,
                -> strictJson.decodeFromJsonElement<LectureMediaPayload>(req.payload)
                HostIntentOp.NOTEBOOK_SELECT_COURSE,
                HostIntentOp.NOTEBOOK_DELETE_COURSE,
                -> strictJson.decodeFromJsonElement<CourseIdPayload>(req.payload)
                HostIntentOp.NOTEBOOK_SAVE_COURSE -> strictJson.decodeFromJsonElement<SaveCoursePayload>(req.payload)
                HostIntentOp.NOTEBOOK_SELECT_LECTURE,
                HostIntentOp.NOTEBOOK_DELETE_LECTURE,
                -> strictJson.decodeFromJsonElement<LectureIdPayload>(req.payload)
                HostIntentOp.NOTEBOOK_RENAME_LECTURE ->
                    strictJson.decodeFromJsonElement<NotebookRenameLecturePayload>(req.payload)
                HostIntentOp.NOTEBOOK_EDIT_BLOCK -> strictJson.decodeFromJsonElement<NotebookEditBlockPayload>(req.payload)
                HostIntentOp.NOTEBOOK_CREATE_BLOCK -> strictJson.decodeFromJsonElement<NotebookCreateBlockPayload>(req.payload)
                HostIntentOp.NOTEBOOK_DELETE_BLOCK -> strictJson.decodeFromJsonElement<NotebookDeleteBlockPayload>(req.payload)
                HostIntentOp.NOTEBOOK_SEARCH -> strictJson.decodeFromJsonElement<NotebookSearchPayload>(req.payload)
                HostIntentOp.NOTEBOOK_SEARCH_TASKS -> strictJson.decodeFromJsonElement<NotebookSearchTasksPayload>(req.payload)
                HostIntentOp.NOTEBOOK_EXPORT_MARKDOWN -> strictJson.decodeFromJsonElement<NotebookExportMarkdownPayload>(req.payload)
                HostIntentOp.NOTEBOOK_SAVE_ANCHOR -> {
                    requireKeys(req.payload, "NotebookSaveAnchorPayload", "lectureId", "blockId")
                    strictJson.decodeFromJsonElement<NotebookSaveAnchorPayload>(req.payload)
                }
                HostIntentOp.NOTEBOOK_RUN_ASSISTANT -> strictJson.decodeFromJsonElement<RunAssistantPayload>(req.payload)
                else -> throw IllegalArgumentException("Unknown notebook op: ${req.op}")
            }
            HostDomain.CAPTURE -> when (req.op) {
                HostIntentOp.CAPTURE_START -> strictJson.decodeFromJsonElement<CaptureStartPayload>(req.payload)
                HostIntentOp.CAPTURE_PAUSE,
                HostIntentOp.CAPTURE_RESUME,
                HostIntentOp.CAPTURE_STOP,
                -> strictJson.decodeFromJsonElement<LectureIdPayload>(req.payload)
                HostIntentOp.CAPTURE_SELECT_SOURCE -> strictJson.decodeFromJsonElement<CaptureSelectSourcePayload>(req.payload)
                HostIntentOp.CAPTURE_REQUEST_PERMISSIONS ->
                    strictJson.decodeFromJsonElement<CaptureRequestPermissionsPayload>(req.payload)
                else -> throw IllegalArgumentException("Unknown capture op: ${req.op}")
            }
            HostDomain.PLAYBACK -> when (req.op) {
                HostIntentOp.PLAYBACK_SEEK -> strictJson.decodeFromJsonElement<PlaybackSeekPayload>(req.payload)
                HostIntentOp.PLAYBACK_TOGGLE_PLAY_PAUSE ->
                    strictJson.decodeFromJsonElement<PlaybackTogglePlayPausePayload>(req.payload)
                HostIntentOp.PLAYBACK_SET_SPEED -> strictJson.decodeFromJsonElement<PlaybackSetSpeedPayload>(req.payload)
                else -> throw IllegalArgumentException("Unknown playback op: ${req.op}")
            }
            HostDomain.VAULT -> when (req.op) {
                HostIntentOp.VAULT_SET_THEME -> strictJson.decodeFromJsonElement<VaultSetThemePayload>(req.payload)
                HostIntentOp.VAULT_UPDATE_PREFERENCES ->
                    strictJson.decodeFromJsonElement<StudioPreferencesPatch>(req.payload)
                HostIntentOp.VAULT_UPDATE_ENDPOINT -> {
                    (req.payload["config"] as? JsonObject)?.let(::validateEndpointThinkingKeys)
                    strictJson.decodeFromJsonElement<VaultUpdateEndpointPayload>(req.payload)
                }
                HostIntentOp.VAULT_TEST_ENDPOINT -> {
                    (req.payload["config"] as? JsonObject)?.let(::validateEndpointThinkingKeys)
                    strictJson.decodeFromJsonElement<VaultTestEndpointPayload>(req.payload)
                }
                HostIntentOp.VAULT_RESET -> strictJson.decodeFromJsonElement<VaultResetPayload>(req.payload)
                else -> throw IllegalArgumentException("Unknown vault op: ${req.op}")
            }
        }
    }

    private fun validateStatePatch(frame: StatePatchFrame) {
        when (frame.domain) {
            HostDomain.NOTEBOOK -> when (frame.kind) {
                StatePatchKind.RESET -> {
                    validateDocumentProjectionRequiredKeys(frame.patch)
                    strictJson.decodeFromJsonElement<DocumentProjection>(frame.patch)
                }
                StatePatchKind.DELTA -> {
                    validateNotebookDeltaNestedKeys(frame.patch)
                    strictJson.decodeFromJsonElement<NotebookDeltaPatch>(frame.patch)
                }
            }
            HostDomain.CAPTURE -> when (frame.kind) {
                StatePatchKind.RESET -> {
                    requireKeys(
                        frame.patch,
                        "CaptureProjection",
                        "lectureId",
                        "captureState",
                        "activeSourceId",
                        "captureSources",
                        "pendingChunks",
                        "isSilenced",
                        "permissions",
                    )
                    strictJson.decodeFromJsonElement<CaptureProjection>(frame.patch)
                }
                StatePatchKind.DELTA -> strictJson.decodeFromJsonElement<CaptureDeltaPatch>(frame.patch)
            }
            HostDomain.PLAYBACK -> when (frame.kind) {
                StatePatchKind.RESET -> {
                    requireKeys(
                        frame.patch,
                        "PlaybackProjection",
                        "lectureId",
                        "durationMs",
                        "isPlaying",
                        "speed",
                        "available",
                    )
                    strictJson.decodeFromJsonElement<PlaybackProjection>(frame.patch)
                }
                StatePatchKind.DELTA -> strictJson.decodeFromJsonElement<PlaybackDeltaPatch>(frame.patch)
            }
            HostDomain.VAULT -> when (frame.kind) {
                StatePatchKind.RESET -> {
                    requireKeys(
                        frame.patch,
                        "VaultProjection",
                        "theme",
                        "endpoint",
                        "hasApiKey",
                        "hasCfAccess",
                        "vaultStatus",
                        "preferences",
                        "capabilities",
                    )
                    validateVaultNestedKeys(frame.patch)
                    strictJson.decodeFromJsonElement<VaultProjection>(frame.patch)
                }
                StatePatchKind.DELTA -> {
                    validateVaultNestedKeys(frame.patch)
                    strictJson.decodeFromJsonElement<VaultDeltaPatch>(frame.patch)
                }
            }
        }
    }

    private fun validateTelemetry(frame: TelemetryFrame) {
        when (frame.kind) {
            TelemetryKind.CAPTURE -> {
                requireKeys(
                    frame.payload,
                    "CaptureTelemetryPayload",
                    "lectureId",
                    "captureState",
                    "elapsedMs",
                    "rmsDb",
                    "pendingChunks",
                    "isSilenced",
                )
                strictJson.decodeFromJsonElement<CaptureTelemetryPayload>(frame.payload)
            }
            TelemetryKind.PLAYBACK -> {
                requireKeys(
                    frame.payload,
                    "PlaybackTelemetryPayload",
                    "lectureId",
                    "positionMs",
                    "durationMs",
                    "isPlaying",
                    "speed",
                )
                strictJson.decodeFromJsonElement<PlaybackTelemetryPayload>(frame.payload)
            }
            TelemetryKind.CAPTION -> {
                requireKeys(
                    frame.payload,
                    "CaptionTelemetryPayload",
                    "lectureId",
                    "text",
                    "timestampMs",
                    "source",
                )
                strictJson.decodeFromJsonElement<CaptionTelemetryPayload>(frame.payload)
            }
        }
    }

    private fun requireKeys(obj: JsonObject, label: String, vararg keys: String) {
        for (key in keys) {
            require(obj.containsKey(key)) { "$label missing required field '$key'" }
        }
    }

    private fun validateCourseRequiredKeys(obj: JsonObject) {
        requireKeys(obj, "Course", "id", "title", "colorHex", "glossaryHint", "createdAt", "updatedAt")
    }

    private fun validateLectureRequiredKeys(obj: JsonObject) {
        requireKeys(
            obj,
            "Lecture",
            "id",
            "courseId",
            "title",
            "startedAt",
            "endedAt",
            "durationMs",
            "audioPath",
            "status",
        )
    }

    private fun validateNoteBlockRequiredKeys(obj: JsonObject) {
        requireKeys(
            obj,
            "NoteBlock",
            "id",
            "lectureId",
            "sortKey",
            "type",
            "contentMd",
            "codeLang",
            "calloutKind",
            "audioStartMs",
            "audioEndMs",
            "status",
            "supersededBy",
            "revision",
            "updatedAt",
        )
    }

    private fun validateRefinementRequiredKeys(obj: JsonObject) {
        requireKeys(obj, "RefinementStatus", "lectureId", "phase", "label", "progress")
    }

    private fun validateDocumentProjectionRequiredKeys(obj: JsonObject) {
        requireKeys(
            obj,
            "DocumentProjection",
            "courses",
            "activeCourseId",
            "lectures",
            "activeLectureId",
            "blocks",
            "revision",
            "qaTurns",
            "refinement",
        )
        (obj["courses"] as? JsonArray)?.forEach { el ->
            (el as? JsonObject)?.let(::validateCourseRequiredKeys)
        }
        (obj["lectures"] as? JsonArray)?.forEach { el ->
            (el as? JsonObject)?.let(::validateLectureRequiredKeys)
        }
        (obj["blocks"] as? JsonArray)?.forEach { el ->
            (el as? JsonObject)?.let(::validateNoteBlockRequiredKeys)
        }
        (obj["refinement"] as? JsonObject)?.let(::validateRefinementRequiredKeys)
    }

    private fun validateNotebookDeltaNestedKeys(obj: JsonObject) {
        (obj["courses"] as? JsonArray)?.forEach { el ->
            (el as? JsonObject)?.let(::validateCourseRequiredKeys)
        }
        (obj["lectures"] as? JsonArray)?.forEach { el ->
            (el as? JsonObject)?.let(::validateLectureRequiredKeys)
        }
        (obj["refinement"] as? JsonObject)?.let(::validateRefinementRequiredKeys)
        (obj["mutations"] as? JsonArray)?.forEach { el ->
            val deltaObj = el as? JsonObject ?: return@forEach
            (deltaObj["block"] as? JsonObject)?.let(::validateNoteBlockRequiredKeys)
            (deltaObj["replacement"] as? JsonObject)?.let(::validateNoteBlockRequiredKeys)
        }
    }

    private fun validateVaultNestedKeys(obj: JsonObject) {
        (obj["endpoint"] as? JsonObject)?.let { ep ->
            requireKeys(ep, "EndpointConfig", "baseUrl", "liveModel", "consolidatorModel", "cfAccessClientId")
            validateEndpointThinkingKeys(ep)
        }
        (obj["preferences"] as? JsonObject)?.let { prefs ->
            requireKeys(
                prefs,
                "StudioPreferences",
                "summaryStyle",
                "customSummaryPrompt",
                "finalReviewDepth",
                "capturePace",
                "micSensitivity",
                "noiseSuppression",
                "autoRecordMeetings",
                "saveLocalAudioBackup",
            )
        }
        (obj["capabilities"] as? JsonObject)?.let { caps ->
            requireKeys(caps, "HostCapabilities", "cloudSync", "byokMode", "assistantAvailable")
        }
    }

    private fun validateEndpointThinkingKeys(endpoint: JsonObject) {
        require(endpoint["thinkingEffortMode"] != JsonNull || !endpoint.containsKey("thinkingEffortMode")) {
            "thinkingEffortMode must not be null"
        }
        require(endpoint["customThinkingEffort"] != JsonNull || !endpoint.containsKey("customThinkingEffort")) {
            "customThinkingEffort must not be null"
        }
    }

    inline fun <reified T> encodeObject(value: T): JsonObject =
        strictJson.encodeToJsonElement(value).jsonObject
}
