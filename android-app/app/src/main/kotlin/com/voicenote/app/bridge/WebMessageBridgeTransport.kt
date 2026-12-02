package com.voicenote.app.bridge

import android.net.Uri
import android.os.Handler
import android.os.Looper
import android.webkit.JavascriptInterface
import android.webkit.WebView
import androidx.webkit.WebMessageCompat
import androidx.webkit.WebMessagePortCompat
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature

class WebMessageBridgeTransport(
    private val onInboundFromWeb: (String) -> Unit,
) : BridgeTransport {

    private val mainHandler = Handler(Looper.getMainLooper())
    private val lock = Any()
    private val pendingOutbound = ArrayDeque<String>()

    private var webView: WebView? = null
    private var portToWeb: WebMessagePortCompat? = null

    fun attachToWebView(view: WebView) {
        synchronized(lock) {
            webView = view
            portToWeb = null
        }
        view.addJavascriptInterface(this, NATIVE_INTERFACE_NAME)
    }

    fun onPageFinished(view: WebView) {
        mainHandler.post {
            ensurePortChannel(view)
        }
    }

    @JavascriptInterface
    fun postMessage(rawJson: String) {
        mainHandler.post {
            val view = synchronized(lock) { webView }
            if (view != null && synchronized(lock) { portToWeb == null }) {
                ensurePortChannel(view)
            }
        }
        onInboundFromWeb(rawJson)
    }

    override fun sendToWeb(rawJson: String) {
        mainHandler.post {
            val port = synchronized(lock) {
                val activePort = portToWeb
                if (activePort == null) {
                    if (pendingOutbound.size >= MAX_PENDING_OUTBOUND) {
                        pendingOutbound.removeFirst()
                    }
                    pendingOutbound.addLast(rawJson)
                }
                activePort
            }
            if (
                port != null &&
                WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_PORT_POST_MESSAGE)
            ) {
                runCatching {
                    port.postMessage(WebMessageCompat(rawJson))
                }
            }
        }
    }

    fun detach() {
        val port = synchronized(lock) {
            val existing = portToWeb
            portToWeb = null
            webView = null
            pendingOutbound.clear()
            existing
        }
        if (port != null && WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_PORT_CLOSE)) {
            runCatching { port.close() }
        }
    }

    private fun ensurePortChannel(view: WebView) {
        val alreadyAttached = synchronized(lock) { portToWeb != null || webView !== view }
        if (alreadyAttached) return

        if (
            !WebViewFeature.isFeatureSupported(WebViewFeature.CREATE_WEB_MESSAGE_CHANNEL) ||
            !WebViewFeature.isFeatureSupported(WebViewFeature.POST_WEB_MESSAGE) ||
            !WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_PORT_SET_MESSAGE_CALLBACK) ||
            !WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_PORT_POST_MESSAGE)
        ) {
            return
        }

        val channel = WebViewCompat.createWebMessageChannel(view)
        if (channel.size < 2) return
        val localPort = channel[0]
        val remotePort = channel[1]

        localPort.setWebMessageCallback(
            object : WebMessagePortCompat.WebMessageCallbackCompat() {
                override fun onMessage(port: WebMessagePortCompat, message: WebMessageCompat?) {
                    val data = message?.data ?: return
                    onInboundFromWeb(data)
                }
            },
        )

        if (!WebViewFeature.isFeatureSupported(WebViewFeature.POST_WEB_MESSAGE)) return
        if (WebViewFeature.isFeatureSupported(WebViewFeature.POST_WEB_MESSAGE)) {
            WebViewCompat.postWebMessage(
                view,
                WebMessageCompat("voicenote-port", arrayOf(remotePort)),
                Uri.EMPTY,
            )
        }

        val toFlush: List<String> = synchronized(lock) {
            portToWeb = localPort
            val drained = pendingOutbound.toList()
            pendingOutbound.clear()
            drained
        }
        for (raw in toFlush) {
            runCatching {
                localPort.postMessage(WebMessageCompat(raw))
            }
        }
    }

    companion object {
        private const val NATIVE_INTERFACE_NAME = "__voiceNoteNative"
        private const val MAX_PENDING_OUTBOUND = 256
    }
}
