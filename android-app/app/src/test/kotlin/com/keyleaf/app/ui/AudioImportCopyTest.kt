package com.keyleaf.app.ui

import java.io.InputStream
import java.io.OutputStream
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class AudioImportCopyTest {
    @Test
    fun copiesMediaLargerThan500MbWithAFixedBuffer() = runTest {
        val sourceBytes = 570_000_000L
        val destination = CountingOutputStream()
        val copied = copyImportedMedia(CountingInputStream(sourceBytes), destination)
        assertEquals(sourceBytes, copied)
        assertEquals(sourceBytes, destination.bytes)
        assertTrue(destination.largestWrite <= 64 * 1024)
    }

    @Test
    fun stopsWritingWhenTheSizeLimitIsExceeded() = runTest {
        val destination = CountingOutputStream()
        val result = runCatching {
            copyImportedMedia(CountingInputStream(2_000_000_001L), destination)
        }
        assertTrue(result.exceptionOrNull() is MediaImportException)
        assertTrue(destination.bytes in (2_000_000_000L - 64 * 1024)..2_000_000_000L)
    }

    @Test
    fun appliesThe500MbLimitWhileStreamingDocuments() = runTest {
        val limit = 500_000_000L
        val valid = CountingOutputStream()
        assertEquals(limit, copyImportedMedia(CountingInputStream(limit), valid, limit))
        val oversized = CountingOutputStream()
        val result = runCatching {
            copyImportedMedia(CountingInputStream(limit + 1), oversized, limit)
        }
        assertEquals("Choose a file up to 500 MB.", (result.exceptionOrNull() as MediaImportException).userMessage)
        assertTrue(oversized.bytes <= limit)
    }

    private class CountingInputStream(private var remaining: Long) : InputStream() {
        override fun read(): Int = error("Use buffered reads.")

        override fun read(buffer: ByteArray, offset: Int, length: Int): Int {
            if (remaining == 0L) return -1
            val count = minOf(length.toLong(), remaining).toInt()
            remaining -= count
            return count
        }
    }

    private class CountingOutputStream : OutputStream() {
        var bytes = 0L
        var largestWrite = 0

        override fun write(value: Int) = error("Use buffered writes.")

        override fun write(buffer: ByteArray, offset: Int, length: Int) {
            bytes += length
            largestWrite = maxOf(largestWrite, length)
        }
    }
}
