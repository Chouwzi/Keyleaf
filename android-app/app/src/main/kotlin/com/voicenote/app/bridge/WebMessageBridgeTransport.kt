package com.voicenote.app.bridge

import android.os.Handler
import android.os.Looper
import android.webkit.WebView
import androidx.webkit.JavaScriptReplyProxy
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import com.voicenote.app.BuildConfig

class WebMessageBridgeTransport(
    private val isDebugBuild: Boolean = BuildConfig.DEBUG,
    private val mainThreadPoster: ((() -> Unit) -> Unit)? = null,
    private val onInboundFromWeb: (String) -> Unit,
) : BridgeTransport {

    internal fun interface OutboundReplySender {
        fun postMessage(rawJson: String)
    }

    private val allowedOriginRules: Set<String> = allowedOriginRules(isDebugBuild)
    private val lock = Any()
    private val pendingOutbound = ArrayDeque<String>()

    private var webView: WebView? = null
    private var replySender: OutboundReplySender? = null

    fun attachToWebView(view: WebView) {
        detach()
        synchronized(lock) {
            webView = view
            replySender = null
        }
        if (!WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) {
            return
        }
        WebViewCompat.addWebMessageListener(
            view,
            HOST_LINK_OBJECT_NAME,
            allowedOriginRules,
        ) { _, message, sourceOrigin, isMainFrame, replyProxy: JavaScriptReplyProxy ->
            handleVerifiedInbound(
                rawData = message.data,
                sourceOrigin = sourceOrigin.toString(),
                isMainFrame = isMainFrame,
                sender = OutboundReplySender { payload ->
                    if (WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) {
                        replyProxy.postMessage(payload)
                    }
                },
            )
        }
    }

    /**
     * Kept for WebViewHost lifecycle compatibility. With WebViewCompat.addWebMessageListener,
     * the WebView initiates the handshake by sending `notebook.ready` on load, which may run
     * before onPageFinished completes — so this callback must never clear an active replySender.
     */
    fun onPageFinished(view: WebView) {
        // Intentional no-op: replySender is replaced atomically on each verified inbound frame
        // and cleared on detach().
    }

    override fun sendToWeb(rawJson: String) {
        postOnMainThread {
            val activeSender = synchronized(lock) {
                val sender = replySender
                if (sender == null) {
                    if (pendingOutbound.size >= MAX_PENDING_OUTBOUND) {
                        pendingOutbound.removeFirst()
                    }
                    pendingOutbound.addLast(rawJson)
                }
                sender
            }
            if (activeSender != null) {
                runCatching { activeSender.postMessage(rawJson) }
            }
        }
    }

    fun detach() {
        val previousView = synchronized(lock) {
            val view = webView
            webView = null
            replySender = null
            pendingOutbound.clear()
            view
        }
        if (previousView != null && WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) {
            runCatching {
                WebViewCompat.removeWebMessageListener(previousView, HOST_LINK_OBJECT_NAME)
            }
        }
    }

    internal fun handleVerifiedInbound(
        rawData: String?,
        sourceOrigin: String?,
        isMainFrame: Boolean,
        sender: OutboundReplySender,
    ): Boolean {
        if (!shouldAcceptInboundMessage(sourceOrigin, isMainFrame, allowedOriginRules)) {
            return false
        }
        val toFlush: List<String> = synchronized(lock) {
            replySender = sender
            val drained = pendingOutbound.toList()
            pendingOutbound.clear()
            drained
        }
        for (queued in toFlush) {
            runCatching { sender.postMessage(queued) }
        }
        if (rawData != null) {
            onInboundFromWeb(rawData)
        }
        return true
    }

    private fun postOnMainThread(block: () -> Unit) {
        val customPoster = mainThreadPoster
        if (customPoster != null) {
            customPoster(block)
            return
        }
        val mainLooper = runCatching { Looper.getMainLooper() }.getOrNull()
        if (mainLooper != null) {
            Handler(mainLooper).post(block)
        } else {
            block()
        }
    }

    companion object {
        const val HOST_LINK_OBJECT_NAME = "__voiceNoteHostLink"
        const val MAX_PENDING_OUTBOUND = 256
        const val PRODUCTION_ORIGIN = "https://appassets.androidplatform.net"
        const val DEBUG_DEV_ORIGIN = "http://127.0.0.1:5173"

        internal fun allowedOriginRules(isDebugBuild: Boolean): Set<String> =
            if (isDebugBuild) {
                setOf(PRODUCTION_ORIGIN, DEBUG_DEV_ORIGIN)
            } else {
                setOf(PRODUCTION_ORIGIN)
            }

        internal fun shouldAcceptInboundMessage(
            sourceOrigin: String?,
            isMainFrame: Boolean,
            allowedOrigins: Set<String>,
        ): Boolean = isMainFrame && sourceOrigin != null && sourceOrigin in allowedOrigins
    }
}
