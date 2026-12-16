package com.keyleaf.app.ui

import android.annotation.SuppressLint
import android.content.Intent
import android.graphics.Color
import android.net.Uri
import android.os.Build
import android.view.View
import android.view.ViewGroup
import android.webkit.RenderProcessGoneDetail
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.FrameLayout
import androidx.appcompat.app.AppCompatActivity
import androidx.browser.customtabs.CustomTabsIntent
import androidx.webkit.WebViewAssetLoader
import com.keyleaf.app.BuildConfig
import com.keyleaf.app.bridge.WebMessageBridgeTransport
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json
import org.json.JSONObject
import java.net.URI
import java.util.Locale

class WebViewHost(
    private val activity: AppCompatActivity,
    private val container: FrameLayout,
    private val transport: WebMessageBridgeTransport,
    intent: Intent?,
) {
    private val assetLoader = WebViewAssetLoader.Builder()
        .addPathHandler("/assets/", WebViewAssetLoader.AssetsPathHandler(activity))
        .build()

    private val initialUrl: String = resolveInitialUrl(intent)
    private var webView: WebView? = null
    private var fellBackFromDevServer = false

    fun mount() {
        applyHighestRefreshRate()
        createAndLoadWebView(initialUrl)
    }

    fun restoreAnchor(blockId: String) {
        val view = webView ?: return
        val script = buildRestoreAnchorScript(blockId)
        view.post {
            if (view === webView) {
                view.evaluateJavascript(script, null)
            }
        }
    }

    fun canGoBack(): Boolean = webView?.canGoBack() == true

    fun goBack() {
        webView?.goBack()
    }

    fun destroy() {
        transport.detach()
        webView?.let { existing ->
            container.removeView(existing)
            existing.stopLoading()
            existing.destroy()
        }
        webView = null
    }

    @SuppressLint("SetJavaScriptEnabled")
    private fun createAndLoadWebView(url: String) {
        val view = WebView(activity).apply {
            setBackgroundColor(Color.TRANSPARENT)
            overScrollMode = View.OVER_SCROLL_NEVER
            isHorizontalScrollBarEnabled = false
            setLayerType(View.LAYER_TYPE_HARDWARE, null)
            settings.apply {
                javaScriptEnabled = true
                domStorageEnabled = true
                allowFileAccess = false
                allowContentAccess = false
                setSupportZoom(false)
                builtInZoomControls = false
                displayZoomControls = false
                setSupportMultipleWindows(false)
                mediaPlaybackRequiresUserGesture = false
                mixedContentMode = resolveMixedContentMode(BuildConfig.DEBUG)
            }
        }
        if (BuildConfig.DEBUG) {
            WebView.setWebContentsDebuggingEnabled(true)
        }

        transport.attachToWebView(view)

        view.webViewClient = object : WebViewClient() {
            override fun shouldOverrideUrlLoading(
                view: WebView,
                request: WebResourceRequest,
            ): Boolean {
                val targetUri = request.url
                return when (
                    classifyNavigationUrl(
                        rawUrl = targetUri?.toString(),
                        isDebugBuild = BuildConfig.DEBUG,
                        isForMainFrame = request.isForMainFrame,
                    )
                ) {
                    NavigationDecision.ALLOW_IN_WEBVIEW -> false
                    NavigationDecision.OPEN_IN_CUSTOM_TAB -> {
                        if (targetUri != null) {
                            openExternalInCustomTab(targetUri)
                        }
                        true
                    }
                    NavigationDecision.BLOCK -> true
                }
            }

            override fun shouldInterceptRequest(
                view: WebView,
                request: WebResourceRequest,
            ): WebResourceResponse? = assetLoader.shouldInterceptRequest(request.url)

            override fun onPageFinished(view: WebView, url: String?) {
                super.onPageFinished(view, url)
                transport.onPageFinished(view)
            }

            override fun onReceivedError(
                view: WebView,
                request: WebResourceRequest,
                error: WebResourceError,
            ) {
                super.onReceivedError(view, request, error)
                if (request.isForMainFrame && url != PRODUCTION_URL && !fellBackFromDevServer) {
                    fellBackFromDevServer = true
                    view.loadUrl(PRODUCTION_URL)
                }
            }

            override fun onRenderProcessGone(
                view: WebView,
                detail: RenderProcessGoneDetail,
            ): Boolean {
                recoverFromRendererCrash(view)
                return true
            }
        }

        container.removeAllViews()
        container.addView(
            view,
            FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT,
            ),
        )
        webView = view
        view.loadUrl(url)
    }

    private fun recoverFromRendererCrash(deadView: WebView) {
        transport.detach()
        if (webView === deadView) {
            webView = null
        }
        container.removeView(deadView)
        runCatching { deadView.destroy() }
        createAndLoadWebView(if (fellBackFromDevServer) PRODUCTION_URL else initialUrl)
    }

    private fun applyHighestRefreshRate() {
        val display = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            activity.display
        } else {
            @Suppress("DEPRECATION")
            activity.windowManager.defaultDisplay
        } ?: return

        val currentMode = display.mode
        val highestMode = display.supportedModes
            .filter {
                it.physicalWidth == currentMode.physicalWidth &&
                    it.physicalHeight == currentMode.physicalHeight
            }
            .maxByOrNull { it.refreshRate }
            ?: return

        val attrs = activity.window.attributes
        if (attrs.preferredDisplayModeId != highestMode.modeId) {
            attrs.preferredDisplayModeId = highestMode.modeId
            activity.window.attributes = attrs
        }
    }

    private fun openExternalInCustomTab(uri: Uri) {
        runCatching {
            CustomTabsIntent.Builder()
                .setShowTitle(true)
                .build()
                .launchUrl(activity, uri)
        }.onFailure {
            runCatching {
                val fallbackIntent = Intent(Intent.ACTION_VIEW, uri).apply {
                    addCategory(Intent.CATEGORY_BROWSABLE)
                }
                activity.startActivity(fallbackIntent)
            }
        }
    }

    private fun resolveInitialUrl(intent: Intent?): String {
        if (BuildConfig.DEBUG && intent?.getBooleanExtra(EXTRA_DEV_MODE, false) == true) {
            val customDevUrl = intent.getStringExtra(EXTRA_DEV_URL)?.trim()
            if (
                !customDevUrl.isNullOrBlank() &&
                classifyNavigationUrl(customDevUrl, isDebugBuild = true) == NavigationDecision.ALLOW_IN_WEBVIEW
            ) {
                return customDevUrl
            }
            return DEFAULT_DEV_URL
        }
        return if (BuildConfig.APPLICATION_ID.startsWith("com.keyleaf.app.webpreview")) "$PRODUCTION_URL&view=home" else PRODUCTION_URL
    }

    internal enum class NavigationDecision {
        ALLOW_IN_WEBVIEW,
        OPEN_IN_CUSTOM_TAB,
        BLOCK,
    }

    companion object {
        const val PRODUCTION_URL = "https://appassets.androidplatform.net/assets/web/index.html?bridge=android"
        const val DEFAULT_DEV_URL = "http://127.0.0.1:5173/?bridge=android"
        const val EXTRA_DEV_MODE = "com.keyleaf.app.extra.DEV_MODE"
        const val EXTRA_DEV_URL = "com.keyleaf.app.extra.DEV_URL"
        private const val PRODUCTION_HOST = "appassets.androidplatform.net"
        private const val DEV_SERVER_PORT = 5173
        private val DEBUG_DEV_HOSTS = setOf("127.0.0.1", "localhost")
        private val ALLOWED_PROD_AUTHORITIES = setOf(PRODUCTION_HOST, "$PRODUCTION_HOST:443")
        private val ALLOWED_DEBUG_AUTHORITIES = setOf("127.0.0.1:$DEV_SERVER_PORT", "localhost:$DEV_SERVER_PORT")

        internal fun resolveMixedContentMode(isDebugBuild: Boolean): Int =
            if (isDebugBuild) {
                WebSettings.MIXED_CONTENT_COMPATIBILITY_MODE
            } else {
                WebSettings.MIXED_CONTENT_NEVER_ALLOW
            }

        internal fun classifyNavigationUrl(
            rawUrl: String?,
            isDebugBuild: Boolean,
            isForMainFrame: Boolean = true,
        ): NavigationDecision {
            val trimmed = rawUrl?.trim()
            if (trimmed.isNullOrEmpty()) return NavigationDecision.BLOCK
            if (trimmed.contains('\\') || trimmed.any { it.code < 0x20 || it.code == 0x7F }) {
                return NavigationDecision.BLOCK
            }
            val uri = runCatching { URI(trimmed) }.getOrNull() ?: return NavigationDecision.BLOCK
            val scheme = uri.scheme?.lowercase(Locale.ROOT) ?: return NavigationDecision.BLOCK
            if (scheme != "https" && scheme != "http") {
                return NavigationDecision.BLOCK
            }
            if (uri.rawUserInfo != null || uri.userInfo != null) {
                return NavigationDecision.BLOCK
            }
            val host = uri.host?.lowercase(Locale.ROOT)
            val rawAuthority = uri.rawAuthority?.lowercase(Locale.ROOT)
            if (host.isNullOrBlank() || rawAuthority.isNullOrBlank()) {
                return NavigationDecision.BLOCK
            }
            val port = uri.port

            if (
                scheme == "https" &&
                host == PRODUCTION_HOST &&
                (port == -1 || port == 443) &&
                rawAuthority in ALLOWED_PROD_AUTHORITIES
            ) {
                return NavigationDecision.ALLOW_IN_WEBVIEW
            }
            if (
                isDebugBuild &&
                scheme == "http" &&
                host in DEBUG_DEV_HOSTS &&
                port == DEV_SERVER_PORT &&
                rawAuthority in ALLOWED_DEBUG_AUTHORITIES
            ) {
                return NavigationDecision.ALLOW_IN_WEBVIEW
            }
            return if (isForMainFrame) {
                NavigationDecision.OPEN_IN_CUSTOM_TAB
            } else {
                NavigationDecision.BLOCK
            }
        }

        internal fun buildRestoreAnchorScript(blockId: String): String {
            val quotedId = runCatching { JSONObject.quote(blockId) }.getOrNull()
                ?: Json.encodeToString(blockId)
            return """
                (function(targetId) {
                  var tries = 0;
                  function scrollNow(el) {
                    requestAnimationFrame(function() {
                      requestAnimationFrame(function() {
                        if (el && el.isConnected) {
                          el.scrollIntoView({ behavior: 'auto', block: 'center' });
                        }
                      });
                    });
                  }
                  function attempt() {
                    var selector = '[data-block-id="' + CSS.escape(targetId) + '"]';
                    var el = document.querySelector(selector);
                    if (el) {
                      scrollNow(el);
                      return;
                    }
                    if (tries++ < 10) {
                      requestAnimationFrame(attempt);
                    }
                  }
                  requestAnimationFrame(attempt);
                })($quotedId);
            """.trimIndent()
        }
    }
}
