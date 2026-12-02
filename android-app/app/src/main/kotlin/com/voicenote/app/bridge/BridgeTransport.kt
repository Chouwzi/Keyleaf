package com.voicenote.app.bridge

fun interface BridgeTransport {
    fun sendToWeb(rawJson: String)
}
