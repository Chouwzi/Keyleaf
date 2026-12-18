package com.keyleaf.app.bridge

fun interface BridgeTransport {
    fun sendToWeb(rawJson: String)
}
