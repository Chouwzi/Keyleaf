package com.voicenote.audiocapture.ogg

/**
 * Inspects RFC 6716 Opus TOC byte + frame count code to return exact 48 kHz sample duration.
 */
internal object OpusTocInspector {

    fun packetDuration48k(packet: ByteArray): Long {
        if (packet.isEmpty()) return 960L
        val toc = packet[0].toInt() and 0xFF
        val config = (toc ushr 3) and 0x1F
        val frameSamples48k = frameSamplesFromConfig(config)
        val frameCount = when (toc and 0x03) {
            0 -> 1
            1, 2 -> 2
            else -> {
                if (packet.size >= 2) packet[1].toInt() and 0x3F else 1
            }
        }
        return (frameSamples48k * frameCount.coerceAtLeast(1)).toLong()
    }

    private fun frameSamplesFromConfig(config: Int): Int = when (config) {
        // SILK-only NB/MB/WB (configs 0..11) and Hybrid SWB/FB (configs 12..15)
        0, 4, 8, 12, 14 -> 480   // 10 ms
        1, 5, 9, 13, 15 -> 960   // 20 ms
        2, 6, 10 -> 1920         // 40 ms
        3, 7, 11 -> 2880         // 60 ms
        // CELT-only (configs 16..31)
        16, 20, 24, 28 -> 120    // 2.5 ms
        17, 21, 25, 29 -> 240    // 5 ms
        18, 22, 26, 30 -> 480    // 10 ms
        19, 23, 27, 31 -> 960    // 20 ms
        else -> 960
    }
}
