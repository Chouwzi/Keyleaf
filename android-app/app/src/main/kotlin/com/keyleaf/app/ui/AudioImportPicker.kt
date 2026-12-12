package com.keyleaf.app.ui

import android.media.MediaMetadataRetriever
import android.net.Uri
import android.os.StatFs
import android.provider.OpenableColumns
import android.system.ErrnoException
import android.system.Os
import android.system.OsConstants
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AppCompatActivity
import com.keyleaf.core.model.Lecture
import com.keyleaf.core.model.LectureStatus
import com.keyleaf.core.port.NotebookRepository
import java.io.File
import java.io.InputStream
import java.io.OutputStream
import java.util.UUID
import kotlin.coroutines.coroutineContext
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.withContext

internal class AudioImportPicker(
    activity: AppCompatActivity,
    private val repository: NotebookRepository,
) {
    private val resolver = activity.contentResolver
    private val lecturesDir = File(activity.filesDir, "lectures")
    private val cacheDir = activity.cacheDir
    private val importLock = Mutex()
    private var pending: CompletableDeferred<Uri?>? = null
    private val picker = activity.registerForActivityResult(ActivityResultContracts.OpenDocument()) { uri ->
        pending?.complete(uri)
    }

    suspend fun importAudio(courseId: String): Lecture? {
        if (!importLock.tryLock()) throw MediaImportException("An import is already in progress.")
        try {
            val selection = CompletableDeferred<Uri?>()
            pending = selection
            val uri = try {
                picker.launch(arrayOf("audio/*", "video/*", "application/ogg"))
                selection.await()
            } finally {
                pending = null
            } ?: return null
            return withContext(Dispatchers.IO) { saveMedia(courseId, uri) }
        } finally {
            importLock.unlock()
        }
    }

    private suspend fun saveMedia(courseId: String, uri: Uri): Lecture {
        require(uri.scheme == "content")
        require(repository.listCourses().any { it.id == courseId })
        val (displayName, size) = resolver.query(
            uri, arrayOf(OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE), null, null, null,
        )?.use {
            if (it.moveToFirst()) {
                it.getString(0).orEmpty() to if (it.isNull(1)) -1L else it.getLong(1)
            } else {
                "" to -1L
            }
        } ?: ("" to -1L)
        checkImportSize(size)
        val extension = displayName.substringAfterLast('.', "").lowercase()
            .takeIf { it.matches(Regex("[a-z0-9]{1,8}")) } ?: "audio"
        val mimeType = resolver.getType(uri).orEmpty()
        val isVideo = mimeType.startsWith("video/") ||
            (!mimeType.startsWith("audio/") && extension in VIDEO_EXTENSIONS)
        val title = displayName.substringBeforeLast('.').trim().take(150)
            .ifBlank { if (isVideo) "Imported video" else "Imported audio" }
        val directory = File(lecturesDir, UUID.randomUUID().toString())
        check(directory.mkdirs())
        var saved = false
        try {
            val audio = if (isVideo) {
                extractVideoAudio(uri, directory, size)
            } else {
                File(directory, "import.$extension").also { copyFromUri(uri, it, size) }
            }
            val duration = MediaMetadataRetriever().use { metadata ->
                metadata.setDataSource(audio.absolutePath)
                if (metadata.extractMetadata(MediaMetadataRetriever.METADATA_KEY_HAS_AUDIO) != "yes") {
                    throw MediaImportException("This file has no readable audio.")
                }
                metadata.extractMetadata(MediaMetadataRetriever.METADATA_KEY_DURATION)?.toLongOrNull()
            }?.takeIf { it > 0 } ?: throw MediaImportException("This file has no readable audio.")
            return withContext(NonCancellable) {
                val lecture = repository.createLecture(courseId, title, audio.absolutePath)
                try {
                    repository.updateLectureStatus(lecture.id, LectureStatus.COMPLETED, duration)
                } catch (error: Exception) {
                    repository.deleteLecture(lecture.id)
                    throw error
                }
                saved = true
                lecture.copy(status = LectureStatus.COMPLETED, durationMs = duration)
            }
        } finally {
            if (!saved) directory.deleteRecursively()
        }
    }

    private suspend fun extractVideoAudio(uri: Uri, directory: File, size: Long): File {
        resolver.openAssetFileDescriptor(uri, "r")?.use { source ->
            val offset = source.startOffset
            val length = source.declaredLength.takeIf { it >= 0 }
                ?: (source.parcelFileDescriptor.statSize - offset)
            val seekable = try {
                Os.lseek(source.fileDescriptor, 0, OsConstants.SEEK_CUR)
                true
            } catch (_: ErrnoException) {
                false
            }
            if (length > 0 && seekable) {
                checkImportSize(length)
                MediaAudioTrack.open { setDataSource(source.fileDescriptor, offset, length) }.use { track ->
                    val audio = File(directory, "import.${track.extension}")
                    track.writeNext(audio)
                    return audio
                }
            }
        }

        // Providers without a seekable file descriptor are copied to a bounded temporary file.
        val staged = File.createTempFile("keyleaf-import-", ".media", cacheDir)
        try {
            copyFromUri(uri, staged, size)
            MediaAudioTrack.open { setDataSource(staged.absolutePath) }.use { track ->
                val audio = File(directory, "import.${track.extension}")
                track.writeNext(audio)
                return audio
            }
        } finally {
            staged.delete()
        }
    }

    private suspend fun copyFromUri(uri: Uri, target: File, size: Long) {
        if (size > StatFs(checkNotNull(target.parentFile).absolutePath).availableBytes) {
            throw MediaImportException("Free up some storage and try the import again.")
        }
        checkNotNull(resolver.openInputStream(uri)).use { input ->
            target.outputStream().use { output ->
                if (copyImportedMedia(input, output) == 0L) {
                    throw MediaImportException("This file has no readable audio.")
                }
            }
        }
    }
}

private val VIDEO_EXTENSIONS = setOf("mp4", "mov", "m4v", "mkv", "avi", "webm", "3gp", "ts")
private const val MAX_IMPORT_BYTES = 2_000_000_000L

private fun checkImportSize(size: Long) {
    if (size > MAX_IMPORT_BYTES) throw MediaImportException("Choose an audio or video file up to 2 GB.")
}

internal suspend fun copyImportedMedia(
    input: InputStream,
    output: OutputStream,
): Long {
    val buffer = ByteArray(64 * 1024)
    var total = 0L
    while (true) {
        coroutineContext.ensureActive()
        val read = input.read(buffer)
        if (read < 0) return total
        total += read
        checkImportSize(total)
        output.write(buffer, 0, read)
    }
}
