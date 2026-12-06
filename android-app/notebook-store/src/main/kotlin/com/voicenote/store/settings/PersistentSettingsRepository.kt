package com.voicenote.store.settings

import android.content.Context
import com.voicenote.core.model.AppSettings
import com.voicenote.core.port.SettingsRepository
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.emitAll
import kotlinx.coroutines.flow.flow
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.Json

class PersistentSettingsRepository internal constructor(
    private val storage: SettingsStorage,
    private val ioDispatcher: CoroutineDispatcher = Dispatchers.IO,
) : SettingsRepository {

    constructor(context: Context) : this(
        storage = EncryptedPrefsSettingsStorage(context.applicationContext),
    )

    private val json = Json {
        ignoreUnknownKeys = true
        encodeDefaults = true
        coerceInputValues = true
    }

    private val mutex = Mutex()
    private val stateFlow = MutableStateFlow(AppSettings())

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
        mutex.withLock {
            val encoded = json.encodeToString(AppSettings.serializer(), settings)
            withContext(ioDispatcher) {
                storage.writeJson(encoded)
            }
            stateFlow.value = settings
            loadedFromStorage = true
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

    private fun loadOrDefault(): AppSettings {
        val raw = runCatching { storage.readJson() }.getOrNull() ?: return AppSettings()
        if (raw.isBlank()) return AppSettings()
        return runCatching { json.decodeFromString<AppSettings>(raw) }
            .getOrDefault(AppSettings())
    }
}
