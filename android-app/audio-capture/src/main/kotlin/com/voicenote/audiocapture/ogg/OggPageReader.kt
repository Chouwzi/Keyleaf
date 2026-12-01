package com.voicenote.audiocapture.ogg

import java.nio.ByteBuffer
import java.nio.ByteOrder

internal data class ParsedOggPage(
    val headerType: Int,
    val granulePosition: Long,
    val serialNumber: Int,
    val pageSequenceNumber: Int,
    val lacingValues: IntArray,
    val payload: ByteArray,
)

internal object OggPageReader {

    fun readAllPages(data: ByteArray): List<ParsedOggPage> {
        val pages = ArrayList<ParsedOggPage>()
        var offset = 0
        while (offset < data.size) {
            require(offset + 27 <= data.size) {
                "Truncated Ogg page header at offset $offset (size=${data.size})"
            }
            require(
                data[offset] == 'O'.code.toByte() &&
                    data[offset + 1] == 'g'.code.toByte() &&
                    data[offset + 2] == 'g'.code.toByte() &&
                    data[offset + 3] == 'S'.code.toByte(),
            ) {
                "Invalid OggS magic at offset $offset"
            }
            val version = data[offset + 4].toInt() and 0xFF
            require(version == 0) { "Unsupported Ogg version $version at offset $offset" }

            val buf = ByteBuffer.wrap(data, offset, 27).order(ByteOrder.LITTLE_ENDIAN)
            val headerType = data[offset + 5].toInt() and 0xFF
            val granule = buf.getLong(offset + 6)
            val serial = buf.getInt(offset + 14)
            val seqNum = buf.getInt(offset + 18)
            val expectedCrc = buf.getInt(offset + 22)
            val nSegs = data[offset + 26].toInt() and 0xFF

            val headerEnd = offset + 27 + nSegs
            require(headerEnd <= data.size) { "Truncated Ogg lacing table at offset $offset" }

            val lacing = IntArray(nSegs)
            var payloadLen = 0
            for (i in 0 until nSegs) {
                val seg = data[offset + 27 + i].toInt() and 0xFF
                lacing[i] = seg
                payloadLen += seg
            }
            val pageEnd = headerEnd + payloadLen
            require(pageEnd <= data.size) { "Truncated Ogg payload at offset $offset" }

            // Verify CRC32 with bytes 22..25 zeroed
            val pageCopy = data.copyOfRange(offset, pageEnd)
            pageCopy[22] = 0
            pageCopy[23] = 0
            pageCopy[24] = 0
            pageCopy[25] = 0
            val actualCrc = OggCrc32.compute(pageCopy, 0, pageCopy.size)
            require(actualCrc == expectedCrc) {
                "Ogg CRC32 mismatch on page $seqNum: expected=0x${expectedCrc.toUInt().toString(16)}, actual=0x${actualCrc.toUInt().toString(16)}"
            }

            val payload = data.copyOfRange(headerEnd, pageEnd)
            pages.add(
                ParsedOggPage(
                    headerType = headerType,
                    granulePosition = granule,
                    serialNumber = serial,
                    pageSequenceNumber = seqNum,
                    lacingValues = lacing,
                    payload = payload,
                ),
            )
            offset = pageEnd
        }
        return pages
    }
}
