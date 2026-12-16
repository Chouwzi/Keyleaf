package com.keyleaf.app.ui

import android.media.MediaMetadataRetriever
import android.net.Uri
import android.os.StatFs
import android.provider.OpenableColumns
import android.system.ErrnoException
import android.system.Os
import android.system.OsConstants
import android.webkit.MimeTypeMap
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AppCompatActivity
import com.keyleaf.core.model.Lecture
import com.keyleaf.core.model.LectureMedia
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
    private val mediaStore: LectureMediaStore,
) {
    private val resolver = activity.contentResolver
    private val lecturesDir = File(activity.filesDir, "lectures")
    private val cacheDir = activity.cacheDir
    private val importLock = Mutex()
    private var pending: CompletableDeferred<Uri?>? = null
    private val picker = activity.registerForActivityResult(ActivityResultContracts.OpenDocument()) { uri ->
        pending?.complete(uri)
    }

    suspend fun importAudio(courseId: String): Lecture? = pickMedia { directory, audio, media ->
        require(repository.listCourses().any { it.id == courseId })
        val hasAudio = media.durationMs != null
        val lecture = repository.createLecture(
            courseId,
            media.title.substringBeforeLast('.').ifBlank { media.title },
            if (hasAudio) audio.absolutePath else "",
        )
        val durationMs = media.durationMs ?: 0L
        try {
            repository.updateLectureStatus(lecture.id, LectureStatus.COMPLETED, durationMs)
            if (!hasAudio) mediaStore.save(lecture.id, directory, media)
        } catch (error: Exception) {
            repository.deleteLecture(lecture.id)
            throw error
        }
        lecture.copy(status = LectureStatus.COMPLETED, durationMs = durationMs)
    }

    suspend fun attachMedia(lectureId: String): LectureMedia? = pickMedia { directory, _, media ->
        mediaStore.save(lectureId, directory, media)
        media
    }

    private suspend fun <T> pickMedia(commit: suspend (File, File, LectureMedia) -> T): T? {
        if (!importLock.tryLock()) throw MediaImportException("An import is already in progress.")
        try {
            val selection = CompletableDeferred<Uri?>()
            pending = selection
            val uri = try {
                picker.launch(arrayOf("*/*"))
                selection.await()
            } finally {
                pending = null
            } ?: return null
            return withContext(Dispatchers.IO) { saveMedia(uri, commit) }
        } finally {
            importLock.unlock()
        }
    }

    private suspend fun <T> saveMedia(
        uri: Uri,
        commit: suspend (File, File, LectureMedia) -> T,
    ): T {
        require(uri.scheme == "content")
        val (displayName, size) = resolver.query(
            uri, arrayOf(OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE), null, null, null,
        )?.use {
            if (it.moveToFirst()) {
                it.getString(0).orEmpty() to if (it.isNull(1)) -1L else it.getLong(1)
            } else {
                "" to -1L
            }
        } ?: ("" to -1L)
        val extension = displayName.substringAfterLast('.', "").lowercase()
            .takeIf { it.matches(Regex("[a-z0-9]{1,12}")) } ?: "bin"
        val mimeType = resolver.getType(uri)?.takeUnless { it == "application/octet-stream" }
            ?: MimeTypeMap.getSingleton().getMimeTypeFromExtension(extension)
            ?: "application/octet-stream"
        val isVideo = mimeType.startsWith("video/") ||
            (!mimeType.startsWith("audio/") && extension in VIDEO_EXTENSIONS)
        val isAudio = mimeType.startsWith("audio/") || mimeType == "application/ogg" ||
            extension in AUDIO_EXTENSIONS
        val limit = when {
            isVideo -> MAX_VIDEO_BYTES
            mimeType == "application/pdf" || extension == "pdf" -> MAX_PDF_BYTES
            else -> MAX_FILE_BYTES
        }
        checkImportSize(size, limit)
        val title = displayName.trim().take(180).ifBlank { "Imported file" }
        val directory = File(lecturesDir, UUID.randomUUID().toString())
        check(directory.mkdirs())
        var saved = false
        try {
            val imported = if (isVideo) {
                try {
                    extractVideoAudio(uri, directory, size)
                } catch (error: kotlinx.coroutines.CancellationException) {
                    throw error
                } catch (error: Exception) {
                    val message = (error as? MediaImportException)?.userMessage
                    if (message == VIDEO_DURATION_ERROR || message?.contains("2 GB") == true) throw error
                    null
                }
            } else {
                null
            }
            val file = imported ?: File(directory, "import.$extension").also {
                copyFromUri(uri, it, size, limit)
            }
            val duration = if (isVideo || isAudio) readDuration(file, requireAudio = imported != null || !isVideo)
                else null
            if (isVideo) {
                if (duration == null) throw MediaImportException("Could not read this video's duration.")
                checkVideoDuration(duration)
            }
            val playableDuration = if (isVideo && imported == null) null else duration
            return withContext(NonCancellable) {
                val result = commit(directory, file, LectureMedia(directory.name, title, playableDuration, mimeType))
                saved = true
                result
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
                checkImportSize(length, MAX_VIDEO_BYTES)
                val originalDuration = runCatching {
                    MediaMetadataRetriever().use { metadata ->
                        metadata.setDataSource(source.fileDescriptor, offset, length)
                        metadata.extractMetadata(MediaMetadataRetriever.METADATA_KEY_DURATION)?.toLongOrNull()
                    }
                }.getOrNull()
                checkVideoDuration(originalDuration)
                MediaAudioTrack.open { setDataSource(source.fileDescriptor, offset, length) }.use { track ->
                    val audio = File(directory, "import.${track.extension}")
                    writeVideoTrack(track, audio)
                    return audio
                }
            }
        }

        // Providers without a seekable file descriptor are copied to a bounded temporary file.
        val staged = File.createTempFile("keyleaf-import-", ".media", cacheDir)
        try {
            copyFromUri(uri, staged, size, MAX_VIDEO_BYTES)
            checkVideoDuration(readDuration(staged, requireAudio = false))
            MediaAudioTrack.open { setDataSource(staged.absolutePath) }.use { track ->
                val audio = File(directory, "import.${track.extension}")
                writeVideoTrack(track, audio)
                return audio
            }
        } finally {
            staged.delete()
        }
    }

    private suspend fun writeVideoTrack(track: MediaAudioTrack, file: File) {
        try {
            checkVideoDuration(track.durationMs)
            val interval = track.writeNext(file, maxDurationUs = MAX_VIDEO_DURATION_MS * 1_000)
            if (track.hasSample || interval.endMs - interval.startMs > MAX_VIDEO_DURATION_MS) {
                throw MediaImportException(VIDEO_DURATION_ERROR)
            }
        } catch (error: Exception) {
            file.delete()
            throw error
        }
    }

    private fun checkVideoDuration(durationMs: Long?) {
        if ((durationMs ?: 0L) > MAX_VIDEO_DURATION_MS) throw MediaImportException(VIDEO_DURATION_ERROR)
    }

    private fun readDuration(file: File, requireAudio: Boolean): Long? =
        runCatching {
            MediaMetadataRetriever().use { metadata ->
                metadata.setDataSource(file.absolutePath)
                if (requireAudio && metadata.extractMetadata(MediaMetadataRetriever.METADATA_KEY_HAS_AUDIO) != "yes") {
                    null
                } else {
                    metadata.extractMetadata(MediaMetadataRetriever.METADATA_KEY_DURATION)?.toLongOrNull()
                }
            }
        }.getOrNull()?.takeIf { it > 0 }

    private suspend fun copyFromUri(uri: Uri, target: File, size: Long, limit: Long) {
        if (size > StatFs(checkNotNull(target.parentFile).absolutePath).availableBytes) {
            throw MediaImportException("Free up some storage and try the import again.")
        }
        checkNotNull(resolver.openInputStream(uri)).use { input ->
            target.outputStream().use { output ->
                if (copyImportedMedia(input, output, limit) == 0L) {
                    throw MediaImportException("This file is empty.")
                }
            }
        }
    }
}

private val VIDEO_EXTENSIONS = setOf("mp4", "mov", "m4v", "mkv", "avi", "webm", "3gp", "ts")
private val AUDIO_EXTENSIONS = setOf("aac", "aiff", "amr", "flac", "m4a", "mp3", "ogg", "opus", "wav", "wma")
internal const val MAX_VIDEO_BYTES = 2L * 1024 * 1024 * 1024
internal const val MAX_FILE_BYTES = 200L * 1024 * 1024
internal const val MAX_PDF_BYTES = 50_000_000L
private const val MAX_VIDEO_DURATION_MS = 7_200_000L
private const val VIDEO_DURATION_ERROR = "Choose a video up to 2 hours."

private fun checkImportSize(size: Long, limit: Long) {
    if (size <= limit) return
    val message = when (limit) {
        MAX_VIDEO_BYTES -> "Choose a video up to 2 GB."
        MAX_PDF_BYTES -> "Choose a PDF up to 50 MB."
        else -> "Choose a file up to 200 MB."
    }
    throw MediaImportException(message)
}

internal suspend fun copyImportedMedia(
    input: InputStream,
    output: OutputStream,
    limit: Long = MAX_VIDEO_BYTES,
): Long {
    val buffer = ByteArray(64 * 1024)
    var total = 0L
    while (true) {
        coroutineContext.ensureActive()
        val read = input.read(buffer)
        if (read < 0) return total
        total += read
        checkImportSize(total, limit)
        output.write(buffer, 0, read)
    }
}
