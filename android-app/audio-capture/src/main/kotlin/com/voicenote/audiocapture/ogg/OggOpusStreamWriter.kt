package com.voicenote.audiocapture.ogg

import java.io.OutputStream
import java.nio.ByteBuffer
import java.nio.ByteOrder

/**
 * RFC 7845 Ogg Opus stream writer with 1-packet holdback so finish() always
 * emits a valid EOS (0x04) page with monotonic 48 kHz granule positions.
 */
internal class OggOpusStreamWriter(
    private val output: OutputStream,
    serialNumber: Int,
    private val preSkipSamples48k: Int,
    inputSampleRateHz: Int = 16000,
    channels: Int = 1,
    vendorName: String = "VoiceNote",
) {
    private val pageWriter = OggPageWriter(output, serialNumber)
    private var granule48k: Long = preSkipSamples48k.toLong()
    private var pendingPacket: ByteArray? = null
    private var pendingGranule: Long = 0L
    private var finished: Boolean = false

    init {
        val opusHead = buildOpusHead(channels, preSkipSamples48k, inputSampleRateHz)
        pageWriter.writePacket(
            packet = opusHead,
            granulePosition = 0L,
            headerFlags = OggPageWriter.FLAG_BOS,
            flushImmediately = true,
        )

        val opusTags = buildOpusTags(vendorName)
        pageWriter.writePacket(
            packet = opusTags,
            granulePosition = 0L,
            headerFlags = 0,
            flushImmediately = true,
        )
    }

    fun writeAudioPacket(packet: ByteArray, durationSamples48k: Long = 960L) {
        check(!finished) { "OggOpusStreamWriter already finished" }
        val prev = pendingPacket
        if (prev != null) {
            pageWriter.writePacket(
                packet = prev,
                granulePosition = pendingGranule,
                headerFlags = 0,
                flushImmediately = false,
            )
        }
        granule48k += durationSamples48k
        pendingPacket = packet
        pendingGranule = granule48k
    }

    /**
     * Flushes all completed packets prior to the 1-packet EOS holdback to the underlying OutputStream.
     */
    fun flushBufferedPages() {
        pageWriter.flushCurrentPage()
        output.flush()
    }

    fun finish() {
        if (finished) return
        finished = true
        val last = pendingPacket
        if (last != null) {
            pageWriter.writePacket(
                packet = last,
                granulePosition = pendingGranule,
                headerFlags = OggPageWriter.FLAG_EOS,
                flushImmediately = true,
            )
            pendingPacket = null
        } else {
            // RFC 7845 requires at least 1 audio packet; emit 20ms RFC 6716 silence frame
            val silencePacket = byteArrayOf(0xF8.toByte(), 0xFF.toByte(), 0xFE.toByte())
            pageWriter.writePacket(
                packet = silencePacket,
                granulePosition = maxOf(preSkipSamples48k.toLong(), 960L),
                headerFlags = OggPageWriter.FLAG_EOS,
                flushImmediately = true,
            )
        }
        output.flush()
    }

    private fun buildOpusHead(channels: Int, preSkip48k: Int, inputSampleRateHz: Int): ByteArray {
        val bytes = ByteArray(19)
        val buf = ByteBuffer.wrap(bytes).order(ByteOrder.LITTLE_ENDIAN)
        "OpusHead".toByteArray(Charsets.US_ASCII).copyInto(bytes, 0)
        bytes[8] = 1 // version
        bytes[9] = channels.toByte()
        buf.putShort(10, preSkip48k.toShort())
        buf.putInt(12, inputSampleRateHz)
        buf.putShort(16, 0) // output gain
        bytes[18] = 0 // mapping family 0
        return bytes
    }

    private fun buildOpusTags(vendor: String): ByteArray {
        val vendorBytes = vendor.toByteArray(Charsets.UTF_8)
        val bytes = ByteArray(8 + 4 + vendorBytes.size + 4)
        val buf = ByteBuffer.wrap(bytes).order(ByteOrder.LITTLE_ENDIAN)
        "OpusTags".toByteArray(Charsets.US_ASCII).copyInto(bytes, 0)
        buf.putInt(8, vendorBytes.size)
        vendorBytes.copyInto(bytes, 12)
        buf.putInt(12 + vendorBytes.size, 0) // 0 comments
        return bytes
    }
}
