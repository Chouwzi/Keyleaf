package com.keyleaf.app

import android.os.Bundle
import android.widget.FrameLayout
import androidx.activity.OnBackPressedCallback
import androidx.activity.enableEdgeToEdge
import androidx.appcompat.app.AppCompatActivity
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import androidx.lifecycle.lifecycleScope
import com.keyleaf.app.bridge.PermissionKind
import com.keyleaf.app.bridge.PlatformActions
import com.keyleaf.app.bridge.WebBridge
import com.keyleaf.app.bridge.WebMessageBridgeTransport
import com.keyleaf.app.ui.ExportHelper
import com.keyleaf.app.ui.PermissionHelper
import com.keyleaf.app.ui.SystemBarsSync
import com.keyleaf.app.ui.WebViewHost
import com.keyleaf.core.model.AppTheme
import com.keyleaf.core.model.PermissionStatus
import java.io.File

class MainActivity : AppCompatActivity() {

    private lateinit var rootContainer: FrameLayout
    private lateinit var permissionHelper: PermissionHelper
    private lateinit var exportHelper: ExportHelper
    private lateinit var bridgeTransport: WebMessageBridgeTransport
    private lateinit var webBridge: WebBridge
    private lateinit var webViewHost: WebViewHost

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

            override fun requestPermissions(kind: PermissionKind) {
                runOnUiThread { permissionHelper.request(kind) }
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

    override fun onResume() {
        super.onResume()
        if (::webBridge.isInitialized) {
            webBridge.refreshPermissions()
        }
    }

    override fun onDestroy() {
        if (isFinishing) {
            (application as KeyleafApplication).appGraph.player.stop()
        }
        if (::webBridge.isInitialized) {
            webBridge.stopObserving()
        }
        if (::webViewHost.isInitialized) {
            webViewHost.destroy()
        }
        super.onDestroy()
    }
}
