package com.voicenote.audiocapture.ogg

import java.io.ByteArrayOutputStream
import java.io.OutputStream
import java.nio.ByteBuffer
import java.nio.ByteOrder

/**
 * Low-level RFC 3533 Ogg page writer handling 255-byte packet lacing,
 * explicit 0x00 termination on multiples of 255, and max 255 segments per page.
 */
internal class OggPageWriter(
    private val output: OutputStream,
    private val serialNumber: Int,
) {
    private var nextSequenceNumber: Int = 0
    private val segmentLacing = ArrayList<Byte>(255)
    private val payloadBuffer = ByteArrayOutputStream(8192)
    private var pageGranulePosition: Long = -1L
    private var pendingHeaderFlags: Int = 0

    val hasBufferedPackets: Boolean
        get() = segmentLacing.isNotEmpty()

    fun writePacket(
        packet: ByteArray,
        granulePosition: Long,
        headerFlags: Int = 0,
        flushImmediately: Boolean = false,
    ) {
        val totalSegments = (packet.size / 255) + 1
        if (totalSegments <= 255) {
            if (segmentLacing.size + totalSegments > 255) {
                flushCurrentPage()
            }
            if (segmentLacing.isEmpty()) {
                pendingHeaderFlags = headerFlags and 0x03 // BOS / CONT on first entry
            }
            var remaining = packet.size
            while (remaining >= 255) {
                segmentLacing.add(0xFF.toByte())
                remaining -= 255
            }
            segmentLacing.add(remaining.toByte())
            payloadBuffer.write(packet)
            pageGranulePosition = granulePosition
            if ((headerFlags and FLAG_EOS) != 0) {
                pendingHeaderFlags = pendingHeaderFlags or FLAG_EOS
            }
            if (flushImmediately || (headerFlags and FLAG_EOS) != 0) {
                flushCurrentPage()
            }
            return
        }

        // Large packet (> 255*255 bytes): span across continuation pages
        if (segmentLacing.isNotEmpty()) {
            flushCurrentPage()
        }
        var offset = 0
        var isFirst = true
        while (offset < packet.size) {
            val maxChunk = 254 * 255
            val chunkLen = minOf(maxChunk, packet.size - offset)
            val isLast = (offset + chunkLen) == packet.size
            val flags = (if (isFirst) (headerFlags and FLAG_BOS) else FLAG_CONTINUATION) or
                (if (isLast) (headerFlags and FLAG_EOS) else 0)
            var rem = chunkLen
            while (rem >= 255 && segmentLacing.size < 254) {
                segmentLacing.add(0xFF.toByte())
                rem -= 255
            }
            if (isLast) {
                if (rem == 255) {
                    segmentLacing.add(0xFF.toByte())
                    segmentLacing.add(0x00.toByte())
                } else {
                    segmentLacing.add(rem.toByte())
                }
            } else if (rem > 0) {
                segmentLacing.add(rem.toByte())
            }
            payloadBuffer.write(packet, offset, chunkLen)
            pendingHeaderFlags = flags
            pageGranulePosition = if (isLast) granulePosition else -1L
            flushCurrentPage()
            offset += chunkLen
            isFirst = false
        }
    }

    fun flushCurrentPage() {
        if (segmentLacing.isEmpty()) return

        val nSegs = segmentLacing.size
        val payload = payloadBuffer.toByteArray()
        val pageSize = 27 + nSegs + payload.size
        val page = ByteArray(pageSize)
        val buf = ByteBuffer.wrap(page).order(ByteOrder.LITTLE_ENDIAN)

        // Capture pattern "OggS"
        page[0] = 'O'.code.toByte()
        page[1] = 'g'.code.toByte()
        page[2] = 'g'.code.toByte()
        page[3] = 'S'.code.toByte()
        page[4] = 0 // stream_structure_version
        page[5] = pendingHeaderFlags.toByte()
        buf.putLong(6, pageGranulePosition)
        buf.putInt(14, serialNumber)
        buf.putInt(18, nextSequenceNumber++)
        buf.putInt(22, 0) // CRC placeholder
        page[26] = nSegs.toByte()
        for (i in 0 until nSegs) {
            page[27 + i] = segmentLacing[i]
        }
        System.arraycopy(payload, 0, page, 27 + nSegs, payload.size)

        val crc = OggCrc32.compute(page, 0, pageSize)
        buf.putInt(22, crc)

        output.write(page)

        segmentLacing.clear()
        payloadBuffer.reset()
        pageGranulePosition = -1L
        pendingHeaderFlags = 0
    }

    companion object {
        const val FLAG_CONTINUATION: Int = 0x01
        const val FLAG_BOS: Int = 0x02
        const val FLAG_EOS: Int = 0x04
    }
}
