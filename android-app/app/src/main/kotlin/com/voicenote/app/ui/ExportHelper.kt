package com.voicenote.app.ui

import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.net.Uri
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AppCompatActivity
import androidx.lifecycle.lifecycleScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

class ExportHelper(
    private val activity: AppCompatActivity,
    private val onFileExportResult: (Boolean) -> Unit,
) {
    private var pendingContent: String? = null

    private val createDocumentLauncher = activity.registerForActivityResult(
        ActivityResultContracts.CreateDocument("text/markdown"),
    ) { uri: Uri? ->
        val content = pendingContent
        pendingContent = null
        if (uri == null || content == null) {
            onFileExportResult(false)
            return@registerForActivityResult
        }
        activity.lifecycleScope.launch {
            val saved = withContext(Dispatchers.IO) {
                runCatching {
                    activity.contentResolver.openOutputStream(uri)?.use { stream ->
                        stream.write(content.toByteArray(Charsets.UTF_8))
                        stream.flush()
                    } ?: error("Output stream unavailable")
                }.isSuccess
            }
            onFileExportResult(saved)
        }
    }

    fun copyToClipboard(text: String): Boolean {
        return runCatching {
            val clipboard = activity.getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
            clipboard.setPrimaryClip(ClipData.newPlainText("Lecture Notes", text))
            true
        }.getOrDefault(false)
    }

    fun launchFileExport(suggestedFileName: String, content: String) {
        pendingContent = content
        createDocumentLauncher.launch(suggestedFileName)
    }
}
