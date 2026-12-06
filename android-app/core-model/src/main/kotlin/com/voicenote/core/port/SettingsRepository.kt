package com.voicenote.core.port

import com.voicenote.core.model.AppSettings
import kotlinx.coroutines.flow.Flow

interface SettingsRepository {
    fun observeSettings(): Flow<AppSettings>
    suspend fun getSettings(): AppSettings
    suspend fun saveSettings(settings: AppSettings)
    suspend fun resetVault(): AppSettings {
        val cleared = getSettings().copy(
            apiKey = "",
            cfAccessClientSecret = "",
            hasApiKey = false,
            hasCfAccess = false,
            vaultStatus = com.voicenote.core.model.VaultStatus.OK,
            clearApiKey = null,
            clearCfAccessSecret = null,
        )
        saveSettings(cleared)
        return cleared
    }
}
