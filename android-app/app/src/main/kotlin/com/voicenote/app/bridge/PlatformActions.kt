package com.voicenote.app.bridge

import com.voicenote.core.model.AppTheme
import com.voicenote.core.model.PermissionStatus

enum class PermissionKind(val wireName: String) {
    MICROPHONE("microphone"),
    NOTIFICATIONS("notifications"),
    BATTERY("battery"),
    ALL("all");

    companion object {
        fun fromWire(value: String?): PermissionKind =
            entries.firstOrNull { it.wireName == value } ?: ALL
    }
}

interface PlatformActions {
    fun currentPermissions(): PermissionStatus
    fun requestPermissions(kind: PermissionKind)
    fun copyToClipboard(text: String): Boolean
    fun launchFileExport(suggestedFileName: String, content: String)
    fun onThemeChanged(theme: AppTheme)
    fun restoreAnchor(blockId: String)
    fun deleteAudioDirectory(audioPath: String)
}
