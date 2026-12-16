package com.keyleaf.app.ui

import com.keyleaf.core.model.HostLinkCodec
import com.keyleaf.core.model.LectureMedia
import com.keyleaf.core.port.NotebookRepository
import java.io.File
import kotlinx.serialization.builtins.ListSerializer
import kotlinx.serialization.builtins.serializer
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock

internal val LectureMedia.canSummarizeWord: Boolean
    get() = title.endsWith(".docx", ignoreCase = true) ||
        mimeType.equals("application/vnd.openxmlformats-officedocument.wordprocessingml.document", ignoreCase = true)

internal class LectureMediaStore(
    private val root: File,
    private val repository: NotebookRepository,
) {
    private val mutex = Mutex()
    private val codec = HostLinkCodec.strictJson
    private val noteIdSerializer = ListSerializer(String.serializer())

    suspend fun save(lectureId: String, staged: File, media: LectureMedia) = mutex.withLock {
        repository.getLectureSnapshot(lectureId)
        val directory = lectureDirectory(lectureId)
        check(directory.mkdirs() || directory.isDirectory)
        File(staged, "media.json").writeText(codec.encodeToString(LectureMedia.serializer(), media))
        val destination = File(directory, media.id)
        check(!destination.exists() && staged.renameTo(destination))
    }

    fun list(lectureId: String): List<LectureMedia> =
        lectureDirectory(lectureId).listFiles().orEmpty()
            .sortedBy { it.lastModified() }
            .mapNotNull { read(it)?.first }

    fun find(lectureId: String, mediaId: String): Pair<LectureMedia, String>? {
        if (!SAFE_ID.matches(mediaId)) return null
        return read(File(lectureDirectory(lectureId), mediaId))
    }

    fun summary(lectureId: String, mediaId: String): String? {
        if (!SAFE_ID.matches(mediaId)) return null
        return runCatching {
            File(File(lectureDirectory(lectureId), mediaId), "summary.md")
                .takeIf(File::isFile)?.readText()
        }.getOrNull()
    }

    fun noteIds(lectureId: String, mediaId: String): List<String> {
        if (!SAFE_ID.matches(mediaId)) return emptyList()
        val file = File(File(lectureDirectory(lectureId), mediaId), "notes.json")
        return runCatching { codec.decodeFromString(noteIdSerializer, file.readText()) }.getOrDefault(emptyList())
    }

    suspend fun saveNoteIds(lectureId: String, mediaId: String, blockIds: List<String>) = mutex.withLock {
        require(SAFE_ID.matches(mediaId))
        val directory = File(lectureDirectory(lectureId), mediaId)
        check(directory.isDirectory)
        val temporary = File.createTempFile("notes-", ".tmp", directory)
        try {
            temporary.writeText(codec.encodeToString(noteIdSerializer, blockIds))
            check(temporary.renameTo(File(directory, "notes.json")))
        } finally {
            temporary.delete()
        }
    }

    suspend fun saveSummary(lectureId: String, mediaId: String, summary: String) = mutex.withLock {
        require(SAFE_ID.matches(mediaId))
        repository.getLectureSnapshot(lectureId)
        val directory = File(lectureDirectory(lectureId), mediaId)
        check(directory.isDirectory)
        val temporary = File.createTempFile("summary-", ".tmp", directory)
        try {
            temporary.writeText(summary)
            check(temporary.renameTo(File(directory, "summary.md")))
        } finally {
            temporary.delete()
        }
    }

    suspend fun delete(lectureId: String) = mutex.withLock {
        lectureDirectory(lectureId).deleteRecursively()
    }

    private fun lectureDirectory(lectureId: String): File {
        require(SAFE_ID.matches(lectureId))
        return File(root, lectureId)
    }

    private fun read(directory: File): Pair<LectureMedia, String>? {
        val manifest = File(directory, "media.json")
        if (!manifest.isFile) return null
        val media = runCatching {
            codec.decodeFromString(LectureMedia.serializer(), manifest.readText())
        }.getOrNull() ?: return null
        val audio = directory.listFiles()?.firstOrNull { it.isFile && it.name.startsWith("import.") }
            ?: return null
        return media to audio.absolutePath
    }

    private companion object {
        val SAFE_ID = Regex("[A-Za-z0-9_-]{1,100}")
    }
}
