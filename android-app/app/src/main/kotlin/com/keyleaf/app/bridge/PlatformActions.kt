package com.keyleaf.app.bridge

import com.keyleaf.core.model.AppTheme
import com.keyleaf.core.model.Lecture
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
    fun copyToClipboard(text: String): Boolean
    fun launchFileExport(suggestedFileName: String, content: String)
    fun onThemeChanged(theme: AppTheme)
    fun restoreAnchor(blockId: String)
    fun deleteAudioDirectory(audioPath: String)
}
