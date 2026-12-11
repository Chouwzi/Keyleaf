package com.keyleaf.app.ui

import android.media.MediaMetadataRetriever
import android.net.Uri
import android.provider.OpenableColumns
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AppCompatActivity
import com.keyleaf.core.model.Lecture
import com.keyleaf.core.model.LectureStatus
import com.keyleaf.core.port.NotebookRepository
import java.io.File
import java.util.UUID
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.withContext

internal class AudioImportPicker(
    activity: AppCompatActivity,
    private val repository: NotebookRepository,
) {
    private val resolver = activity.contentResolver
    private val lecturesDir = File(activity.filesDir, "lectures")
    private var pending: CompletableDeferred<Uri?>? = null
    private val picker = activity.registerForActivityResult(ActivityResultContracts.OpenDocument()) { uri ->
        pending?.complete(uri)
    }

    suspend fun importAudio(courseId: String): Lecture? {
        check(pending == null)
        val selection = CompletableDeferred<Uri?>()
        pending = selection
        val uri = try {
            picker.launch(arrayOf("audio/*", "application/ogg"))
            selection.await()
        } finally {
            pending = null
        } ?: return null

        return withContext(Dispatchers.IO) {
            require(uri.scheme == "content")
            require(repository.listCourses().any { it.id == courseId })
            val displayName = resolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)
                ?.use { if (it.moveToFirst()) it.getString(0) else null }
                .orEmpty()
            val title = displayName.substringBeforeLast('.').trim().take(150).ifBlank { "Imported audio" }
            val extension = displayName.substringAfterLast('.', "").lowercase()
                .takeIf { it.matches(Regex("[a-z0-9]{1,8}")) } ?: "audio"
            val directory = File(lecturesDir, UUID.randomUUID().toString())
            check(directory.mkdirs())
            var saved = false
            try {
                val audio = File(directory, "import.$extension")
                val input = checkNotNull(resolver.openInputStream(uri))
                input.use { source ->
                    audio.outputStream().buffered().use { output ->
                        val buffer = ByteArray(64 * 1024)
                        var total = 0L
                        while (true) {
                            ensureActive()
                            val read = source.read(buffer)
                            if (read < 0) break
                            total += read
                            require(total <= MAX_AUDIO_BYTES)
                            output.write(buffer, 0, read)
                        }
                        require(total > 0)
                    }
                }
                val duration = MediaMetadataRetriever().use { metadata ->
                    metadata.setDataSource(audio.absolutePath)
                    require(metadata.extractMetadata(MediaMetadataRetriever.METADATA_KEY_HAS_AUDIO) == "yes")
                    metadata.extractMetadata(MediaMetadataRetriever.METADATA_KEY_DURATION)?.toLongOrNull()
                }
                require(duration != null && duration > 0)
                withContext(NonCancellable) {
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
    }

    private companion object {
        const val MAX_AUDIO_BYTES = 100_000_000L
    }
}
