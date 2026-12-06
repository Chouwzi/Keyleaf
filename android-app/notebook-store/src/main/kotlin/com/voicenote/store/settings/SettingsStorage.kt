package com.voicenote.store.settings

internal interface SettingsStorage {
    fun readJson(): String?
    fun writeJson(value: String)
}
