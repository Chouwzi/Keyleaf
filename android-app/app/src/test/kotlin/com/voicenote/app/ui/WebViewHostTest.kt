package com.voicenote.app.ui

import android.webkit.WebSettings
import com.voicenote.app.ui.WebViewHost.NavigationDecision
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

class WebViewHostTest {

    @Test
    fun buildRestoreAnchorScriptUsesCssEscapeForBackslashQuotesAndNewlines() {
        val ids = listOf(
            "blk\\backslash",
            "blk\"quote",
            "blk\\\"slashquote",
            "blk\nnewline",
        )
        for (id in ids) {
            val script = WebViewHost.buildRestoreAnchorScript(id)
            assertTrue(
                script.contains("CSS.escape(targetId)"),
                "Expected CSS.escape(targetId) in restoreAnchor script for $id",
            )
            assertFalse(
                script.contains("targetId.replace"),
                "Legacy partial quote replace must be replaced by CSS.escape",
            )
        }
        val newlineScript = WebViewHost.buildRestoreAnchorScript("blk\nnewline")
        assertTrue(newlineScript.contains("\"blk\\nnewline\""))
        val slashQuoteScript = WebViewHost.buildRestoreAnchorScript("blk\\\"slashquote")
        assertTrue(slashQuoteScript.contains("\"blk\\\\\\\"slashquote\""))
    }

    @Test
    fun mixedContentModeDisallowsMixedContentInReleaseAndAllowsCompatibilityInDebug() {
        assertEquals(
            WebSettings.MIXED_CONTENT_NEVER_ALLOW,
            WebViewHost.resolveMixedContentMode(isDebugBuild = false),
        )
        assertEquals(
            WebSettings.MIXED_CONTENT_COMPATIBILITY_MODE,
            WebViewHost.resolveMixedContentMode(isDebugBuild = true),
        )
    }

    @Test
    fun navigationPolicyAllowsOnlyProductionAssetOriginInReleaseAndLocalViteInDebug() {
        assertEquals(
            NavigationDecision.ALLOW_IN_WEBVIEW,
            WebViewHost.classifyNavigationUrl(WebViewHost.PRODUCTION_URL, isDebugBuild = false),
        )
        assertEquals(
            NavigationDecision.ALLOW_IN_WEBVIEW,
            WebViewHost.classifyNavigationUrl(
                "https://appassets.androidplatform.net:443/assets/web/index.html",
                isDebugBuild = false,
            ),
        )

        // Dev server URLs allowed in WebView strictly in debug builds
        assertEquals(
            NavigationDecision.ALLOW_IN_WEBVIEW,
            WebViewHost.classifyNavigationUrl("http://127.0.0.1:5173/?bridge=android", isDebugBuild = true),
        )
        assertEquals(
            NavigationDecision.ALLOW_IN_WEBVIEW,
            WebViewHost.classifyNavigationUrl("http://localhost:5173/?bridge=android", isDebugBuild = true),
        )
        // Release builds must NEVER load local dev server origins inside the privileged WebView
        assertEquals(
            NavigationDecision.OPEN_IN_CUSTOM_TAB,
            WebViewHost.classifyNavigationUrl("http://127.0.0.1:5173/?bridge=android", isDebugBuild = false),
        )
        assertEquals(
            NavigationDecision.OPEN_IN_CUSTOM_TAB,
            WebViewHost.classifyNavigationUrl("http://localhost:5173/?bridge=android", isDebugBuild = false),
        )
        // Wrong port or scheme on allowlisted hosts must NOT load inside WebView
        assertEquals(
            NavigationDecision.OPEN_IN_CUSTOM_TAB,
            WebViewHost.classifyNavigationUrl("http://appassets.androidplatform.net/assets/web/index.html", isDebugBuild = true),
        )
        assertEquals(
            NavigationDecision.OPEN_IN_CUSTOM_TAB,
            WebViewHost.classifyNavigationUrl("https://appassets.androidplatform.net:8443/assets/web/index.html", isDebugBuild = true),
        )
        assertEquals(
            NavigationDecision.OPEN_IN_CUSTOM_TAB,
            WebViewHost.classifyNavigationUrl("http://127.0.0.1:8045/v1", isDebugBuild = true),
        )
        assertEquals(
            NavigationDecision.OPEN_IN_CUSTOM_TAB,
            WebViewHost.classifyNavigationUrl("https://appassets.androidplatform.net.evil.com/", isDebugBuild = false),
        )
    }

    @Test
    fun navigationPolicyRoutesExternalHttpAndHttpsToCustomTabsAndBlocksDangerousSchemes() {
        assertEquals(
            NavigationDecision.OPEN_IN_CUSTOM_TAB,
            WebViewHost.classifyNavigationUrl("https://example.edu/clrs", isDebugBuild = false),
        )
        assertEquals(
            NavigationDecision.OPEN_IN_CUSTOM_TAB,
            WebViewHost.classifyNavigationUrl("http://example.org/notes", isDebugBuild = false),
        )

        val blockedUrls = listOf(
            null,
            "",
            "   ",
            "javascript:alert(1)",
            "JAVASCRIPT:window.__voiceNoteNative.postMessage('{}')",
            "file:///etc/passwd",
            "file:///android_asset/web/index.html",
            "intent://scan/#Intent;scheme=zxing;package=com.example;end",
            "content://com.voicenote.provider/secrets",
            "data:text/html,<script>alert(1)</script>",
            "blob:https://appassets.androidplatform.net/1234",
            "about:blank",
            "https://appassets.androidplatform.net@evil.com/phish",
            "https://user:pass@example.com/login",
            "https://appassets.androidplatform.net\\@evil.com/",
            "https:///missing-host",
            "http:opaque-path",
            "https://example.com/\nnewline",
        )
        for (url in blockedUrls) {
            assertEquals(
                NavigationDecision.BLOCK,
                WebViewHost.classifyNavigationUrl(url, isDebugBuild = false),
                "Expected release build to BLOCK url: $url",
            )
            assertEquals(
                NavigationDecision.BLOCK,
                WebViewHost.classifyNavigationUrl(url, isDebugBuild = true),
                "Expected debug build to BLOCK url: $url",
            )
        }
    }

    @Test
    fun navigationPolicyBlocksNonAllowlistedSubframeNavigationsInsteadOfLaunchingCustomTabs() {
        assertEquals(
            NavigationDecision.OPEN_IN_CUSTOM_TAB,
            WebViewHost.classifyNavigationUrl(
                "https://example.edu/clrs",
                isDebugBuild = false,
                isForMainFrame = true,
            ),
        )
        assertEquals(
            NavigationDecision.BLOCK,
            WebViewHost.classifyNavigationUrl(
                "https://example.edu/clrs",
                isDebugBuild = false,
                isForMainFrame = false,
            ),
        )
        assertEquals(
            NavigationDecision.BLOCK,
            WebViewHost.classifyNavigationUrl(
                "http://evil.example/hijack",
                isDebugBuild = true,
                isForMainFrame = false,
            ),
        )
        assertEquals(
            NavigationDecision.ALLOW_IN_WEBVIEW,
            WebViewHost.classifyNavigationUrl(
                WebViewHost.PRODUCTION_URL,
                isDebugBuild = false,
                isForMainFrame = false,
            ),
        )
    }
}
