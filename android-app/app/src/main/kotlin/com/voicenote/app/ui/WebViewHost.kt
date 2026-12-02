package com.voicenote.app.ui

import android.annotation.SuppressLint
import android.content.Intent
import android.graphics.Color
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
import androidx.webkit.WebViewAssetLoader
import com.voicenote.app.BuildConfig
import com.voicenote.app.bridge.WebMessageBridgeTransport
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json
import org.json.JSONObject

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
                mediaPlaybackRequiresUserGesture = false
                mixedContentMode = WebSettings.MIXED_CONTENT_COMPATIBILITY_MODE
            }
        }
        if (BuildConfig.DEBUG) {
            WebView.setWebContentsDebuggingEnabled(true)
        }

        transport.attachToWebView(view)

        view.webViewClient = object : WebViewClient() {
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

    private fun resolveInitialUrl(intent: Intent?): String {
        if (BuildConfig.DEBUG && intent?.getBooleanExtra(EXTRA_DEV_MODE, false) == true) {
            val customDevUrl = intent.getStringExtra(EXTRA_DEV_URL)?.trim()
            if (!customDevUrl.isNullOrBlank()) {
                return customDevUrl
            }
            return DEFAULT_DEV_URL
        }
        return PRODUCTION_URL
    }

    companion object {
        const val PRODUCTION_URL = "https://appassets.androidplatform.net/assets/web/index.html?bridge=android"
        const val DEFAULT_DEV_URL = "http://127.0.0.1:5173/?bridge=android"
        const val EXTRA_DEV_MODE = "com.voicenote.app.extra.DEV_MODE"
        const val EXTRA_DEV_URL = "com.voicenote.app.extra.DEV_URL"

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
