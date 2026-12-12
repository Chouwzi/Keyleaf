package com.keyleaf.store.settings

import androidx.datastore.core.InterProcessCoordinator
import androidx.datastore.core.ReadScope
import androidx.datastore.core.Serializer
import androidx.datastore.core.Storage
import androidx.datastore.core.StorageConnection
import androidx.datastore.core.WriteScope
import com.keyleaf.core.model.AppSettings
import com.keyleaf.core.model.AppTheme
import com.keyleaf.core.model.CapturePace
import com.keyleaf.core.model.FinalReviewDepth
import com.keyleaf.core.model.NoteSummaryStyle
import com.keyleaf.core.model.StudioPreferences
import com.keyleaf.core.model.StudioPreferencesPatch
import com.keyleaf.core.model.ThinkingEffortMode
import com.keyleaf.core.model.VaultStatus
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.test.runTest
import org.junit.Rule
import org.junit.rules.TemporaryFolder
import java.io.File
import java.io.IOException
import java.security.KeyStoreException
import javax.crypto.AEADBadTagException
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertIs
import kotlin.test.assertTrue

class PersistentSettingsRepositoryTest {

    @get:Rule
    val tempFolder = TemporaryFolder()

    @Test
    fun returnsDebugOrReleaseDefaultsWhenStorageIsEmpty() = runTest {
        val debugRepo = PersistentSettingsRepository(
            plainStorage = InMemoryPlainConfigStorage(),
            secretStorage = InMemorySecretVaultStorage(),
            isDebugBuild = true,
        )
        val debugSettings = debugRepo.getSettings()
        assertEquals(AppSettings.DEFAULT_BASE_URL, debugSettings.baseUrl)
        assertEquals(AppSettings.DEFAULT_API_KEY, debugSettings.apiKey)
        assertEquals(true, debugSettings.hasApiKey)
        assertEquals(false, debugSettings.hasCfAccess)
        assertEquals(VaultStatus.OK, debugSettings.vaultStatus)
        assertEquals(debugSettings, debugRepo.observeSettings().first())

        val releaseRepo = PersistentSettingsRepository(
            plainStorage = InMemoryPlainConfigStorage(),
            secretStorage = InMemorySecretVaultStorage(),
            isDebugBuild = false,
        )
        val releaseSettings = releaseRepo.getSettings()
        assertEquals("", releaseSettings.baseUrl)
        assertEquals("", releaseSettings.apiKey)
        assertEquals(false, releaseSettings.hasApiKey)
        assertEquals(false, releaseSettings.hasCfAccess)
        assertEquals(VaultStatus.OK, releaseSettings.vaultStatus)
    }

    @Test
    fun splitDataStoreTinkPersistsEncryptedSecretsSeparatelyFromPlainConfigAcrossReinstantiation() = runTest {
        val plainFile = File(tempFolder.root, "keyleaf_settings_config.json")
        val vaultFile = File(tempFolder.root, "keyleaf_secret_vault.bin")
        val aeadProvider = JvmTinkAeadProvider()

        val repo1 = PersistentSettingsRepository(
            plainStorage = DataStorePlainConfigStorage(plainFile),
            secretStorage = DataStoreTinkSecretVaultStorage(vaultFile, aeadProvider),
            isDebugBuild = false,
        )

        val updated = AppSettings(
            baseUrl = "https://notes.myserver.internal/v1",
            apiKey = "secret-token-xyz",
            liveModel = "gemini-4-hydrogen-low",
            consolidatorModel = "gemini-4-hydrogen-high",
            cfAccessClientId = "cf-id-001",
            cfAccessClientSecret = "cf-secret-999",
            theme = AppTheme.DARK,
            thinkingEffortMode = ThinkingEffortMode.CUSTOM,
            customThinkingEffort = "xhigh",
        )
        repo1.saveSettings(updated)

        // Verify plain config file contains non-secrets ONLY and ZERO secret values
        val plainDiskText = plainFile.readText(Charsets.UTF_8)
        assertTrue(plainDiskText.contains("https://notes.myserver.internal/v1"))
        assertTrue(plainDiskText.contains("cf-id-001"))
        assertFalse(plainDiskText.contains("secret-token-xyz"), "Plain DataStore must never contain apiKey")
        assertFalse(plainDiskText.contains("cf-secret-999"), "Plain DataStore must never contain cfAccessClientSecret")

        // Verify encrypted Tink vault file does NOT contain plaintext secrets
        val vaultDiskBytes = vaultFile.readBytes()
        val vaultDiskLatin1 = vaultDiskBytes.toString(Charsets.ISO_8859_1)
        assertTrue(vaultDiskBytes.isNotEmpty())
        assertFalse(vaultDiskLatin1.contains("secret-token-xyz"), "Encrypted vault file must not store plaintext apiKey")
        assertFalse(vaultDiskLatin1.contains("cf-secret-999"), "Encrypted vault file must not store plaintext cf secret")

        val observed = repo1.observeSettings().first()
        assertEquals(VaultStatus.OK, observed.vaultStatus)
        assertEquals(true, observed.hasApiKey)
        assertEquals(true, observed.hasCfAccess)
        repo1.close()

        val repo2 = PersistentSettingsRepository(
            plainStorage = DataStorePlainConfigStorage(plainFile),
            secretStorage = DataStoreTinkSecretVaultStorage(vaultFile, aeadProvider),
            isDebugBuild = false,
        )
        val loaded = repo2.getSettings()
        assertEquals("https://notes.myserver.internal/v1", loaded.baseUrl)
        assertEquals("secret-token-xyz", loaded.apiKey)
        assertEquals("gemini-4-hydrogen-high", loaded.consolidatorModel)
        assertEquals("cf-id-001", loaded.cfAccessClientId)
        assertEquals("cf-secret-999", loaded.cfAccessClientSecret)
        assertEquals(AppTheme.DARK, loaded.theme)
        assertEquals(ThinkingEffortMode.CUSTOM, loaded.thinkingEffortMode)
        assertEquals("xhigh", loaded.customThinkingEffort)
        assertEquals(true, loaded.hasApiKey)
        assertEquals(true, loaded.hasCfAccess)
        assertEquals(VaultStatus.OK, loaded.vaultStatus)
        assertFalse(loaded.toString().contains("secret-token-xyz"))
        assertFalse(loaded.toString().contains("cf-secret-999"))
        assertTrue(loaded.toString().contains("***"))
        repo2.close()
    }

    @Test
    fun tinkDecryptionFailureFailsClosedPreservingNonSecretsAndRecoversViaResetOrOverwrite() = runTest {
        val plainFile = File(tempFolder.root, "plain_corrupt_test.json")
        val vaultFile = File(tempFolder.root, "vault_corrupt_test.bin")
        val aeadProvider = JvmTinkAeadProvider()

        val repo1 = PersistentSettingsRepository(
            plainStorage = DataStorePlainConfigStorage(plainFile),
            secretStorage = DataStoreTinkSecretVaultStorage(vaultFile, aeadProvider),
            isDebugBuild = false,
        )
        repo1.saveSettings(
            AppSettings(
                baseUrl = "https://classroom.example.edu/v1",
                apiKey = "sk-original-secret",
                liveModel = "gemini-4-hydrogen-low",
                consolidatorModel = "gemini-4-hydrogen-medium",
                cfAccessClientId = "cf-client-keep",
                cfAccessClientSecret = "cf-secret-keep",
                theme = AppTheme.DARK,
            ),
        )
        repo1.close()

        // Simulate Android Keystore key invalidation (Tink AEADBadTagException on decrypt)
        aeadProvider.rotateKeyWithoutReencrypting()

        val repo2 = PersistentSettingsRepository(
            plainStorage = DataStorePlainConfigStorage(plainFile),
            secretStorage = DataStoreTinkSecretVaultStorage(vaultFile, aeadProvider),
            isDebugBuild = false,
        )
        val corrupted = repo2.getSettings()
        assertEquals(VaultStatus.CORRUPTED, corrupted.vaultStatus)
        assertEquals("", corrupted.apiKey)
        assertEquals("", corrupted.cfAccessClientSecret)
        assertEquals(false, corrupted.hasApiKey)
        assertEquals(false, corrupted.hasCfAccess)
        // Non-secret config MUST remain intact
        assertEquals("https://classroom.example.edu/v1", corrupted.baseUrl)
        assertEquals("cf-client-keep", corrupted.cfAccessClientId)
        assertEquals(AppTheme.DARK, corrupted.theme)

        // Updating theme while corrupted must preserve CORRUPTED status without silently clearing warning
        repo2.saveSettings(corrupted.copy(theme = AppTheme.LIGHT))
        val afterThemeToggle = repo2.getSettings()
        assertEquals(AppTheme.LIGHT, afterThemeToggle.theme)
        assertEquals(VaultStatus.CORRUPTED, afterThemeToggle.vaultStatus)
        assertEquals("https://classroom.example.edu/v1", afterThemeToggle.baseUrl)

        // Recovery 1: resetVault() heals vault while preserving non-secret settings
        val reset = repo2.resetVault()
        assertEquals(VaultStatus.OK, reset.vaultStatus)
        assertEquals(false, reset.hasApiKey)
        assertEquals(false, reset.hasCfAccess)
        assertEquals("https://classroom.example.edu/v1", reset.baseUrl)
        assertEquals("cf-client-keep", reset.cfAccessClientId)
        assertEquals(AppTheme.LIGHT, reset.theme)
        assertTrue(aeadProvider.resetCount >= 1)

        // Tamper vault bytes directly to simulate ciphertext corruption, then recover via credential overwrite
        repo2.close()
        vaultFile.writeBytes(byteArrayOf(0x01, 0x02, 0x03, 0x04, 0x05, 0x06))

        val repo3 = PersistentSettingsRepository(
            plainStorage = DataStorePlainConfigStorage(plainFile),
            secretStorage = DataStoreTinkSecretVaultStorage(vaultFile, aeadProvider),
            isDebugBuild = false,
        )
        val tampered = repo3.getSettings()
        assertEquals(VaultStatus.CORRUPTED, tampered.vaultStatus)
        assertEquals("https://classroom.example.edu/v1", tampered.baseUrl)

        // Recovery 2: overwriting with new credentials recreates encrypted vault cleanly
        repo3.saveSettings(tampered.copy(apiKey = "sk-recovered-key", vaultStatus = VaultStatus.OK))
        val healed = repo3.getSettings()
        assertEquals(VaultStatus.OK, healed.vaultStatus)
        assertEquals("sk-recovered-key", healed.apiKey)
        assertEquals(true, healed.hasApiKey)
        assertEquals("https://classroom.example.edu/v1", healed.baseUrl)
        repo3.close()
    }

    @Test
    fun oneTimeLegacyMigrationCopiesSettingsIntoSplitStoresAndClearsLegacy() = runTest {
        val plain = InMemoryPlainConfigStorage()
        val secrets = InMemorySecretVaultStorage()
        val legacySettings = AppSettings(
            baseUrl = "https://legacy.example.com/v1",
            apiKey = "sk-legacy-key",
            liveModel = "gemini-4-hydrogen-low",
            consolidatorModel = "gemini-4-hydrogen-medium",
            cfAccessClientId = "legacy-cf-id",
            cfAccessClientSecret = "legacy-cf-secret",
            theme = AppTheme.DARK,
        )
        val migrator = InMemoryLegacySettingsMigrator(LegacyMigrationReadResult.Loaded(legacySettings))

        val repo = PersistentSettingsRepository(
            plainStorage = plain,
            secretStorage = secrets,
            legacyMigrator = migrator,
            isDebugBuild = false,
        )

        val firstRead = repo.getSettings()
        assertEquals("https://legacy.example.com/v1", firstRead.baseUrl)
        assertEquals("sk-legacy-key", firstRead.apiKey)
        assertEquals("legacy-cf-secret", firstRead.cfAccessClientSecret)
        assertEquals(AppTheme.DARK, firstRead.theme)
        assertEquals(VaultStatus.OK, firstRead.vaultStatus)
        assertEquals(1, migrator.readCalls)
        assertEquals(1, migrator.clearCalls)

        // Subsequent reads use split stores and never re-run legacy migration
        val secondRead = repo.getSettings()
        assertEquals("sk-legacy-key", secondRead.apiKey)
        assertEquals(1, migrator.readCalls)
    }

    @Test
    fun corruptedLegacyMigrationFailsClosedAndClearsOnResetVault() = runTest {
        val plain = InMemoryPlainConfigStorage()
        val secrets = InMemorySecretVaultStorage()
        val migrator = InMemoryLegacySettingsMigrator(
            LegacyMigrationReadResult.Corrupted(AEADBadTagException("Keystore wiped")),
        )
        val repo = PersistentSettingsRepository(
            plainStorage = plain,
            secretStorage = secrets,
            legacyMigrator = migrator,
            isDebugBuild = false,
        )

        val loaded = repo.getSettings()
        assertEquals(VaultStatus.CORRUPTED, loaded.vaultStatus)
        assertEquals("", loaded.apiKey)
        assertEquals(false, loaded.hasApiKey)
        assertEquals(0, migrator.clearCalls)

        val reset = repo.resetVault()
        assertEquals(VaultStatus.OK, reset.vaultStatus)
        assertEquals(1, migrator.clearCalls)
        assertEquals(1, secrets.resetCount)
    }

    @Test
    fun keystoreWriteFailureFailsClosedWithoutWritingPlaintextSecrets() = runTest {
        val plain = InMemoryPlainConfigStorage()
        val secrets = InMemorySecretVaultStorage().apply {
            failWritesWith = KeyStoreException("TEE unavailable")
        }
        val repo = PersistentSettingsRepository(
            plainStorage = plain,
            secretStorage = secrets,
            isDebugBuild = false,
        )

        repo.saveSettings(
            AppSettings(
                baseUrl = "https://notes.example.com/v1",
                apiKey = "sk-must-not-leak",
                theme = AppTheme.DARK,
            ),
        )

        val state = repo.observeSettings().first()
        assertEquals(VaultStatus.CORRUPTED, state.vaultStatus)
        assertEquals("", state.apiKey)
        assertEquals(false, state.hasApiKey)
        assertEquals("https://notes.example.com/v1", plain.config?.baseUrl)
        assertEquals(AppTheme.DARK, plain.config?.theme)
        assertEquals(null, secrets.credentials)
    }

    @Test
    fun corruptPlainConfigJsonFallsBackSafelyToDefaultsWithoutBreakingSecrets() = runTest {
        val plainFile = File(tempFolder.root, "corrupt_plain.json")
        val vaultFile = File(tempFolder.root, "valid_vault.bin")
        plainFile.writeText("{not valid json!!!")
        val aeadProvider = JvmTinkAeadProvider()

        val repo = PersistentSettingsRepository(
            plainStorage = DataStorePlainConfigStorage(plainFile),
            secretStorage = DataStoreTinkSecretVaultStorage(vaultFile, aeadProvider),
            isDebugBuild = false,
        )
        val loaded = repo.getSettings()
        assertEquals("", loaded.baseUrl)
        assertEquals("", loaded.apiKey)
        assertEquals(VaultStatus.OK, loaded.vaultStatus)
        repo.close()
    }

    @Test
    fun nullOrUnknownThinkingModeUsesDefaultWithoutWipingExistingCredentials() = runTest {
        val plainFile = File(tempFolder.root, "unknown_thinking_config.json")
        val vaultFile = File(tempFolder.root, "unknown_thinking_vault.bin")
        plainFile.writeText(
            """{"baseUrl":"https://notes.example/v1","liveModel":"gemini-4-hydrogen-low","consolidatorModel":"gemini-4-hydrogen-medium","cfAccessClientId":"","theme":"light","thinkingEffortMode":"xhigh","customThinkingEffort":null}""",
        )
        val aeadProvider = JvmTinkAeadProvider()
        val secretStorage = DataStoreTinkSecretVaultStorage(vaultFile, aeadProvider)
        secretStorage.writeSecrets(SecretCredentials(apiKey = "keep-me"))
        val repository = PersistentSettingsRepository(
            plainStorage = DataStorePlainConfigStorage(plainFile),
            secretStorage = secretStorage,
            isDebugBuild = false,
        )
        val loaded = repository.getSettings()
        assertEquals("https://notes.example/v1", loaded.baseUrl)
        assertEquals("keep-me", loaded.apiKey)
        assertEquals(ThinkingEffortMode.MODEL_DEFAULT, loaded.thinkingEffortMode)
        assertEquals("", loaded.customThinkingEffort)
        repository.close()
    }

    @Test
    fun constructorDoesNotPerformEagerStorageReadAndObserveSettingsLoadsLazily() = runTest {
        val plain = InMemoryPlainConfigStorage(
            PlainSettingsConfig(
                baseUrl = "https://custom.example/v1",
                liveModel = AppSettings.DEFAULT_LIVE_MODEL,
                consolidatorModel = AppSettings.DEFAULT_CONSOLIDATOR_MODEL,
                cfAccessClientId = "",
                theme = AppTheme.DARK,
            ),
        )
        val secrets = InMemorySecretVaultStorage(SecretCredentials(apiKey = "sk-lazy"))

        val repo = PersistentSettingsRepository(
            plainStorage = plain,
            secretStorage = secrets,
            isDebugBuild = false,
        )
        assertEquals(0, plain.readCount)
        assertEquals(0, secrets.readCount)

        val observed = repo.observeSettings().first()
        assertEquals(1, plain.readCount)
        assertEquals(1, secrets.readCount)
        assertEquals("https://custom.example/v1", observed.baseUrl)
        assertEquals("sk-lazy", observed.apiKey)
        assertEquals(AppTheme.DARK, observed.theme)
        assertEquals(VaultStatus.OK, observed.vaultStatus)
    }

    @Test
    fun transientIoExceptionDuringWriteSecretsPreservesExistingVaultAndDoesNotResetKeyset() = runTest {
        val vaultFile = File(tempFolder.root, "vault_enospc_test.bin")
        val aeadProvider = JvmTinkAeadProvider()
        var failNextWriteWithEnospc = false

        val vault = DataStoreTinkSecretVaultStorage(
            vaultFile = vaultFile,
            aeadProvider = aeadProvider,
            storageFactory = { ser: Serializer<SecretCredentials?>, produceFile: () -> File ->
                val delegate = AtomicNioFileStorage(serializer = ser, produceFile = produceFile)
                object : Storage<SecretCredentials?> {
                    override fun createConnection(): StorageConnection<SecretCredentials?> {
                        val conn = delegate.createConnection()
                        return object : StorageConnection<SecretCredentials?> by conn {
                            override val coordinator: InterProcessCoordinator
                                get() = conn.coordinator

                            override suspend fun <R> readScope(
                                block: suspend ReadScope<SecretCredentials?>.(locked: Boolean) -> R,
                            ): R = conn.readScope(block)

                            override suspend fun writeScope(
                                block: suspend WriteScope<SecretCredentials?>.() -> Unit,
                            ) {
                                if (failNextWriteWithEnospc) {
                                    throw IOException("No space left on device")
                                }
                                conn.writeScope(block)
                            }
                        }
                    }
                }
            },
        )

        vault.writeSecrets(SecretCredentials(apiKey = "sk-precious-vault-key", cfAccessClientSecret = "cf-precious"))
        assertTrue(vaultFile.exists())
        assertEquals(0, aeadProvider.resetCount)

        // Simulate transient disk-full IOException on subsequent write
        failNextWriteWithEnospc = true
        assertFailsWith<IOException> {
            vault.writeSecrets(SecretCredentials(apiKey = "sk-new-key"))
        }
        assertEquals(0, aeadProvider.resetCount, "Transient IOException must NEVER reset Keystore keyset")
        assertTrue(vaultFile.exists(), "Transient IOException must NEVER delete an existing valid vault file")

        // Clearing transient disk fault still decrypts the original vaulted secrets intact
        failNextWriteWithEnospc = false
        val readBack = assertIs<SecretVaultReadResult.Loaded>(vault.readSecrets())
        assertEquals("sk-precious-vault-key", readBack.credentials.apiKey)
        assertEquals("cf-precious", readBack.credentials.cfAccessClientSecret)
        vault.close()
    }

    @Test
    fun corruptedLegacyVaultRemainsCorruptedAfterThemeToggleAndRetriesPartialMigrationFailure() = runTest {
        // 1. Corrupted legacy vault must stay CORRUPTED even after user toggles theme (writing plainStorage)
        val plain1 = InMemoryPlainConfigStorage()
        val secrets1 = InMemorySecretVaultStorage()
        val corruptedMigrator = InMemoryLegacySettingsMigrator(
            LegacyMigrationReadResult.Corrupted(AEADBadTagException("Legacy Keystore invalidated")),
        )
        val repo1 = PersistentSettingsRepository(
            plainStorage = plain1,
            secretStorage = secrets1,
            legacyMigrator = corruptedMigrator,
            isDebugBuild = false,
        )

        val initial = repo1.getSettings()
        assertEquals(VaultStatus.CORRUPTED, initial.vaultStatus)

        repo1.saveSettings(initial.copy(theme = AppTheme.DARK))
        val afterThemeToggle = repo1.getSettings()
        assertEquals(AppTheme.DARK, afterThemeToggle.theme)
        assertEquals(VaultStatus.CORRUPTED, afterThemeToggle.vaultStatus)
        assertEquals(0, corruptedMigrator.clearCalls)

        // 2. Partial migration failure (plain writes, secret vault write fails) retries migration on next read
        val plain2 = InMemoryPlainConfigStorage()
        val secrets2 = InMemorySecretVaultStorage().apply {
            failWritesWith = KeyStoreException("Temporary Keystore lockout")
        }
        val validMigrator = InMemoryLegacySettingsMigrator(
            LegacyMigrationReadResult.Loaded(
                AppSettings(
                    baseUrl = "https://legacy-retry.example/v1",
                    apiKey = "sk-legacy-retry",
                    cfAccessClientSecret = "cf-legacy-retry",
                    theme = AppTheme.DARK,
                ),
            ),
        )
        val repo2 = PersistentSettingsRepository(
            plainStorage = plain2,
            secretStorage = secrets2,
            legacyMigrator = validMigrator,
            isDebugBuild = false,
        )

        val partialFail = repo2.getSettings()
        assertEquals(VaultStatus.CORRUPTED, partialFail.vaultStatus)
        assertEquals("https://legacy-retry.example/v1", partialFail.baseUrl)
        assertEquals(0, validMigrator.clearCalls)

        // Once Keystore recovers, next getSettings() completes legacy migration and clears legacy prefs
        secrets2.failWritesWith = null
        val migrated = repo2.getSettings()
        assertEquals(VaultStatus.OK, migrated.vaultStatus)
        assertEquals("sk-legacy-retry", migrated.apiKey)
        assertEquals("cf-legacy-retry", migrated.cfAccessClientSecret)
        assertEquals("https://legacy-retry.example/v1", migrated.baseUrl)
        assertEquals(1, validMigrator.clearCalls)
    }

    @Test
    fun decodeLegacySettingsPayloadFallsThroughBlankEncryptedToFallbackAndNeverInjectsSkTest() {
        val fromFallback = assertIs<LegacyMigrationReadResult.Loaded>(
            decodeLegacySettingsPayload(
                encryptedJson = "",
                fallbackJson = """{"baseUrl":"https://fallback.example/v1","theme":"dark"}""",
            ),
        )
        assertEquals("https://fallback.example/v1", fromFallback.settings.baseUrl)
        assertEquals(AppTheme.DARK, fromFallback.settings.theme)
        assertEquals("", fromFallback.settings.apiKey, "Omitted legacy apiKey must default empty, never sk-test")

        val fromMinimalEncrypted = assertIs<LegacyMigrationReadResult.Loaded>(
            decodeLegacySettingsPayload(
                encryptedJson = """{"theme":"dark"}""",
                fallbackJson = """{"baseUrl":"https://ignored-fallback.example/v1","apiKey":"sk-fb"}""",
            ),
        )
        assertEquals("", fromMinimalEncrypted.settings.baseUrl)
        assertEquals("", fromMinimalEncrypted.settings.apiKey)
        assertEquals(AppTheme.DARK, fromMinimalEncrypted.settings.theme)
    }

    @Test
    fun persistsAll8StudioPreferencesInPlainDataStorePreservesAcrossCorruptionAndEnforcesBounds() = runTest {
        val plainFile = File(tempFolder.root, "studio_prefs_plain.json")
        val vaultFile = File(tempFolder.root, "studio_prefs_vault.bin")
        val aeadProvider = JvmTinkAeadProvider()

        val customPrefs = StudioPreferences(
            summaryStyle = NoteSummaryStyle.CUSTOM,
            customSummaryPrompt = "Focus on proofs and complexity bounds.",
            finalReviewDepth = FinalReviewDepth.STANDARD,
            capturePace = CapturePace.FAST,
            micSensitivity = 92,
            noiseSuppression = false,
            autoRecordMeetings = false,
            saveLocalAudioBackup = true,
        )

        val repo1 = PersistentSettingsRepository(
            plainStorage = DataStorePlainConfigStorage(plainFile),
            secretStorage = DataStoreTinkSecretVaultStorage(vaultFile, aeadProvider),
            isDebugBuild = false,
        )
        repo1.saveSettings(
            AppSettings(
                baseUrl = "https://notes.example.edu/v1",
                apiKey = "sk-prefs-vault-secret",
                theme = AppTheme.DARK,
                preferences = customPrefs,
            ),
        )

        // All 8 StudioPreferences MUST live in plain JSON DataStore (NEVER in Tink secret vault)
        val plainText = plainFile.readText(Charsets.UTF_8)
        assertTrue(plainText.contains("\"summaryStyle\":\"custom\""))
        assertTrue(plainText.contains("Focus on proofs and complexity bounds."))
        assertTrue(plainText.contains("\"finalReviewDepth\":\"standard\""))
        assertTrue(plainText.contains("\"capturePace\":\"fast\""))
        assertTrue(plainText.contains("\"micSensitivity\":92"))
        assertTrue(plainText.contains("\"noiseSuppression\":false"))
        assertTrue(plainText.contains("\"autoRecordMeetings\":false"))
        assertTrue(plainText.contains("\"saveLocalAudioBackup\":true"))
        assertFalse(plainText.contains("sk-prefs-vault-secret"))

        repo1.close()

        // Corrupt Keystore -> all 8 StudioPreferences survive intact without WebView
        aeadProvider.rotateKeyWithoutReencrypting()
        val repo2 = PersistentSettingsRepository(
            plainStorage = DataStorePlainConfigStorage(plainFile),
            secretStorage = DataStoreTinkSecretVaultStorage(vaultFile, aeadProvider),
            isDebugBuild = false,
        )
        val afterCorrupt = repo2.getSettings()
        assertEquals(VaultStatus.CORRUPTED, afterCorrupt.vaultStatus)
        assertEquals(customPrefs, afterCorrupt.preferences)

        // Partial updatePreferences works while vault is corrupted and preserves CORRUPTED flag
        val patched = repo2.updatePreferences(
            StudioPreferencesPatch(micSensitivity = 40, noiseSuppression = true),
        )
        assertEquals(VaultStatus.CORRUPTED, patched.vaultStatus)
        assertEquals(40, patched.preferences.micSensitivity)
        assertTrue(patched.preferences.noiseSuppression)
        assertEquals(NoteSummaryStyle.CUSTOM, patched.preferences.summaryStyle)

        // resetVault() heals vault while preserving all 8 StudioPreferences
        val afterReset = repo2.resetVault()
        assertEquals(VaultStatus.OK, afterReset.vaultStatus)
        assertEquals(40, afterReset.preferences.micSensitivity)
        assertEquals("Focus on proofs and complexity bounds.", afterReset.preferences.customSummaryPrompt)
        repo2.close()

        // Bounds validation rejects out-of-range micSensitivity and >600-char customSummaryPrompt
        assertFailsWith<IllegalArgumentException> {
            StudioPreferencesPatch(micSensitivity = 101)
        }
        assertFailsWith<IllegalArgumentException> {
            StudioPreferencesPatch(micSensitivity = -1)
        }
        assertFailsWith<IllegalArgumentException> {
            StudioPreferencesPatch(customSummaryPrompt = "a".repeat(601))
        }
    }
}
