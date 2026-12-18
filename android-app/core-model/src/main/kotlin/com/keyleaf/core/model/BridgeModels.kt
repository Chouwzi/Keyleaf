package com.keyleaf.core.model

import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonObject

@Serializable
data class PermissionStatus(
    val microphoneGranted: Boolean,
    val notificationsGranted: Boolean,
    val batteryUnrestricted: Boolean,
)

@Serializable
data class AudioStatusPayload(
    val lectureId: String? = null,
    val captureState: CaptureState,
    val elapsedMs: Long,
    val rmsDb: Float,
    val pendingChunks: Int,
    val isSilenced: Boolean,
) {
    init {
        require(elapsedMs >= 0L) { "elapsedMs must be non-negative" }
        require(rmsDb.isFinite()) { "rmsDb must be finite" }
        require(pendingChunks >= 0) { "pendingChunks must be non-negative" }
    }
}

@Serializable
enum class ExportMode {
    @SerialName("clipboard")
    CLIPBOARD,

    @SerialName("file")
    FILE,
}

@Serializable
data class BridgeEnvelope(
    val type: String,
    val requestId: String? = null,
    val payload: JsonObject,
)

object BridgeMessageType {
    // Kotlin -> WebView (8)
    const val HYDRATE_STATE = "HydrateState"
    const val APPLY_PATCH_OPS = "ApplyPatchOps"
    const val LIVE_TRANSCRIPT = "LiveTranscript"
    const val AUDIO_STATUS = "AudioStatus"
    const val PLAYBACK_PROGRESS = "PlaybackProgress"
    const val SEARCH_RESULTS = "SearchResults"
    const val TEST_CONNECTION_RESULT = "TestConnectionResult"
    const val EXPORT_RESULT = "ExportResult"

    // WebView -> Kotlin (24)
    const val READY = "Ready"
    const val SELECT_COURSE = "SelectCourse"
    const val SAVE_COURSE = "SaveCourse"
    const val DELETE_COURSE = "DeleteCourse"
    const val SELECT_LECTURE = "SelectLecture"
    const val DELETE_LECTURE = "DeleteLecture"
    const val RENAME_LECTURE = "RenameLecture"
    const val START_LECTURE = "StartLecture"
    const val PAUSE_LECTURE = "PauseLecture"
    const val RESUME_LECTURE = "ResumeLecture"
    const val STOP_LECTURE = "StopLecture"
    const val USER_EDIT_BLOCK = "UserEditBlock"
    const val USER_CREATE_BLOCK = "UserCreateBlock"
    const val USER_DELETE_BLOCK = "UserDeleteBlock"
    const val SEEK_AUDIO = "SeekAudio"
    const val TOGGLE_PLAY_PAUSE = "TogglePlayPause"
    const val SET_PLAYBACK_SPEED = "SetPlaybackSpeed"
    const val SEARCH_QUERY = "SearchQuery"
    const val SAVE_SETTINGS = "SaveSettings"
    const val TEST_CONNECTION = "TestConnection"
    const val SET_THEME = "SetTheme"
    const val EXPORT_MARKDOWN = "ExportMarkdown"
    const val SAVE_ANCHOR = "SaveAnchor"
    const val REQUEST_PERMISSIONS = "RequestPermissions"
}

@Serializable
data class HydrateStatePayload(
    val courses: List<Course>,
    val activeCourseId: String? = null,
    val lectures: List<Lecture>,
    val activeLectureId: String? = null,
    val blocks: List<NoteBlock>,
    val revision: Long,
    val theme: AppTheme,
    val settings: AppSettings,
    val audioStatus: AudioStatusPayload,
    val permissions: PermissionStatus,
)

@Serializable
data class ApplyPatchOpsPayload(
    val lectureId: String,
    val revision: Long,
    val mutations: List<BlockDelta>,
)

@Serializable
data class LiveTranscriptPayload(
    val lectureId: String,
    val text: String,
    val timestampMs: Long,
)

@Serializable
data class SearchResultsPayload(
    val query: String,
    val hits: List<SearchHit>,
)

@Serializable
data class ExportResultPayload(
    val ok: Boolean,
    val mode: ExportMode,
    val message: String,
)
