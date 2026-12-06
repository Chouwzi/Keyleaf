package com.voicenote.store.settings

import com.voicenote.core.model.AppSettings
import com.voicenote.core.model.AppTheme
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.test.runTest
import org.junit.Rule
import org.junit.rules.TemporaryFolder
import java.io.File
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

class PersistentSettingsRepositoryTest {

    @get:Rule
    val tempFolder = TemporaryFolder()

    @Test
    fun returnsDefaultSettingsWhenStorageIsEmpty() = runTest {
        val storage = InMemorySettingsStorage()
        val repo = PersistentSettingsRepository(storage)

        val settings = repo.getSettings()
        assertEquals(AppSettings(), settings)
        assertEquals(AppSettings(), repo.observeSettings().first())
    }

    @Test
    fun saveSettingsPersistsAcrossReinstantiationAndUpdatesFlow() = runTest {
        val file = File(tempFolder.root, "settings.json")
        val repo1 = PersistentSettingsRepository(FileSettingsStorage(file))

        val updated = AppSettings(
            baseUrl = "https://notes.myserver.internal/v1",
            apiKey = "secret-token-xyz",
            liveModel = "gemini-4-hydrogen-low",
            consolidatorModel = "gemini-4-hydrogen-high",
            cfAccessClientId = "cf-id-001",
            cfAccessClientSecret = "cf-secret-999",
            theme = AppTheme.DARK,
        )
        repo1.saveSettings(updated)
        assertEquals(updated, repo1.observeSettings().first())

        val repo2 = PersistentSettingsRepository(FileSettingsStorage(file))
        val loaded = repo2.getSettings()
        assertEquals(updated, loaded)
        assertEquals("secret-token-xyz", loaded.apiKey)
        assertEquals("cf-secret-999", loaded.cfAccessClientSecret)
        assertFalse(loaded.toString().contains("secret-token-xyz"))
        assertFalse(loaded.toString().contains("cf-secret-999"))
        assertTrue(loaded.toString().contains("***"))
    }

    @Test
    fun corruptStoredJsonFallsBackSafelyToDefaults() = runTest {
        val file = File(tempFolder.root, "corrupt_settings.json")
        file.writeText("{not valid json!!!")

        val repo = PersistentSettingsRepository(FileSettingsStorage(file))
        assertEquals(AppSettings(), repo.getSettings())
    }

    @Test
    fun nullOrUnknownThinkingModeUsesDefaultWithoutWipingExistingCredentials() = runTest {
        val storage = InMemorySettingsStorage()
        storage.writeJson("""{"baseUrl":"https://notes.example/v1","apiKey":"keep-me","thinkingEffortMode":"xhigh","customThinkingEffort":null}""")
        val loaded = PersistentSettingsRepository(storage).getSettings()
        assertEquals("https://notes.example/v1", loaded.baseUrl)
        assertEquals("keep-me", loaded.apiKey)
        assertEquals(com.voicenote.core.model.ThinkingEffortMode.MODEL_DEFAULT, loaded.thinkingEffortMode)
        assertEquals("", loaded.customThinkingEffort)
    }

    @Test
    fun constructorDoesNotPerformEagerStorageReadAndObserveSettingsLoadsLazily() = runTest {
        var readCount = 0
        val backing = InMemorySettingsStorage()
        backing.writeJson("""{"baseUrl":"https://custom.example/v1","theme":"dark"}""")
        val spyStorage = object : SettingsStorage {
            override fun readJson(): String? {
                readCount += 1
                return backing.readJson()
            }

            override fun writeJson(value: String) {
                backing.writeJson(value)
            }
        }

        val repo = PersistentSettingsRepository(spyStorage)
        assertEquals(0, readCount)

        val observed = repo.observeSettings().first()
        assertEquals(1, readCount)
        assertEquals("https://custom.example/v1", observed.baseUrl)
        assertEquals(AppTheme.DARK, observed.theme)
    }
}
