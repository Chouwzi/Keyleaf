package com.keyleaf.store.settings

import android.content.Context
import androidx.datastore.dataStoreFile
import com.keyleaf.core.model.AppSettings
import com.keyleaf.core.model.StudioPreferences
import com.keyleaf.core.model.StudioPreferencesPatch
import com.keyleaf.core.model.VaultStatus
import com.keyleaf.core.port.SettingsRepository
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.emitAll
import kotlinx.coroutines.flow.flow
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext

class PersistentSettingsRepository internal constructor(
    private val plainStorage: PlainConfigStorage,
    private val secretStorage: SecretVaultStorage,
    private val legacyMigrator: LegacySettingsMigrator? = null,
    isDebugBuild: Boolean = true,
    private val ioDispatcher: CoroutineDispatcher = Dispatchers.IO,
    private val defaultSettings: AppSettings = AppSettings.default(isDebugBuild),
) : SettingsRepository {

    constructor(
        context: Context,
        isDebugBuild: Boolean = true,
        defaultSettings: AppSettings = AppSettings.default(isDebugBuild),
    ) : this(
        plainStorage = DataStorePlainConfigStorage(
            configFile = context.applicationContext.dataStoreFile(PLAIN_CONFIG_FILE_NAME),
            ioDispatcher = Dispatchers.IO,
        ),
        secretStorage = DataStoreTinkSecretVaultStorage(
            vaultFile = context.applicationContext.dataStoreFile(SECRET_VAULT_FILE_NAME),
            aeadProvider = AndroidKeystoreAeadProvider(context.applicationContext),
            ioDispatcher = Dispatchers.IO,
        ),
        legacyMigrator = LegacyEncryptedPrefsMigrator(context.applicationContext, Dispatchers.IO),
        isDebugBuild = isDebugBuild,
        ioDispatcher = Dispatchers.IO,
        defaultSettings = defaultSettings,
    )

    private val mutex = Mutex()
    private val stateFlow = MutableStateFlow(defaultSettings)

    @Volatile
    private var loadedFromStorage = false

    override fun observeSettings(): Flow<AppSettings> = flow {
        ensureLoaded()
        emitAll(stateFlow)
    }

    override suspend fun getSettings(): AppSettings = mutex.withLock {
        val loaded = withContext(ioDispatcher) { loadOrDefault() }
        stateFlow.value = loaded
        loadedFromStorage = true
        loaded
    }

    override suspend fun saveSettings(settings: AppSettings) {
        validateStudioPreferences(settings.preferences)
        mutex.withLock {
            val plain = PlainSettingsConfig.fromAppSettings(settings)
            withContext(ioDispatcher) {
                plainStorage.writeConfig(plain)
            }

            val preserveCorruptedWithoutSecretEdit =
                settings.vaultStatus == VaultStatus.CORRUPTED &&
                    settings.apiKey.isBlank() &&
                    settings.cfAccessClientSecret.isBlank() &&
                    settings.clearApiKey != true &&
                    settings.clearCfAccessSecret != true

            val effective = if (preserveCorruptedWithoutSecretEdit) {
                settings.copy(
                    apiKey = "",
                    cfAccessClientSecret = "",
                    hasApiKey = false,
                    hasCfAccess = false,
                    vaultStatus = VaultStatus.CORRUPTED,
                    clearApiKey = null,
                    clearCfAccessSecret = null,
                )
            } else {
                val writeSecretsResult = runCatching {
                    withContext(ioDispatcher) {
                        secretStorage.writeSecrets(
                            SecretCredentials(
                                apiKey = settings.apiKey,
                                cfAccessClientSecret = settings.cfAccessClientSecret,
                            ),
                        )
                        legacyMigrator?.clearLegacy()
                    }
                }
                if (writeSecretsResult.isSuccess) {
                    settings.copy(
                        hasApiKey = settings.apiKey.isNotBlank(),
                        hasCfAccess = settings.cfAccessClientSecret.isNotBlank(),
                        vaultStatus = VaultStatus.OK,
                        clearApiKey = null,
                        clearCfAccessSecret = null,
                    )
                } else {
                    val err = writeSecretsResult.exceptionOrNull()
                    if (err is CancellationException) throw err
                    // Fail-closed: NEVER fall back to plaintext storage when vault encryption fails
                    settings.copy(
                        apiKey = "",
                        cfAccessClientSecret = "",
                        hasApiKey = false,
                        hasCfAccess = false,
                        vaultStatus = VaultStatus.CORRUPTED,
                        clearApiKey = null,
                        clearCfAccessSecret = null,
                    )
                }
            }

            stateFlow.value = effective
            loadedFromStorage = true
        }
    }

    override suspend fun resetVault(): AppSettings = mutex.withLock {
        val plain = withContext(ioDispatcher) {
            runCatching { plainStorage.readConfig() }.getOrNull()
        }
        val base = plain?.toAppSettings(defaultSettings) ?: defaultSettings
        val resetResult = runCatching {
            withContext(ioDispatcher) {
                secretStorage.resetVault()
                legacyMigrator?.clearLegacy()
            }
        }
        val next = if (resetResult.isSuccess) {
            base.copy(
                apiKey = "",
                cfAccessClientSecret = "",
                hasApiKey = false,
                hasCfAccess = false,
                vaultStatus = VaultStatus.OK,
                clearApiKey = null,
                clearCfAccessSecret = null,
            )
        } else {
            val err = resetResult.exceptionOrNull()
            if (err is CancellationException) throw err
            base.copy(
                apiKey = "",
                cfAccessClientSecret = "",
                hasApiKey = false,
                hasCfAccess = false,
                vaultStatus = VaultStatus.CORRUPTED,
                clearApiKey = null,
                clearCfAccessSecret = null,
            )
        }
        stateFlow.value = next
        loadedFromStorage = true
        next
    }

    suspend fun updatePreferences(patch: StudioPreferencesPatch): AppSettings {
        val current = getSettings()
        val nextPrefs = current.preferences.applyPatch(patch)
        validateStudioPreferences(nextPrefs)
        val updated = current.copy(preferences = nextPrefs)
        saveSettings(updated)
        return getSettings()
    }

    internal suspend fun close() {
        mutex.withLock {
            plainStorage.close()
            secretStorage.close()
        }
    }

    private suspend fun ensureLoaded() {
        if (loadedFromStorage) return
        mutex.withLock {
            if (!loadedFromStorage) {
                val loaded = withContext(ioDispatcher) { loadOrDefault() }
                stateFlow.value = loaded
                loadedFromStorage = true
            }
        }
    }

    private suspend fun loadOrDefault(): AppSettings {
        val plain = runCatching { plainStorage.readConfig() }.getOrNull()
        val secretRead = try {
            secretStorage.readSecrets()
        } catch (ce: CancellationException) {
            throw ce
        } catch (t: Throwable) {
            SecretVaultReadResult.Corrupted(t)
        }

        // One-time read-only migration from legacy EncryptedSharedPreferences whenever the new
        // secret vault is still empty (even if plain config already has non-secret edits).
        val migrator = legacyMigrator
        if (secretRead is SecretVaultReadResult.Empty && migrator != null) {
            val legacyRead = try {
                migrator.readLegacy()
            } catch (ce: CancellationException) {
                throw ce
            } catch (t: Throwable) {
                LegacyMigrationReadResult.Corrupted(t)
            }
            when (legacyRead) {
                LegacyMigrationReadResult.NotPresent -> Unit
                is LegacyMigrationReadResult.Corrupted -> {
                    val base = plain?.toAppSettings(defaultSettings) ?: defaultSettings
                    return base.copy(
                        apiKey = "",
                        cfAccessClientSecret = "",
                        hasApiKey = false,
                        hasCfAccess = false,
                        vaultStatus = VaultStatus.CORRUPTED,
                        clearApiKey = null,
                        clearCfAccessSecret = null,
                    )
                }
                is LegacyMigrationReadResult.Loaded -> {
                    val migrated = legacyRead.settings
                    val effectivePlain = plain ?: PlainSettingsConfig.fromAppSettings(migrated).also {
                        plainStorage.writeConfig(it)
                    }
                    val base = effectivePlain.toAppSettings(defaultSettings)
                    val secretWrite = runCatching {
                        secretStorage.writeSecrets(
                            SecretCredentials(
                                apiKey = migrated.apiKey,
                                cfAccessClientSecret = migrated.cfAccessClientSecret,
                            ),
                        )
                    }
                    return if (secretWrite.isSuccess) {
                        runCatching { migrator.clearLegacy() }
                        base.copy(
                            apiKey = migrated.apiKey,
                            cfAccessClientSecret = migrated.cfAccessClientSecret,
                            hasApiKey = migrated.apiKey.isNotBlank(),
                            hasCfAccess = migrated.cfAccessClientSecret.isNotBlank(),
                            vaultStatus = VaultStatus.OK,
                            clearApiKey = null,
                            clearCfAccessSecret = null,
                        )
                    } else {
                        val err = secretWrite.exceptionOrNull()
                        if (err is CancellationException) throw err
                        base.copy(
                            apiKey = "",
                            cfAccessClientSecret = "",
                            hasApiKey = false,
                            hasCfAccess = false,
                            vaultStatus = VaultStatus.CORRUPTED,
                            clearApiKey = null,
                            clearCfAccessSecret = null,
                        )
                    }
                }
            }
        }

        val base = plain?.toAppSettings(defaultSettings) ?: defaultSettings
        return when (secretRead) {
            SecretVaultReadResult.Empty -> {
                val apiKey = if (plain == null) defaultSettings.apiKey else ""
                val cfSecret = if (plain == null) defaultSettings.cfAccessClientSecret else ""
                base.copy(
                    apiKey = apiKey,
                    cfAccessClientSecret = cfSecret,
                    hasApiKey = apiKey.isNotBlank(),
                    hasCfAccess = cfSecret.isNotBlank(),
                    vaultStatus = VaultStatus.OK,
                    clearApiKey = null,
                    clearCfAccessSecret = null,
                )
            }
            is SecretVaultReadResult.Loaded -> {
                val creds = secretRead.credentials
                base.copy(
                    apiKey = creds.apiKey,
                    cfAccessClientSecret = creds.cfAccessClientSecret,
                    hasApiKey = creds.apiKey.isNotBlank(),
                    hasCfAccess = creds.cfAccessClientSecret.isNotBlank(),
                    vaultStatus = VaultStatus.OK,
                    clearApiKey = null,
                    clearCfAccessSecret = null,
                )
            }
            is SecretVaultReadResult.Corrupted -> {
                base.copy(
                    apiKey = "",
                    cfAccessClientSecret = "",
                    hasApiKey = false,
                    hasCfAccess = false,
                    vaultStatus = VaultStatus.CORRUPTED,
                    clearApiKey = null,
                    clearCfAccessSecret = null,
                )
            }
        }
    }

    companion object {
        internal const val PLAIN_CONFIG_FILE_NAME = "keyleaf_settings_config.json"
        internal const val SECRET_VAULT_FILE_NAME = "keyleaf_secret_vault.bin"

        internal fun validateStudioPreferences(preferences: StudioPreferences) {
            require(
                preferences.micSensitivity in
                    StudioPreferences.MIN_MIC_SENSITIVITY..StudioPreferences.MAX_MIC_SENSITIVITY,
            ) {
                "micSensitivity must be in 0..100, got ${preferences.micSensitivity}"
            }
            require(
                preferences.customSummaryPrompt.length <=
                    StudioPreferences.MAX_CUSTOM_SUMMARY_PROMPT_LENGTH,
            ) {
                "customSummaryPrompt must be <= ${StudioPreferences.MAX_CUSTOM_SUMMARY_PROMPT_LENGTH} characters"
            }
        }
    }
}
