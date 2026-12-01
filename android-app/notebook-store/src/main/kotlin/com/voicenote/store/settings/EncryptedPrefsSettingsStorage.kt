@file:Suppress("DEPRECATION")

package com.voicenote.store.settings

import android.content.Context
import android.content.SharedPreferences
import androidx.security.crypto.EncryptedSharedPreferences
import androidx.security.crypto.MasterKey

internal class EncryptedPrefsSettingsStorage(context: Context) : SettingsStorage {
    private val appContext = context.applicationContext

    private val prefs: SharedPreferences by lazy {
        runCatching {
            val masterKey = MasterKey.Builder(appContext)
                .setKeyScheme(MasterKey.KeyScheme.AES256_GCM)
                .build()
            EncryptedSharedPreferences.create(
                appContext,
                ENCRYPTED_PREFS_NAME,
                masterKey,
                EncryptedSharedPreferences.PrefKeyEncryptionScheme.AES256_SIV,
                EncryptedSharedPreferences.PrefValueEncryptionScheme.AES256_GCM,
            )
        }.getOrElse {
            appContext.getSharedPreferences(FALLBACK_PREFS_NAME, Context.MODE_PRIVATE)
        }
    }

    override fun readJson(): String? = prefs.getString(KEY_SETTINGS_JSON, null)

    override fun writeJson(value: String) {
        prefs.edit().putString(KEY_SETTINGS_JSON, value).commit()
    }

    companion object {
        private const val ENCRYPTED_PREFS_NAME = "voicenote_secure_settings"
        private const val FALLBACK_PREFS_NAME = "voicenote_settings_fallback"
        private const val KEY_SETTINGS_JSON = "app_settings_json"
    }
}
