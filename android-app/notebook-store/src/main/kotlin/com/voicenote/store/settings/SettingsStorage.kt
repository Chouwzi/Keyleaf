package com.voicenote.store.settings

import java.io.File

internal interface SettingsStorage {
    fun readJson(): String?
    fun writeJson(value: String)
}

internal class FileSettingsStorage(private val file: File) : SettingsStorage {
    override fun readJson(): String? =
        if (file.exists() && file.isFile) file.readText() else null

    override fun writeJson(value: String) {
        file.parentFile?.mkdirs()
        val tempFile = File(file.parentFile, "${file.name}.tmp")
        tempFile.writeText(value)
        if (!tempFile.renameTo(file)) {
            file.writeText(value)
            tempFile.delete()
        }
    }
}

internal class InMemorySettingsStorage : SettingsStorage {
    @Volatile
    private var payload: String? = null

    override fun readJson(): String? = payload

    override fun writeJson(value: String) {
        payload = value
    }
}
