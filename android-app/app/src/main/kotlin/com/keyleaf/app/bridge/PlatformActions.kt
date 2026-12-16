package com.keyleaf.app.bridge

import com.keyleaf.core.model.AppTheme
import com.keyleaf.core.model.AndroidImportProgress
import com.keyleaf.core.model.AndroidSelectedFile
import com.keyleaf.core.model.Lecture
import com.keyleaf.core.model.LectureMedia
import com.keyleaf.core.model.PermissionStatus

enum class PermissionKind(val wireName: String) {
    MICROPHONE("microphone"),
    NOTIFICATIONS("notifications"),
    BATTERY("battery"),
    BLUETOOTH_CONNECT("bluetooth_connect"),
    ALL("all");

    companion object {
        fun fromWire(value: String?): PermissionKind =
            entries.firstOrNull { it.wireName == value } ?: ALL
    }
}

interface PlatformActions {
    fun currentPermissions(): PermissionStatus
    fun isBluetoothConnectGranted(): Boolean = true
    fun requestPermissions(kind: PermissionKind)
    suspend fun importAudio(courseId: String): Lecture? = null
    suspend fun attachMedia(lectureId: String): LectureMedia? = null
    suspend fun selectImportFiles(): List<AndroidSelectedFile> = emptyList()
    fun selectedImportFile(selectionId: String): AndroidSelectedFile? = null
    suspend fun importSelectedAudio(
        courseId: String, selectionId: String, onProgress: (AndroidImportProgress) -> Unit,
    ): Lecture? = null
    suspend fun summarizeSelectedFile(
        selectionId: String, onProgress: (AndroidImportProgress) -> Unit,
    ): String? = null
    suspend fun summarizeSavedImport(audioPath: String, onProgress: (AndroidImportProgress) -> Unit): String? = null
    suspend fun deleteLectureMedia(lectureId: String) = Unit
    fun listLectureMedia(lectureId: String): List<LectureMedia> = emptyList()
    fun findLectureMedia(lectureId: String, mediaId: String): Pair<LectureMedia, String>? = null
    fun openLectureFile(filePath: String, mimeType: String, displayName: String): Boolean = false
    suspend fun summarizeLectureMedia(lectureId: String, mediaId: String): String? = null
    fun lectureMediaSummary(lectureId: String, mediaId: String): String? = null
    fun copyToClipboard(text: String): Boolean
    fun launchFileExport(suggestedFileName: String, content: String)
    fun onThemeChanged(theme: AppTheme)
    fun restoreAnchor(blockId: String)
    fun deleteAudioDirectory(audioPath: String)
}
