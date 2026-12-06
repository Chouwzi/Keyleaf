package com.voicenote.store.settings

import com.google.crypto.tink.Aead
import com.google.crypto.tink.KeysetHandle
import com.google.crypto.tink.RegistryConfiguration
import com.google.crypto.tink.aead.AeadConfig
import com.google.crypto.tink.aead.PredefinedAeadParameters
import java.security.GeneralSecurityException

internal class InMemoryPlainConfigStorage(
    initial: PlainSettingsConfig? = null,
) : PlainConfigStorage {
    @Volatile
    var config: PlainSettingsConfig? = initial
    var readCount = 0

    override suspend fun readConfig(): PlainSettingsConfig? {
        readCount += 1
        return config
    }

    override suspend fun writeConfig(config: PlainSettingsConfig) {
        this.config = config
    }
}

internal class InMemorySecretVaultStorage(
    initial: SecretCredentials? = null,
) : SecretVaultStorage {
    @Volatile
    var credentials: SecretCredentials? = initial

    @Volatile
    var corruptedError: Throwable? = null

    @Volatile
    var failWritesWith: Throwable? = null

    var readCount = 0
    var resetCount = 0

    override suspend fun readSecrets(): SecretVaultReadResult {
        readCount += 1
        corruptedError?.let { return SecretVaultReadResult.Corrupted(it) }
        val current = credentials ?: return SecretVaultReadResult.Empty
        return SecretVaultReadResult.Loaded(current)
    }

    override suspend fun writeSecrets(credentials: SecretCredentials) {
        failWritesWith?.let { throw it }
        corruptedError = null
        this.credentials = credentials
    }

    override suspend fun resetVault() {
        resetCount += 1
        failWritesWith?.let { throw it }
        corruptedError = null
        credentials = SecretCredentials()
    }
}

internal class InMemoryLegacySettingsMigrator(
    private var readResult: LegacyMigrationReadResult = LegacyMigrationReadResult.NotPresent,
) : LegacySettingsMigrator {
    var readCalls = 0
    var clearCalls = 0

    override suspend fun readLegacy(): LegacyMigrationReadResult {
        readCalls += 1
        return readResult
    }

    override suspend fun clearLegacy() {
        clearCalls += 1
        readResult = LegacyMigrationReadResult.NotPresent
    }
}

/**
 * Real Tink AES256-GCM AEAD provider for JVM unit tests (no Android Keystore required).
 * Supports key rotation / simulated Keystore invalidation and recovery.
 */
internal class JvmTinkAeadProvider : AeadProvider {
    private var currentAead: Aead = createFreshAead()
    var resetCount = 0
    var failGetAead: Throwable? = null

    override fun getOrCreateAead(): Aead {
        failGetAead?.let { throw it }
        return currentAead
    }

    override fun resetKeyset() {
        resetCount += 1
        failGetAead = null
        currentAead = createFreshAead()
    }

    fun rotateKeyWithoutReencrypting() {
        currentAead = createFreshAead()
    }

    companion object {
        init {
            AeadConfig.register()
        }

        private fun createFreshAead(): Aead {
            val handle = KeysetHandle.generateNew(PredefinedAeadParameters.AES256_GCM)
            return handle.getPrimitive(RegistryConfiguration.get(), Aead::class.java)
        }

        fun simulatedKeystoreError(): Throwable =
            GeneralSecurityException("Simulated Android Keystore key invalidation")
    }
}
