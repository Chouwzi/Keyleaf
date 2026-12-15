package com.keyleaf.store.settings

import android.content.Context
import androidx.datastore.core.CorruptionException
import androidx.datastore.core.DataStore
import androidx.datastore.core.DataStoreFactory
import androidx.datastore.core.InterProcessCoordinator
import androidx.datastore.core.ReadScope
import androidx.datastore.core.Serializer
import androidx.datastore.core.Storage
import androidx.datastore.core.StorageConnection
import androidx.datastore.core.WriteScope
import androidx.datastore.core.createSingleProcessCoordinator
import androidx.datastore.core.handlers.ReplaceFileCorruptionHandler
import androidx.datastore.core.use
import androidx.datastore.tink.AeadSerializer
import com.google.crypto.tink.Aead
import com.google.crypto.tink.KeyTemplates
import com.google.crypto.tink.RegistryConfiguration
import com.google.crypto.tink.aead.AeadConfig
import com.google.crypto.tink.integration.android.AndroidKeysetManager
import com.google.crypto.tink.shaded.protobuf.InvalidProtocolBufferException
import com.keyleaf.core.model.AppSettings
import com.keyleaf.core.model.AppTheme
import com.keyleaf.core.model.StudioPreferences
import com.keyleaf.core.model.ThinkingEffortMode
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.serialization.Serializable
import kotlinx.serialization.SerializationException
import kotlinx.serialization.json.Json
import java.io.File
import java.io.FileInputStream
import java.io.FileNotFoundException
import java.io.FileOutputStream
import java.io.IOException
import java.io.InputStream
import java.io.OutputStream
import java.nio.file.AtomicMoveNotSupportedException
import java.nio.file.FileAlreadyExistsException
import java.nio.file.Files
import java.nio.file.StandardCopyOption
import java.security.GeneralSecurityException
import java.security.KeyStore
import java.util.concurrent.atomic.AtomicBoolean

@Serializable
internal data class PlainSettingsConfig(
    val baseUrl: String,
    val liveModel: String,
    val consolidatorModel: String,
    val cfAccessClientId: String,
    val theme: AppTheme,
    val thinkingEffortMode: ThinkingEffortMode = ThinkingEffortMode.MODEL_DEFAULT,
    val customThinkingEffort: String = "",
    val preferences: StudioPreferences = StudioPreferences(),
) {
    init {
        require(
            preferences.micSensitivity in
                StudioPreferences.MIN_MIC_SENSITIVITY..StudioPreferences.MAX_MIC_SENSITIVITY,
        ) { "micSensitivity out of bounds: ${preferences.micSensitivity}" }
        require(preferences.customSummaryPrompt.length <= StudioPreferences.MAX_CUSTOM_SUMMARY_PROMPT_LENGTH) {
            "customSummaryPrompt exceeds ${StudioPreferences.MAX_CUSTOM_SUMMARY_PROMPT_LENGTH} characters"
        }
    }

    fun toAppSettings(defaults: AppSettings): AppSettings = defaults.copy(
        baseUrl = baseUrl,
        liveModel = liveModel,
        consolidatorModel = consolidatorModel,
        cfAccessClientId = cfAccessClientId,
        theme = theme,
        thinkingEffortMode = thinkingEffortMode,
        customThinkingEffort = customThinkingEffort,
        preferences = preferences,
    )

    companion object {
        fun fromAppSettings(settings: AppSettings): PlainSettingsConfig = PlainSettingsConfig(
            baseUrl = settings.baseUrl,
            liveModel = settings.liveModel,
            consolidatorModel = settings.consolidatorModel,
            cfAccessClientId = settings.cfAccessClientId,
            theme = settings.theme,
            thinkingEffortMode = settings.thinkingEffortMode,
            customThinkingEffort = settings.customThinkingEffort,
            preferences = settings.preferences,
        )
    }
}

@Serializable
internal data class SecretCredentials(
    val apiKey: String = "",
    val cfAccessClientSecret: String = "",
) {
    override fun toString(): String =
        "SecretCredentials(hasApiKey=${apiKey.isNotBlank()}, hasCfAccess=${cfAccessClientSecret.isNotBlank()})"
}

internal sealed interface SecretVaultReadResult {
    data object Empty : SecretVaultReadResult
    data class Loaded(val credentials: SecretCredentials) : SecretVaultReadResult
    data class Corrupted(val cause: Throwable) : SecretVaultReadResult
}

internal sealed interface LegacyMigrationReadResult {
    data object NotPresent : LegacyMigrationReadResult
    data class Loaded(val settings: AppSettings) : LegacyMigrationReadResult
    data class Corrupted(val cause: Throwable) : LegacyMigrationReadResult
}

internal interface PlainConfigStorage {
    suspend fun readConfig(): PlainSettingsConfig?
    suspend fun writeConfig(config: PlainSettingsConfig)
    suspend fun close() {}
}

internal interface SecretVaultStorage {
    suspend fun readSecrets(): SecretVaultReadResult
    suspend fun writeSecrets(credentials: SecretCredentials)
    suspend fun resetVault()
    suspend fun close() {}
}

internal interface LegacySettingsMigrator {
    suspend fun readLegacy(): LegacyMigrationReadResult
    suspend fun clearLegacy()
}

internal interface AeadProvider {
    fun getOrCreateAead(): Aead
    fun resetKeyset()
}

private val settingsStorageJson = Json {
    ignoreUnknownKeys = true
    encodeDefaults = true
    coerceInputValues = true
}

internal object PlainConfigSerializer : Serializer<PlainSettingsConfig?> {
    override val defaultValue: PlainSettingsConfig? = null

    override suspend fun readFrom(input: InputStream): PlainSettingsConfig? {
        val raw = input.readBytes().toString(Charsets.UTF_8)
        if (raw.isBlank()) return null
        return try {
            settingsStorageJson.decodeFromString(PlainSettingsConfig.serializer(), raw)
        } catch (e: SerializationException) {
            throw CorruptionException("Corrupted plain settings config JSON", e)
        } catch (e: IllegalArgumentException) {
            throw CorruptionException("Invalid plain settings config JSON", e)
        }
    }

    override suspend fun writeTo(t: PlainSettingsConfig?, output: OutputStream) {
        if (t == null) return
        val encoded = settingsStorageJson.encodeToString(PlainSettingsConfig.serializer(), t)
        output.write(encoded.toByteArray(Charsets.UTF_8))
    }
}

internal object SecretCredentialsSerializer : Serializer<SecretCredentials?> {
    override val defaultValue: SecretCredentials? = null

    override suspend fun readFrom(input: InputStream): SecretCredentials? {
        val raw = input.readBytes().toString(Charsets.UTF_8)
        if (raw.isBlank()) return null
        return try {
            settingsStorageJson.decodeFromString(SecretCredentials.serializer(), raw)
        } catch (e: SerializationException) {
            throw CorruptionException("Corrupted secret credentials payload", e)
        } catch (e: IllegalArgumentException) {
            throw CorruptionException("Invalid secret credentials payload", e)
        }
    }

    override suspend fun writeTo(t: SecretCredentials?, output: OutputStream) {
        val payload = t ?: SecretCredentials()
        val encoded = settingsStorageJson.encodeToString(SecretCredentials.serializer(), payload)
        output.write(encoded.toByteArray(Charsets.UTF_8))
    }
}

internal class AtomicNioFileStorage<T>(
    private val serializer: Serializer<T>,
    private val produceFile: () -> File,
) : Storage<T> {
    override fun createConnection(): StorageConnection<T> {
        val file = produceFile().canonicalFile
        return AtomicNioFileStorageConnection(
            file = file,
            serializer = serializer,
            coordinator = createSingleProcessCoordinator(file),
        )
    }
}

private class AtomicNioFileStorageConnection<T>(
    private val file: File,
    private val serializer: Serializer<T>,
    override val coordinator: InterProcessCoordinator,
) : StorageConnection<T> {
    private val closed = AtomicBoolean(false)
    private val transactionMutex = Mutex()

    override suspend fun <R> readScope(block: suspend ReadScope<T>.(locked: Boolean) -> R): R {
        check(!closed.get()) { "StorageConnection has already been disposed." }
        val locked = transactionMutex.tryLock()
        try {
            return AtomicNioReadScope(file, serializer).use { block(it, locked) }
        } finally {
            if (locked) transactionMutex.unlock()
        }
    }

    override suspend fun writeScope(block: suspend WriteScope<T>.() -> Unit) {
        check(!closed.get()) { "StorageConnection has already been disposed." }
        file.parentFile?.mkdirs()
        transactionMutex.withLock {
            val scratchFile = File(file.absolutePath + ".tmp")
            try {
                AtomicNioWriteScope(scratchFile, serializer).use { block(it) }
                if (scratchFile.exists()) {
                    atomicMoveReplace(scratchFile, file)
                }
            } catch (cause: Throwable) {
                if (scratchFile.exists()) scratchFile.delete()
                throw cause
            }
        }
    }

    protected fun isClosed(): Boolean = closed.get()

    override fun close() {
        closed.set(true)
    }

    private fun atomicMoveReplace(src: File, dst: File) {
        val srcPath = src.toPath()
        val dstPath = dst.toPath()
        try {
            Files.move(
                srcPath,
                dstPath,
                StandardCopyOption.ATOMIC_MOVE,
                StandardCopyOption.REPLACE_EXISTING,
            )
        } catch (_: AtomicMoveNotSupportedException) {
            Files.move(srcPath, dstPath, StandardCopyOption.REPLACE_EXISTING)
        } catch (_: FileAlreadyExistsException) {
            Files.move(srcPath, dstPath, StandardCopyOption.REPLACE_EXISTING)
        }
    }
}

private open class AtomicNioReadScope<T>(
    protected val file: File,
    protected val serializer: Serializer<T>,
) : ReadScope<T> {
    private val closed = AtomicBoolean(false)

    override suspend fun readData(): T {
        check(!closed.get()) { "ReadScope has already been closed." }
        if (!file.exists()) return serializer.defaultValue
        return try {
            FileInputStream(file).use { stream -> serializer.readFrom(stream) }
        } catch (e: FileNotFoundException) {
            if (!file.exists()) serializer.defaultValue else throw e
        }
    }

    protected fun isClosed(): Boolean = closed.get()

    override fun close() {
        closed.set(true)
    }
}

private class AtomicNioWriteScope<T>(
    file: File,
    serializer: Serializer<T>,
) : AtomicNioReadScope<T>(file, serializer), WriteScope<T> {
    override suspend fun writeData(value: T) {
        check(!isClosed()) { "WriteScope has already been closed." }
        FileOutputStream(file).use { fos ->
            serializer.writeTo(value, UncloseableOutputStreamWrapper(fos))
            fos.fd.sync()
        }
    }
}

private class UncloseableOutputStreamWrapper(
    private val delegate: FileOutputStream,
) : OutputStream() {
    override fun write(b: Int) = delegate.write(b)
    override fun write(b: ByteArray) = delegate.write(b)
    override fun write(b: ByteArray, off: Int, len: Int) = delegate.write(b, off, len)
    override fun flush() = delegate.flush()
    override fun close() = Unit
}

internal class DataStorePlainConfigStorage(
    private val configFile: File,
    private val ioDispatcher: CoroutineDispatcher = Dispatchers.IO,
) : PlainConfigStorage {

    private val mutex = Mutex()
    private var activeScope: CoroutineScope? = null
    private var activeStore: DataStore<PlainSettingsConfig?>? = null

    private fun getOrCreateStore(): DataStore<PlainSettingsConfig?> {
        activeStore?.let { return it }
        configFile.parentFile?.mkdirs()
        val scope = CoroutineScope(SupervisorJob() + ioDispatcher)
        val store = DataStoreFactory.create(
            storage = AtomicNioFileStorage(
                serializer = PlainConfigSerializer,
                produceFile = { configFile },
            ),
            corruptionHandler = ReplaceFileCorruptionHandler { null },
            scope = scope,
        )
        activeScope = scope
        activeStore = store
        return store
    }

    override suspend fun readConfig(): PlainSettingsConfig? = mutex.withLock {
        if (!configFile.exists()) return@withLock null
        getOrCreateStore().data.first()
    }

    override suspend fun writeConfig(config: PlainSettingsConfig) {
        mutex.withLock {
            getOrCreateStore().updateData { config }
        }
    }

    override suspend fun close() {
        mutex.withLock {
            val scope = activeScope
            activeStore = null
            activeScope = null
            if (scope != null) {
                scope.coroutineContext[Job]?.cancelAndJoin()
            }
        }
    }
}

internal class DataStoreTinkSecretVaultStorage(
    private val vaultFile: File,
    private val aeadProvider: AeadProvider,
    private val ioDispatcher: CoroutineDispatcher = Dispatchers.IO,
    private val storageFactory: (Serializer<SecretCredentials?>, () -> File) -> Storage<SecretCredentials?> = { ser, pf ->
        AtomicNioFileStorage(serializer = ser, produceFile = pf)
    },
) : SecretVaultStorage {

    private val mutex = Mutex()
    private var activeScope: CoroutineScope? = null
    private var activeStore: DataStore<SecretCredentials?>? = null

    private fun getOrCreateStore(): DataStore<SecretCredentials?> {
        activeStore?.let { return it }
        vaultFile.parentFile?.mkdirs()
        val aead = aeadProvider.getOrCreateAead()
        val encryptedSerializer = AeadSerializer(
            aead = aead,
            wrappedSerializer = SecretCredentialsSerializer,
            associatedData = SECRET_VAULT_AAD,
        )
        val scope = CoroutineScope(SupervisorJob() + ioDispatcher)
        val store = DataStoreFactory.create(
            storage = storageFactory(encryptedSerializer) { vaultFile },
            corruptionHandler = null, // Fail-closed: never silently wipe unreadable secrets during read
            scope = scope,
        )
        activeScope = scope
        activeStore = store
        return store
    }

    private suspend fun closeActiveStoreLocked() {
        val scope = activeScope
        activeStore = null
        activeScope = null
        if (scope != null) {
            scope.coroutineContext[Job]?.cancelAndJoin()
        }
    }

    private fun deleteVaultFile() {
        if (vaultFile.exists()) {
            vaultFile.delete()
        }
    }

    override suspend fun readSecrets(): SecretVaultReadResult = mutex.withLock {
        if (!vaultFile.exists()) {
            return@withLock SecretVaultReadResult.Empty
        }
        if (vaultFile.length() == 0L) {
            return@withLock SecretVaultReadResult.Corrupted(
                CorruptionException("Encrypted secret vault file is unexpectedly empty"),
            )
        }
        try {
            val creds = getOrCreateStore().data.first()
            if (creds == null) {
                SecretVaultReadResult.Empty
            } else {
                SecretVaultReadResult.Loaded(creds)
            }
        } catch (ce: CancellationException) {
            throw ce
        } catch (t: Throwable) {
            closeActiveStoreLocked()
            SecretVaultReadResult.Corrupted(t)
        }
    }

    override suspend fun writeSecrets(credentials: SecretCredentials) {
        mutex.withLock {
            try {
                getOrCreateStore().updateData { credentials }
            } catch (ce: CancellationException) {
                throw ce
            } catch (firstErr: Throwable) {
                if (!firstErr.isVaultCryptoOrCorruptionFailure()) {
                    throw firstErr
                }
                // Explicit write recovery strictly on crypto/corruption failure (never on transient IOException)
                closeActiveStoreLocked()
                deleteVaultFile()
                aeadProvider.resetKeyset()
                try {
                    getOrCreateStore().updateData { credentials }
                } catch (ce: CancellationException) {
                    throw ce
                } catch (secondErr: Throwable) {
                    closeActiveStoreLocked()
                    throw secondErr
                }
            }
        }
    }

    override suspend fun resetVault() {
        mutex.withLock {
            closeActiveStoreLocked()
            deleteVaultFile()
            aeadProvider.resetKeyset()
            try {
                getOrCreateStore().updateData { SecretCredentials() }
            } catch (ce: CancellationException) {
                throw ce
            } catch (err: Throwable) {
                closeActiveStoreLocked()
                deleteVaultFile()
                throw err
            }
        }
    }

    override suspend fun close() {
        mutex.withLock {
            closeActiveStoreLocked()
        }
    }

    companion object {
        internal val SECRET_VAULT_AAD: ByteArray =
            "com.keyleaf.store.secret_vault.v1".toByteArray(Charsets.UTF_8)
    }
}

private fun Throwable.isVaultCryptoOrCorruptionFailure(): Boolean {
    var cursor: Throwable? = this
    var depth = 0
    while (cursor != null && depth < 12) {
        if (
            cursor is CorruptionException ||
            cursor is GeneralSecurityException ||
            cursor is IllegalArgumentException ||
            cursor is InvalidProtocolBufferException ||
            cursor.javaClass.simpleName == "InvalidProtocolBufferException"
        ) {
            return true
        }
        cursor = cursor.cause
        depth += 1
    }
    return false
}

internal class AndroidKeystoreAeadProvider(
    context: Context,
) : AeadProvider {
    private val appContext = context.applicationContext
    private val lock = Any()

    @Volatile
    private var cachedAead: Aead? = null

    override fun getOrCreateAead(): Aead = synchronized(lock) {
        cachedAead?.let { return it }
        AeadConfig.register()
        val keysetHandle = AndroidKeysetManager.Builder()
            .withSharedPref(appContext, TINK_KEYSET_NAME, TINK_PREF_FILE_NAME)
            .withKeyTemplate(KeyTemplates.get("AES256_GCM"))
            .withMasterKeyUri(MASTER_KEY_URI)
            .build()
            .keysetHandle
        val aead = keysetHandle.getPrimitive(RegistryConfiguration.get(), Aead::class.java)
        cachedAead = aead
        aead
    }

    override fun resetKeyset() {
        synchronized(lock) {
            cachedAead = null
            runCatching {
                appContext.getSharedPreferences(TINK_PREF_FILE_NAME, Context.MODE_PRIVATE)
                    .edit()
                    .clear()
                    .commit()
            }
            runCatching {
                appContext.deleteSharedPreferences(TINK_PREF_FILE_NAME)
            }
            runCatching {
                val keyStore = KeyStore.getInstance(ANDROID_KEYSTORE_PROVIDER)
                keyStore.load(null)
                if (keyStore.containsAlias(MASTER_KEY_ALIAS)) {
                    keyStore.deleteEntry(MASTER_KEY_ALIAS)
                }
            }
        }
    }

    companion object {
        private const val ANDROID_KEYSTORE_PROVIDER = "AndroidKeyStore"
        private const val MASTER_KEY_ALIAS = "keyleaf_vault_master_key_v1"
        private const val MASTER_KEY_URI = "android-keystore://$MASTER_KEY_ALIAS"
        private const val TINK_KEYSET_NAME = "keyleaf_secret_vault_keyset"
        private const val TINK_PREF_FILE_NAME = "keyleaf_tink_keyset_prefs"
    }
}

@Serializable
internal data class LegacySettingsSnapshot(
    val baseUrl: String = "",
    val apiKey: String = "",
    val liveModel: String = AppSettings.DEFAULT_LIVE_MODEL,
    val consolidatorModel: String = AppSettings.DEFAULT_CONSOLIDATOR_MODEL,
    val cfAccessClientId: String = "",
    val cfAccessClientSecret: String = "",
    val theme: AppTheme = AppTheme.LIGHT,
) {
    fun toAppSettings(): AppSettings = AppSettings(
        baseUrl = baseUrl,
        apiKey = apiKey,
        liveModel = liveModel,
        consolidatorModel = consolidatorModel,
        cfAccessClientId = cfAccessClientId,
        cfAccessClientSecret = cfAccessClientSecret,
        theme = theme,
    )
}

internal fun decodeLegacySettingsPayload(
    encryptedJson: String?,
    fallbackJson: String?,
): LegacyMigrationReadResult {
    if (!encryptedJson.isNullOrBlank()) {
        return try {
            val decoded = settingsStorageJson
                .decodeFromString(LegacySettingsSnapshot.serializer(), encryptedJson)
                .toAppSettings()
            LegacyMigrationReadResult.Loaded(decoded)
        } catch (t: Throwable) {
            LegacyMigrationReadResult.Corrupted(t)
        }
    }
    if (fallbackJson.isNullOrBlank()) {
        return LegacyMigrationReadResult.NotPresent
    }
    return runCatching {
        val decoded = settingsStorageJson
            .decodeFromString(LegacySettingsSnapshot.serializer(), fallbackJson)
            .toAppSettings()
        LegacyMigrationReadResult.Loaded(decoded)
    }.getOrElse {
        LegacyMigrationReadResult.NotPresent
    }
}

/**
 * Strictly read-only one-time migration bridge from legacy security-crypto EncryptedSharedPreferences.
 * Never writes to SharedPreferences and never falls back to plaintext on Keystore/decryption error.
 */
internal class LegacyEncryptedPrefsMigrator(
    context: Context,
    private val ioDispatcher: CoroutineDispatcher = Dispatchers.IO,
) : LegacySettingsMigrator {
    private val appContext = context.applicationContext

    private fun sharedPrefsFile(name: String): File? {
        val dataDir = appContext.applicationInfo?.dataDir?.let(::File)
            ?: appContext.filesDir?.parentFile
            ?: return null
        return File(File(dataDir, "shared_prefs"), "$name.xml")
    }

    @Suppress("DEPRECATION")
    override suspend fun readLegacy(): LegacyMigrationReadResult = withContext(ioDispatcher) {
        val encryptedFileExists = sharedPrefsFile(LEGACY_ENCRYPTED_PREFS_NAME)?.exists() == true
        val fallbackFileExists = sharedPrefsFile(LEGACY_FALLBACK_PREFS_NAME)?.exists() == true
        if (!encryptedFileExists && !fallbackFileExists) {
            return@withContext LegacyMigrationReadResult.NotPresent
        }

        val encryptedRaw = if (encryptedFileExists) {
            try {
                val masterKey = androidx.security.crypto.MasterKey.Builder(appContext)
                    .setKeyScheme(androidx.security.crypto.MasterKey.KeyScheme.AES256_GCM)
                    .build()
                val prefs = androidx.security.crypto.EncryptedSharedPreferences.create(
                    appContext,
                    LEGACY_ENCRYPTED_PREFS_NAME,
                    masterKey,
                    androidx.security.crypto.EncryptedSharedPreferences.PrefKeyEncryptionScheme.AES256_SIV,
                    androidx.security.crypto.EncryptedSharedPreferences.PrefValueEncryptionScheme.AES256_GCM,
                )
                prefs.getString(KEY_SETTINGS_JSON, null)
            } catch (ce: CancellationException) {
                throw ce
            } catch (t: Throwable) {
                // Fail-closed: NEVER fall back to plaintext SharedPreferences
                return@withContext LegacyMigrationReadResult.Corrupted(t)
            }
        } else {
            null
        }

        // Only inspect legacy fallback file if encrypted prefs had no saved JSON (not on decrypt error)
        val fallbackRaw = if (encryptedRaw.isNullOrBlank() && fallbackFileExists) {
            runCatching {
                appContext.getSharedPreferences(LEGACY_FALLBACK_PREFS_NAME, Context.MODE_PRIVATE)
                    .getString(KEY_SETTINGS_JSON, null)
            }.getOrNull()
        } else {
            null
        }

        return@withContext decodeLegacySettingsPayload(encryptedRaw, fallbackRaw)
    }

    override suspend fun clearLegacy() = withContext(ioDispatcher) {
        for (name in listOf(LEGACY_ENCRYPTED_PREFS_NAME, LEGACY_FALLBACK_PREFS_NAME)) {
            runCatching {
                appContext.getSharedPreferences(name, Context.MODE_PRIVATE)
                    .edit()
                    .clear()
                    .commit()
            }
            runCatching {
                appContext.deleteSharedPreferences(name)
            }
            runCatching {
                sharedPrefsFile(name)?.delete()
            }
        }
    }

    companion object {
        private const val LEGACY_ENCRYPTED_PREFS_NAME = "keyleaf_secure_settings"
        private const val LEGACY_FALLBACK_PREFS_NAME = "keyleaf_settings_fallback"
        private const val KEY_SETTINGS_JSON = "app_settings_json"
    }
}
