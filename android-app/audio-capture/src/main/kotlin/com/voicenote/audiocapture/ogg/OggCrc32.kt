package com.voicenote.audiocapture.ogg

/**
 * Direct (non-reflected) Ogg CRC-32 per RFC 3533:
 * polynomial = 0x04C11DB7, init = 0x00000000, xorOut = 0x00000000.
 */
object OggCrc32 {
    private const val POLYNOMIAL: Int = 0x04C11DB7

    private val TABLE = IntArray(256) { index ->
        var reg = index shl 24
        repeat(8) {
            reg = if ((reg and Int.MIN_VALUE) != 0) {
                (reg shl 1) xor POLYNOMIAL
            } else {
                reg shl 1
            }
        }
        reg
    }

    fun compute(data: ByteArray, offset: Int = 0, length: Int = data.size - offset): Int {
        var crc = 0
        val end = offset + length
        for (i in offset until end) {
            val tableIndex = ((crc ushr 24) xor (data[i].toInt() and 0xFF)) and 0xFF
            crc = (crc shl 8) xor TABLE[tableIndex]
        }
        return crc
    }
}
