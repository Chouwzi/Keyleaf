package com.voicenote.app.ui

import kotlin.test.Test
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
}
