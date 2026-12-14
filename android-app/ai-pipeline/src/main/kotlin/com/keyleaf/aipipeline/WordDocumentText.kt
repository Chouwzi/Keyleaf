package com.keyleaf.aipipeline

import java.io.File
import java.io.FilterInputStream
import java.io.IOException
import java.io.InputStream
import java.util.zip.ZipFile
import javax.xml.parsers.SAXParserFactory
import kotlinx.coroutines.CancellationException
import org.xml.sax.Attributes
import org.xml.sax.InputSource
import org.xml.sax.SAXException
import org.xml.sax.ext.DefaultHandler2

internal object WordDocumentText {
    private const val WORD_NAMESPACE = "http://schemas.openxmlformats.org/wordprocessingml/2006/main"
    private const val STRICT_NAMESPACE = "http://purl.oclc.org/ooxml/wordprocessingml/main"
    private const val MAX_XML_BYTES = 64L * 1024 * 1024
    private const val MAX_TEXT_CHARS = 500_000

    fun read(file: File, checkActive: () -> Unit): String {
        val handler = TextHandler()
        try {
            ZipFile(file).use { archive ->
                val document = archive.getEntry("word/document.xml")
                    ?: throw IOException("No Word document content.")
                if (document.size > MAX_XML_BYTES) throw DocumentLimit()
                archive.getInputStream(document).use { input ->
                    val parser = SAXParserFactory.newInstance().apply {
                        isNamespaceAware = true
                    }.newSAXParser().xmlReader
                    parser.setFeature("http://xml.org/sax/features/external-general-entities", false)
                    parser.setFeature("http://xml.org/sax/features/external-parameter-entities", false)
                    parser.setProperty("http://xml.org/sax/properties/lexical-handler", handler)
                    parser.contentHandler = handler
                    parser.parse(InputSource(BoundedXml(input, checkActive)))
                }
            }
        } catch (error: CancellationException) {
            throw error
        } catch (error: Exception) {
            if (generateSequence<Throwable>(error) { it.cause }.any { it is DocumentLimit }) {
                throw AiAdapterException("This Word document has too much text to summarize.", cause = error)
            }
            throw AiAdapterException("Could not read this Word document.", cause = error)
        }
        val text = handler.text.toString().trim()
        if (text.isBlank()) throw AiAdapterException("No readable text was found in this Word document.")
        return text
    }

    private class DocumentLimit : IOException()

    private class BoundedXml(input: InputStream, private val checkActive: () -> Unit) : FilterInputStream(input) {
        private var bytesRead = 0L

        override fun read(): Int {
            checkActive()
            val value = super.read()
            if (value != -1) count(1)
            return value
        }

        override fun read(buffer: ByteArray, offset: Int, length: Int): Int {
            checkActive()
            val result = super.read(buffer, offset, length)
            if (result > 0) count(result)
            return result
        }

        private fun count(length: Int) {
            bytesRead += length
            if (bytesRead > MAX_XML_BYTES) throw DocumentLimit()
        }
    }

    private class TextHandler : DefaultHandler2() {
        val text = StringBuilder()
        private var readingText = false

        override fun startDTD(name: String?, publicId: String?, systemId: String?) {
            throw SAXException("Document type declarations are not allowed.")
        }

        override fun startElement(uri: String?, localName: String?, qName: String?, attributes: Attributes?) {
            if (uri != WORD_NAMESPACE && uri != STRICT_NAMESPACE) return
            when (localName) {
                "t" -> readingText = true
                "tab", "br", "cr" -> appendSeparator(' ')
            }
        }

        override fun endElement(uri: String?, localName: String?, qName: String?) {
            if (uri != WORD_NAMESPACE && uri != STRICT_NAMESPACE) return
            when (localName) {
                "t" -> readingText = false
                "p" -> appendSeparator('\n')
            }
        }

        override fun characters(chars: CharArray, start: Int, length: Int) {
            if (!readingText) return
            if (text.length + length > MAX_TEXT_CHARS) throw DocumentLimit()
            text.append(chars, start, length)
        }

        private fun appendSeparator(separator: Char) {
            if (text.isEmpty() || text.last().isWhitespace()) return
            if (text.length == MAX_TEXT_CHARS) throw DocumentLimit()
            text.append(separator)
        }
    }
}
