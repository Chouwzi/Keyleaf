package com.keyleaf.app

import androidx.core.content.FileProvider
import com.keyleaf.app.ui.LectureMediaStore
import com.keyleaf.app.ui.canSummarizeWord
import com.keyleaf.aipipeline.AiAdapterException
import kotlinx.coroutines.sync.Mutex
import android.media.AudioDeviceCallback
import android.media.AudioDeviceInfo
import android.media.AudioManager
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.widget.FrameLayout
import androidx.activity.OnBackPressedCallback
import androidx.activity.enableEdgeToEdge
import androidx.appcompat.app.AppCompatActivity
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import androidx.lifecycle.lifecycleScope
import com.keyleaf.app.bridge.PermissionKind
import com.keyleaf.app.bridge.ImportedAudioNote
import com.keyleaf.app.bridge.PlatformActions
import com.keyleaf.app.bridge.WebBridge
import com.keyleaf.app.bridge.WebMessageBridgeTransport
import com.keyleaf.app.ui.AudioImportPicker
import com.keyleaf.app.ui.ExportHelper
import com.keyleaf.app.ui.GeminiImportSummary
import com.keyleaf.app.ui.PermissionHelper
import com.keyleaf.app.ui.SystemBarsSync
import com.keyleaf.app.ui.WebViewHost
import com.keyleaf.core.model.AppTheme
import com.keyleaf.core.model.AppSettings
import com.keyleaf.core.model.AndroidImportProgress
import com.keyleaf.core.model.PermissionStatus
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import java.io.File
import java.io.IOException

class MainActivity : AppCompatActivity() {

    private lateinit var rootContainer: FrameLayout
    private lateinit var permissionHelper: PermissionHelper
    private lateinit var exportHelper: ExportHelper
    private lateinit var bridgeTransport: WebMessageBridgeTransport
    private lateinit var webBridge: WebBridge
    private lateinit var webViewHost: WebViewHost
    private var audioManager: AudioManager? = null
    private var audioDeviceCallbackRegistered: Boolean = false
    private val mainHandler = Handler(Looper.getMainLooper())

    private val audioDeviceCallback = object : AudioDeviceCallback() {
        override fun onAudioDevicesAdded(addedDevices: Array<out AudioDeviceInfo>) {
            if (addedDevices.any { it.isSource && isRelevantHeadsetDeviceType(it.type) }) {
                if (::webBridge.isInitialized) {
                    webBridge.refreshCaptureSources()
                }
            }
        }

        override fun onAudioDevicesRemoved(removedDevices: Array<out AudioDeviceInfo>) {
            if (removedDevices.any { it.isSource && isRelevantHeadsetDeviceType(it.type) }) {
                if (::webBridge.isInitialized) {
                    webBridge.refreshCaptureSources()
                }
            }
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        val appGraph = (application as KeyleafApplication).appGraph
        val initialTheme = appGraph.sessionStateStore.lastTheme
        SystemBarsSync.syncNightMode(initialTheme)
        super.onCreate(savedInstanceState)
        enableEdgeToEdge()

        rootContainer = FrameLayout(this)
        setContentView(rootContainer)

        ViewCompat.setOnApplyWindowInsetsListener(rootContainer) { view, insets ->
            val barsAndIme = insets.getInsets(SystemBarsSync.INSET_TYPES)
            view.setPadding(
                barsAndIme.left,
                barsAndIme.top,
                barsAndIme.right,
                barsAndIme.bottom,
            )
            WindowInsetsCompat.CONSUMED
        }
        SystemBarsSync.applyTheme(window, rootContainer, initialTheme)

        permissionHelper = PermissionHelper(
            activity = this,
            currentThemeProvider = { appGraph.sessionStateStore.lastTheme },
        ) {
            if (::webBridge.isInitialized) {
                webBridge.refreshPermissions()
            }
        }
        val mediaStore = LectureMediaStore(File(filesDir, "lecture-media"), appGraph.repository)
        val audioImportPicker = AudioImportPicker(this, appGraph.repository, mediaStore)
        val mediaSummaryLock = Mutex()
        exportHelper = ExportHelper(this) { ok ->
            if (::webBridge.isInitialized) {
                webBridge.onFileExportCompleted(ok)
            }
        }

        bridgeTransport = WebMessageBridgeTransport(
            isDebugBuild = BuildConfig.DEBUG,
        ) { rawJson ->
            webBridge.onRawMessage(rawJson)
        }
        webViewHost = WebViewHost(
            activity = this,
            container = rootContainer,
            transport = bridgeTransport,
            intent = intent,
        )

        val platformActions = object : PlatformActions {
            override fun currentPermissions(): PermissionStatus = permissionHelper.currentStatus()

            override fun isBluetoothConnectGranted(): Boolean =
                permissionHelper.isBluetoothConnectGranted()

            override fun requestPermissions(kind: PermissionKind) {
                runOnUiThread { permissionHelper.request(kind) }
            }

            override suspend fun importAudio(courseId: String) = audioImportPicker.importAudio(courseId)

            override suspend fun attachMedia(lectureId: String) = audioImportPicker.attachMedia(lectureId)

            override suspend fun selectImportFiles() = audioImportPicker.selectFiles()

            override fun selectedImportFile(selectionId: String) = audioImportPicker.selectedFile(selectionId)

            override suspend fun importSelectedAudio(
                courseId: String, selectionId: String, onProgress: (AndroidImportProgress) -> Unit,
            ) = audioImportPicker.importSelectedAudio(courseId, selectionId, onProgress)

            override suspend fun attachSelectedAudio(
                lectureId: String, selectionId: String, onProgress: (AndroidImportProgress) -> Unit,
            ) = audioImportPicker.attachSelectedAudio(lectureId, selectionId, onProgress)

            override fun mediaNoteIds(lectureId: String, mediaId: String) = mediaStore.noteIds(lectureId, mediaId)

            override suspend fun saveMediaNoteIds(lectureId: String, mediaId: String, blockIds: List<String>) =
                mediaStore.saveNoteIds(lectureId, mediaId, blockIds)

            override suspend fun summarizeSelectedFile(
                selectionId: String, onProgress: (AndroidImportProgress) -> Unit,
            ): String {
                val settings = importGeminiSettings()
                return audioImportPicker.summarizeSelectedFile(selectionId, onProgress) { file, media ->
                    when {
                        media.canSummarizeWord -> {
                            onProgress(AndroidImportProgress("summarizing"))
                            appGraph.pipeline.summarizeWordDocument(file, inVietnamese = true, settingsOverride = settings)
                        }
                        media.mimeType == "application/pdf" || file.extension.equals("pdf", ignoreCase = true) ->
                            GeminiImportSummary.summarize(file, "application/pdf", settings.apiKey, onProgress)
                        else -> throw AiAdapterException("No readable content was found to summarize.")
                    }
                }
            }

            override suspend fun summarizeSavedImport(
                audioPath: String, durationMs: Long, onProgress: (AndroidImportProgress) -> Unit,
            ): List<ImportedAudioNote> = withContext(Dispatchers.IO) {
                val audio = File(audioPath)
                if (!audio.isFile) throw AiAdapterException("The saved audio is unavailable. Import the file again.")
                val settings = importGeminiSettings()
                GeminiImportSummary.summarizeAudio(audio, durationMs, settings.apiKey, onProgress)
            }

            private suspend fun importGeminiSettings(): AppSettings = withContext(Dispatchers.IO) {
                val settings = appGraph.settingsRepository.getSettings()
                val endpoint = runCatching { java.net.URI(settings.baseUrl) }.getOrNull()
                if (endpoint?.host != "generativelanguage.googleapis.com" || endpoint.scheme != "https" ||
                    endpoint.userInfo != null || endpoint.port !in setOf(-1, 443) || settings.apiKey.isBlank()
                ) throw AiAdapterException("Connect Gemini in Settings to summarize files.")
                settings.copy(consolidatorModel = GeminiImportSummary.MODEL)
            }

            override suspend fun deleteLectureMedia(lectureId: String) {
                mediaStore.delete(lectureId)
            }

            override fun listLectureMedia(lectureId: String) = mediaStore.list(lectureId)

            override fun findLectureMedia(lectureId: String, mediaId: String) =
                mediaStore.find(lectureId, mediaId)

            override fun lectureMediaSummary(lectureId: String, mediaId: String) =
                mediaStore.summary(lectureId, mediaId)

            override fun openLectureFile(filePath: String, mimeType: String, displayName: String): Boolean {
                val uri = FileProvider.getUriForFile(
                    this@MainActivity, "${this@MainActivity.packageName}.lecture-files", File(filePath), displayName,
                )
                val viewer = android.content.Intent(android.content.Intent.ACTION_VIEW)
                    .setDataAndType(uri, mimeType)
                    .addFlags(android.content.Intent.FLAG_GRANT_READ_URI_PERMISSION)
                return try {
                    startActivity(viewer)
                    true
                } catch (_: android.content.ActivityNotFoundException) {
                    false
                }
            }

            override suspend fun summarizeLectureMedia(lectureId: String, mediaId: String): String? {
                if (!mediaSummaryLock.tryLock()) {
                    throw AiAdapterException("Notes are already being generated.")
                }
                try {
                    return kotlinx.coroutines.withContext(kotlinx.coroutines.Dispatchers.IO) {
                        mediaStore.summary(lectureId, mediaId)?.let { return@withContext it }
                        val (media, path) = mediaStore.find(lectureId, mediaId) ?: return@withContext null
                        val file = File(path)
                        val duration = media.durationMs
                        val summary = when {
                            duration != null -> {
                                val lecture = appGraph.repository.getLectureSnapshot(lectureId).lecture
                                appGraph.pipeline.summarizeImportedMedia(lecture.courseId, file, duration)
                            }
                            media.canSummarizeWord -> appGraph.pipeline.summarizeWordDocument(file)
                            else -> return@withContext null
                        }
                        try {
                            mediaStore.saveSummary(lectureId, mediaId, summary)
                        } catch (error: IOException) {
                            throw AiAdapterException("Could not save the summary. Check available storage and try again.", cause = error)
                        }
                        summary
                    }
                } finally {
                    mediaSummaryLock.unlock()
                }
            }

            override fun copyToClipboard(text: String): Boolean =
                exportHelper.copyToClipboard(text)

            override fun launchFileExport(suggestedFileName: String, content: String) {
                runOnUiThread { exportHelper.launchFileExport(suggestedFileName, content) }
            }

            override fun onThemeChanged(theme: AppTheme) {
                runOnUiThread { SystemBarsSync.applyTheme(window, rootContainer, theme) }
            }

            override fun restoreAnchor(blockId: String) {
                runOnUiThread { webViewHost.restoreAnchor(blockId) }
            }

            override fun deleteAudioDirectory(audioPath: String) {
                val trimmed = audioPath.trim()
                if (trimmed.isEmpty()) return
                val parent = File(trimmed).parentFile ?: return
                if (parent.name != "lectures" && parent.exists()) {
                    runCatching { parent.deleteRecursively() }
                }
            }
        }

        webBridge = WebBridge(
            repository = appGraph.repository,
            settingsRepository = appGraph.settingsRepository,
            aiPort = appGraph.aiPort,
            player = appGraph.player,
            captureController = appGraph.captureCoordinator,
            sessionStateStore = appGraph.sessionStateStore,
            platformActions = platformActions,
            transport = bridgeTransport,
            pipelineEvents = appGraph.pipeline.events,
            scope = lifecycleScope,
            lastAbnormalTerminationFlow = appGraph.lastAbnormalTerminationFlow,
            captureSourcesProvider = { appGraph.audioInputDeviceSelector.listAvailableSources() },
            onSourceSelected = { sourceId -> appGraph.selectCaptureSource(sourceId) },
            summarizeSavedAudio = appGraph.pipeline::summarizeSavedAudio,
        )
        webBridge.startObserving()
        webViewHost.mount()

        onBackPressedDispatcher.addCallback(
            this,
            object : OnBackPressedCallback(true) {
                override fun handleOnBackPressed() {
                    if (webViewHost.canGoBack()) {
                        webViewHost.goBack()
                    } else {
                        isEnabled = false
                        onBackPressedDispatcher.onBackPressed()
                    }
                }
            },
        )
    }

    override fun onStart() {
        super.onStart()
        registerHeadsetHotplugCallback()
    }

    override fun onResume() {
        super.onResume()
        if (::webBridge.isInitialized) {
            webBridge.refreshPermissions()
        }
    }

    override fun onStop() {
        unregisterHeadsetHotplugCallback()
        super.onStop()
    }

    override fun onDestroy() {
        unregisterHeadsetHotplugCallback()
        val player = (application as KeyleafApplication).appGraph.player
        if (
            shouldStopOnActivityDestroy(
                isFinishing = isFinishing,
                isPlaying = player.progressFlow.value.isPlaying,
            )
        ) {
            player.stop()
        }
        if (::webBridge.isInitialized) {
            webBridge.stopObserving()
        }
        if (::webViewHost.isInitialized) {
            webViewHost.destroy()
        }
        super.onDestroy()
    }

    private fun registerHeadsetHotplugCallback() {
        if (audioDeviceCallbackRegistered) return
        val manager = audioManager ?: getSystemService(AudioManager::class.java)?.also {
            audioManager = it
        } ?: return
        runCatching {
            manager.registerAudioDeviceCallback(audioDeviceCallback, mainHandler)
            audioDeviceCallbackRegistered = true
        }
    }

    private fun unregisterHeadsetHotplugCallback() {
        if (!audioDeviceCallbackRegistered) return
        audioDeviceCallbackRegistered = false
        runCatching {
            audioManager?.unregisterAudioDeviceCallback(audioDeviceCallback)
        }
    }

    companion object {
        /**
         * Preserves active background lecture playback in `KeyleafPlaybackService` when the
         * activity finishes while audio is playing, stopping only when idle or paused.
         */
        internal fun shouldStopOnActivityDestroy(
            isFinishing: Boolean,
            isPlaying: Boolean,
        ): Boolean = isFinishing && !isPlaying

        internal fun isRelevantHeadsetDeviceType(
            deviceType: Int,
            sdkInt: Int = Build.VERSION.SDK_INT,
        ): Boolean = when (deviceType) {
            AudioDeviceInfo.TYPE_USB_HEADSET,
            AudioDeviceInfo.TYPE_BLUETOOTH_SCO,
            -> true
            else -> sdkInt >= Build.VERSION_CODES.S && deviceType == AudioDeviceInfo.TYPE_BLE_HEADSET
        }
    }
}
