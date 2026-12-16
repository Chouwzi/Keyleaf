package com.keyleaf.app.bridge

import com.keyleaf.app.ui.MediaImportException
import com.keyleaf.app.ui.canSummarizeWord
import com.keyleaf.aipipeline.AiAdapterException
import com.keyleaf.core.model.AndroidImportProgress
import com.keyleaf.core.model.LectureMediaPayload
import com.keyleaf.core.model.NotebookImportAudioPayload
import kotlinx.serialization.json.JsonArray
import com.keyleaf.core.model.BlockDelta
import com.keyleaf.core.model.BlockStatus
import com.keyleaf.core.model.BlockType
import com.keyleaf.core.model.LectureStatus
import com.keyleaf.core.model.DocumentProjection
import com.keyleaf.core.model.ExportMode
import com.keyleaf.core.model.ExportResultPayload
import com.keyleaf.core.model.HostDomain
import com.keyleaf.core.model.HostErrorCode
import com.keyleaf.core.model.HostIntentOp
import com.keyleaf.core.model.HostLinkCodec
import com.keyleaf.core.model.IntentReplyFrame
import com.keyleaf.core.model.IntentRequestFrame
import com.keyleaf.core.model.NotebookCreateBlockPayload
import com.keyleaf.core.model.NotebookDeleteBlockPayload
import com.keyleaf.core.model.NotebookDeltaPatch
import com.keyleaf.core.model.NotebookEditBlockPayload
import com.keyleaf.core.model.NotebookExportMarkdownPayload
import com.keyleaf.core.model.NotebookReadyPayload
import com.keyleaf.core.model.NotebookRenameLecturePayload
import com.keyleaf.core.model.NotebookSaveAnchorPayload
import com.keyleaf.core.model.NotebookSearchPayload
import com.keyleaf.core.model.NotebookSearchTasksPayload
import com.keyleaf.core.model.CourseIdPayload
import com.keyleaf.core.model.LectureIdPayload
import com.keyleaf.core.model.RefinementStatus
import com.keyleaf.core.model.RunAssistantPayload
import com.keyleaf.core.model.SanitizedBlockMutation
import com.keyleaf.core.model.SaveCoursePayload
import com.keyleaf.core.model.SearchResultsPayload
import com.keyleaf.core.model.TaskSearchResults
import com.keyleaf.core.model.StatePatchFrame
import com.keyleaf.core.model.StatePatchKind
import com.keyleaf.core.port.LecturePlayer
import com.keyleaf.core.port.NotebookRepository
import com.keyleaf.core.port.SettingsRepository
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.Job
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.async
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.supervisorScope
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.decodeFromJsonElement
import kotlinx.serialization.json.put
import java.util.concurrent.atomic.AtomicReference
import java.util.concurrent.ConcurrentHashMap

internal class NotebookHostHandler(
    private val repository: NotebookRepository,
    private val settingsRepository: SettingsRepository,
    private val player: LecturePlayer,
    private val captureController: CaptureController,
    private val sessionStateStore: SessionStateStore,
    private val platformActions: PlatformActions,
    private val emitter: HostBridgeEmitter,
    private val ioDispatcher: CoroutineDispatcher,
    private val clock: () -> Long,
    private val summarizeSavedAudio: (suspend (String) -> Boolean)?,
) {

    private val json = HostLinkCodec.strictJson
    private val pendingFileExportIntentId = AtomicReference<String?>(null)
    private val selectedImports = ConcurrentHashMap<String, Job>()
    private val importProgress = ConcurrentHashMap<String, AndroidImportProgress>()
    private val savedSelections = ConcurrentHashMap<String, String>()

    /** Runs `block` on the IO dispatcher, collapsing non-cancellation failures to `null`. */
    private suspend fun <T> withIOResultOrNull(block: suspend () -> T): T? =
        try {
            withContext(ioDispatcher) { block() }
        } catch (ce: CancellationException) {
            throw ce
        } catch (_: Exception) {
            null
        }

    suspend fun handle(request: IntentRequestFrame) {
        when (request.op) {
            HostIntentOp.NOTEBOOK_READY -> handleReady(request)
            HostIntentOp.NOTEBOOK_IMPORT_AUDIO -> handleImportAudio(request)
            HostIntentOp.NOTEBOOK_LIST_MEDIA -> handleListMedia(request)
            HostIntentOp.NOTEBOOK_OPEN_MEDIA -> handleOpenMedia(request)
            HostIntentOp.NOTEBOOK_SUMMARIZE_MEDIA -> handleSummarizeMedia(request)
            HostIntentOp.NOTEBOOK_SELECT_COURSE -> handleSelectCourse(request)
            HostIntentOp.NOTEBOOK_SAVE_COURSE -> handleSaveCourse(request)
            HostIntentOp.NOTEBOOK_DELETE_COURSE -> handleDeleteCourse(request)
            HostIntentOp.NOTEBOOK_SELECT_LECTURE -> handleSelectLecture(request)
            HostIntentOp.NOTEBOOK_DELETE_LECTURE -> handleDeleteLecture(request)
            HostIntentOp.NOTEBOOK_RENAME_LECTURE -> handleRenameLecture(request)
            HostIntentOp.NOTEBOOK_EDIT_BLOCK -> handleEditBlock(request)
            HostIntentOp.NOTEBOOK_CREATE_BLOCK -> handleCreateBlock(request)
            HostIntentOp.NOTEBOOK_DELETE_BLOCK -> handleDeleteBlock(request)
            HostIntentOp.NOTEBOOK_SEARCH -> handleSearch(request)
            HostIntentOp.NOTEBOOK_SEARCH_TASKS -> handleSearchTasks(request)
            HostIntentOp.NOTEBOOK_EXPORT_MARKDOWN -> handleExportMarkdown(request)
            HostIntentOp.NOTEBOOK_SAVE_ANCHOR -> handleSaveAnchor(request)
            HostIntentOp.NOTEBOOK_RUN_ASSISTANT -> handleRunAssistant(request)
            else -> emitter.emitReply(
                IntentReplyFrame.failure(
                    intentId = request.intentId,
                    code = HostErrorCode.VALIDATION_ERROR,
                    userMessage = "Unsupported notebook action.",
                ),
            )
        }
    }

    suspend fun buildProjection(): DocumentProjection = withContext(ioDispatcher) {
        val courses = repository.listCourses()
        val savedCourseId = sessionStateStore.activeCourseId
        val activeCourseId = when {
            savedCourseId != null && courses.any { it.id == savedCourseId } -> savedCourseId
            else -> courses.firstOrNull()?.id
        }
        sessionStateStore.activeCourseId = activeCourseId

        val lectures = courses.flatMap { course -> repository.listLectures(course.id) }
        val savedLectureId = sessionStateStore.activeLectureId
        val activeLectureId = when {
            savedLectureId != null && lectures.any { it.id == savedLectureId } -> savedLectureId
            activeCourseId != null -> lectures.firstOrNull { it.courseId == activeCourseId }?.id
            else -> null
        }
        sessionStateStore.activeLectureId = activeLectureId

        val snapshot = if (activeLectureId != null) {
            withIOResultOrNull {
                repository.getLectureSnapshot(activeLectureId, includeReplacementHistory = true)
            }
        } else {
            null
        }

        DocumentProjection(
            courses = courses,
            activeCourseId = activeCourseId,
            lectures = lectures,
            activeLectureId = activeLectureId,
            blocks = snapshot?.blocks ?: emptyList(),
            revision = snapshot?.latestRevision ?: 0L,
            qaTurns = emptyList(),
            refinement = RefinementStatus(lectureId = activeLectureId),
        )
    }

    fun onFileExportCompleted(ok: Boolean) {
        val intentId = pendingFileExportIntentId.getAndSet(null) ?: return
        if (ok) {
            val payload = ExportResultPayload(
                ok = true,
                mode = ExportMode.FILE,
                message = "Saved",
            )
            emitter.emitReply(
                IntentReplyFrame.success(
                    intentId = intentId,
                    data = HostLinkCodec.encodeObject(payload),
                ),
            )
        } else {
            emitter.emitReply(
                IntentReplyFrame.failure(
                    intentId = intentId,
                    code = HostErrorCode.INTERNAL_ERROR,
                    userMessage = FILE_EXPORT_FAILURE_MESSAGE,
                ),
            )
        }
    }

    private suspend fun handleReady(request: IntentRequestFrame) {
        val payload = json.decodeFromJsonElement<NotebookReadyPayload>(request.payload)
        val settings = withContext(ioDispatcher) { settingsRepository.getSettings() }
        sessionStateStore.lastTheme = settings.theme
        platformActions.onThemeChanged(settings.theme)

        val projection = emitter.emitAllDomainResets()

        val explicitAnchor = payload.anchorBlockId?.takeIf { it.isNotBlank() }
        val targetLectureId = projection.activeLectureId
        val anchorToRestore = explicitAnchor ?: targetLectureId?.let { sessionStateStore.anchorForLecture(it) }
        if (anchorToRestore != null) {
            platformActions.restoreAnchor(anchorToRestore)
        }

        emitter.emitReply(IntentReplyFrame.success(request.intentId))
    }

    private suspend fun handleImportAudio(request: IntentRequestFrame) {
        val payload = json.decodeFromJsonElement<NotebookImportAudioPayload>(request.payload)
        if (payload.selection != null) {
            handlePickedFile(request, payload)
            return
        }
        val previousLectureId = sessionStateStore.activeLectureId
        val previousCourseId = sessionStateStore.activeCourseId
        try {
            val lectureId = payload.lectureId
            if (lectureId != null) {
                val lecture = withContext(ioDispatcher) { repository.getLectureSnapshot(lectureId).lecture }
                check(lecture.courseId == payload.courseId)
                val attached = platformActions.attachMedia(lectureId)
                emitter.emitReply(IntentReplyFrame.success(request.intentId, buildJsonObject {
                    put("lectureId", lectureId.takeIf { attached != null })
                }))
                return
            }
            val lecture = platformActions.importAudio(payload.courseId)
            if (lecture != null) {
                val selectImportedLecture = captureController.activeLectureId() == null &&
                    sessionStateStore.activeLectureId == previousLectureId &&
                    sessionStateStore.activeCourseId == previousCourseId
                if (selectImportedLecture) selectLecture(lecture.courseId, lecture.id)
                emitter.emitNotebookReset()
                if (selectImportedLecture) emitter.emitPlaybackReset()
            }
            emitter.emitReply(IntentReplyFrame.success(request.intentId, buildJsonObject {
                put("lectureId", lecture?.id)
            }))
        } catch (ce: CancellationException) {
            throw ce
        } catch (error: Exception) {
            replyMediaFailure(request, (error as? MediaImportException)?.userMessage
                ?: "Could not read this file. Check available storage and try again.")
        }
    }

    private suspend fun handlePickedFile(
        request: IntentRequestFrame,
        payload: NotebookImportAudioPayload,
    ) {
        try {
            val fileId = payload.selectionId
            when (payload.selection) {
                "pick" -> {
                    val files = platformActions.selectImportFiles()
                    if (files.isNotEmpty()) savedSelections.keys.removeAll { it !in selectedImports.keys }
                    emitter.emitReply(IntentReplyFrame.success(request.intentId, buildJsonObject {
                        put("lectureId", JsonNull)
                        put("files", JsonArray(files.map { HostLinkCodec.encodeObject(it) }))
                    }))
                }
                "cancel" -> {
                    selectedImports[checkNotNull(fileId)]?.cancel()
                    emitter.emitReply(IntentReplyFrame.success(request.intentId))
                }
                "progress" -> {
                    val progress = importProgress[checkNotNull(fileId)]
                    emitter.emitReply(IntentReplyFrame.success(request.intentId, buildJsonObject {
                        put("lectureId", JsonNull)
                        put("progress", progress?.let { HostLinkCodec.encodeObject(it) } ?: JsonNull)
                    }))
                }
                "import", "summarizeSaved" -> supervisorScope {
                    val id = checkNotNull(fileId)
                    val transfer = async(start = CoroutineStart.LAZY) {
                        val onProgress: (AndroidImportProgress) -> Unit = { progress ->
                            importProgress.computeIfPresent(id) { _, _ -> progress }
                        }
                        withTimeoutOrNull(10 * 60_000L) {
                            if (payload.selection == "summarizeSaved") {
                                summarizeSavedImport(payload.courseId, checkNotNull(payload.lectureId), onProgress)
                            } else {
                                importPickedFile(payload.courseId, payload.lectureId, id, onProgress)
                            }
                        } ?: throw MediaImportException("Import took too long. Try again.")
                    }
                    if (selectedImports.putIfAbsent(id, transfer) != null) {
                        transfer.cancel()
                        throw MediaImportException("An import is already in progress.")
                    }
                    importProgress[id] = AndroidImportProgress("preparing")
                    try {
                        val lectureId = transfer.await()
                        emitter.emitNotebookReset()
                        emitter.emitReply(IntentReplyFrame.success(request.intentId, buildJsonObject {
                            put("lectureId", lectureId)
                        }))
                    } finally {
                        importProgress.remove(id)
                        selectedImports.remove(id, transfer)
                    }
                }
            }
        } catch (error: CancellationException) {
            currentCoroutineContext().ensureActive()
            replyMediaFailure(request, "Import stopped.")
        } catch (error: Exception) {
            replyMediaFailure(request, when (error) {
                is MediaImportException -> error.userMessage
                is AiAdapterException -> error.userMessage
                else -> "Could not read this file. Check available storage and try again."
            })
        }
    }

    private suspend fun importPickedFile(
        courseId: String, lectureId: String?, fileId: String, onProgress: (AndroidImportProgress) -> Unit,
    ): String {
        val file = platformActions.selectedImportFile(fileId)
            ?: throw MediaImportException("Choose this file again.")
        if (captureController.activeLectureId() != null) {
            throw MediaImportException("Finish recording before importing files.")
        }
        val document = file.name.substringAfterLast('.', "").lowercase() in setOf("doc", "docx", "pdf")
        if (lectureId == null && !document) {
            val saved = savedSelections[fileId] ?: run {
                val lecture = platformActions.importSelectedAudio(courseId, fileId, onProgress)
                    ?: throw MediaImportException("Could not read the audio in this file.")
                savedSelections[fileId] = lecture.id
                emitter.emitNotebookReset()
                lecture.id
            }
            return try {
                summarizeSavedImport(courseId, saved, onProgress)
            } catch (error: AiAdapterException) {
                throw MediaImportException("Audio saved. ${error.userMessage}")
            }
        }
        if (lectureId != null) withContext(ioDispatcher) { validateSummaryLecture(courseId, lectureId) }
        if (lectureId != null && !document) {
            return summarizeAttachedAudio(courseId, lectureId, fileId, onProgress)
        }
        val summary = platformActions.summarizeSelectedFile(fileId, onProgress)
            ?: throw MediaImportException("No readable content was found to summarize.")
        return commitFileSummary(courseId, lectureId, file.name, summary)
    }

    private suspend fun summarizeAttachedAudio(
        courseId: String, lectureId: String, fileId: String, onProgress: (AndroidImportProgress) -> Unit,
    ): String {
        var attachment = withContext(ioDispatcher) { platformActions.findLectureMedia(lectureId, fileId) }
        if (attachment == null) {
            val added = platformActions.attachSelectedAudio(lectureId, fileId, onProgress)
                ?: throw MediaImportException("Could not read the audio in this file.")
            emitter.emitNotebookReset()
            attachment = withContext(ioDispatcher) { platformActions.findLectureMedia(lectureId, added.id) }
        }
        val (media, audioPath) = attachment ?: throw MediaImportException("The saved audio is unavailable.")
        val duration = media.durationMs ?: throw MediaImportException("This file has no readable audio.")
        if (withContext(ioDispatcher) { platformActions.mediaNoteIds(lectureId, media.id).isNotEmpty() }) {
            return lectureId
        }
        val notes = try {
            platformActions.summarizeSavedImport(audioPath, duration, onProgress)
        } catch (error: AiAdapterException) {
            throw MediaImportException("Audio saved. ${error.userMessage}")
        }
        return commitFileSummary(courseId, lectureId, media.title, notes, mediaId = media.id)
    }

    private suspend fun summarizeSavedImport(
        courseId: String, lectureId: String, onProgress: (AndroidImportProgress) -> Unit,
    ): String {
        if (captureController.activeLectureId() != null) {
            throw MediaImportException("Finish recording before summarizing files.")
        }
        val snapshot = withContext(ioDispatcher) {
            validateSummaryLecture(courseId, lectureId)
            repository.getLectureSnapshot(lectureId)
        }
        val lecture = snapshot.lecture
        if (snapshot.blocks.any { it.type == BlockType.H2 && it.contentMd == "Audio summary" }) return lectureId
        if (lecture.audioPath.isBlank()) throw MediaImportException("The saved audio is unavailable.")
        val notes = platformActions.summarizeSavedImport(lecture.audioPath, lecture.durationMs, onProgress)
        return commitFileSummary(courseId, lectureId, lecture.title, notes, savedAudio = true)
    }

    private suspend fun commitFileSummary(
        courseId: String, lectureId: String?, sourceName: String, summary: String,
    ): String = commitFileSummary(courseId, lectureId, sourceName, listOf(ImportedAudioNote(summary, 0, 0)))

    private suspend fun commitFileSummary(
        courseId: String, lectureId: String?, sourceName: String, notes: List<ImportedAudioNote>,
        savedAudio: Boolean = false, mediaId: String? = null,
    ): String {
        if (notes.isEmpty() || notes.all { it.text.isBlank() }) {
            throw MediaImportException("No readable content was found to summarize.")
        }
        currentCoroutineContext().ensureActive()
        if (captureController.activeLectureId() != null) {
            throw MediaImportException("Finish recording before importing files.")
        }
        return withContext(ioDispatcher + NonCancellable) {
            val filename = sourceName.replace(Regex("[^\\p{L}\\p{N} ._()-]"), " ").trim().take(160)
                .ifBlank { "Imported file" }
            val title = filename.substringBeforeLast('.').trim().take(120).ifBlank { "Imported file" }
            val target = lectureId?.also { validateSummaryLecture(courseId, it) }
                ?: repository.createLecture(courseId, title, "").id
            try {
                if (lectureId == null) repository.updateLectureStatus(target, LectureStatus.COMPLETED, 0)
                if (savedAudio && repository.getLectureSnapshot(target).blocks.any {
                    it.type == BlockType.H2 && it.contentMd == "Audio summary"
                }) return@withContext target
                val mutations = listOf(
                    SanitizedBlockMutation.AppendBlock(type = BlockType.H2,
                        contentMd = if (savedAudio) "Audio summary" else "Summary: $filename",
                        audioStartMs = 0, audioEndMs = 0, targetStatus = BlockStatus.STABLE),
                ) + notes.map { note ->
                    SanitizedBlockMutation.AppendBlock(type = BlockType.PARAGRAPH, contentMd = note.text,
                        audioStartMs = note.startMs, audioEndMs = note.endMs, targetStatus = BlockStatus.STABLE)
                }
                val committed = repository.commitLivePatchBatch(target, mutations, "")
                if (mediaId != null) {
                    val newIds = committed.deltas.filterIsInstance<BlockDelta.Insert>().map { it.block.id }
                    try {
                        platformActions.saveMediaNoteIds(target, mediaId, newIds)
                    } catch (error: Exception) {
                        newIds.forEach { repository.deleteUserBlock(target, it) }
                        throw error
                    }
                }
                target
            } catch (error: Exception) {
                if (lectureId == null) repository.deleteLecture(target)
                throw error
            }
        }
    }

    private suspend fun validateSummaryLecture(courseId: String, lectureId: String) {
        val lecture = repository.getLectureSnapshot(lectureId).lecture
        if (lecture.courseId != courseId || lecture.status != LectureStatus.COMPLETED) {
            throw MediaImportException("Finish recording before summarizing files.")
        }
    }

    private suspend fun handleListMedia(request: IntentRequestFrame) {
        val payload = json.decodeFromJsonElement<LectureIdPayload>(request.payload)
        val files = withContext(ioDispatcher) {
            platformActions.listLectureMedia(payload.lectureId).map {
                buildJsonObject {
                    put("id", it.id)
                    put("title", it.title)
                    put("durationMs", it.durationMs)
                    put("canGenerateNotes", it.durationMs != null || it.canSummarizeWord)
                    put("summary", platformActions.lectureMediaSummary(payload.lectureId, it.id))
                    put("noteIds", JsonArray(platformActions.mediaNoteIds(payload.lectureId, it.id).map {
                        kotlinx.serialization.json.JsonPrimitive(it)
                    }))
                }
            }
        }
        emitter.emitReply(IntentReplyFrame.success(request.intentId, buildJsonObject {
            put("files", JsonArray(files))
        }))
    }

    private suspend fun handleOpenMedia(request: IntentRequestFrame) {
        val payload = json.decodeFromJsonElement<LectureMediaPayload>(request.payload)
        val file = withContext(ioDispatcher) {
            platformActions.findLectureMedia(payload.lectureId, payload.mediaId)
        }
        if (file == null || payload.lectureId != sessionStateStore.activeLectureId) {
            replyMediaFailure(request, "Open this lecture to view its files.")
            return
        }
        val (media, path) = file
        if (!platformActions.openLectureFile(path, media.mimeType, media.title)) {
            replyMediaFailure(request, "No app can open this file.")
            return
        }
        emitter.emitReply(IntentReplyFrame.success(request.intentId))
    }

    private suspend fun handleSummarizeMedia(request: IntentRequestFrame) {
        val payload = json.decodeFromJsonElement<LectureMediaPayload>(request.payload)
        try {
            val summary = platformActions.summarizeLectureMedia(payload.lectureId, payload.mediaId)
            if (summary == null) {
                replyMediaFailure(request, "This file is unavailable. Import it again to generate notes.")
                return
            }
            emitter.emitReply(IntentReplyFrame.success(request.intentId, buildJsonObject {
                put("summary", summary)
            }))
        } catch (error: CancellationException) {
            throw error
        } catch (error: Exception) {
            replyMediaFailure(request, (error as? AiAdapterException)?.userMessage
                ?: "Could not generate notes for this file.")
        }
    }

    private fun replyMediaFailure(request: IntentRequestFrame, message: String) {
        emitter.emitReply(IntentReplyFrame.failure(request.intentId, HostErrorCode.VALIDATION_ERROR, message))
    }

    private suspend fun handleSelectCourse(request: IntentRequestFrame) {
        val payload = json.decodeFromJsonElement<CourseIdPayload>(request.payload)
        val firstLectureId = withContext(ioDispatcher) {
            repository.listLectures(payload.courseId).firstOrNull()?.id
        }
        selectLecture(payload.courseId, firstLectureId)
        emitter.emitNotebookReset()
        emitter.emitPlaybackReset()
        emitter.emitReply(IntentReplyFrame.success(request.intentId))
    }

    private suspend fun handleSaveCourse(request: IntentRequestFrame) {
        val payload = json.decodeFromJsonElement<SaveCoursePayload>(request.payload)
        val courseName = payload.title.trim()
        if (courseName.isEmpty()) {
            emitter.emitReply(
                IntentReplyFrame.failure(
                    request.intentId,
                    HostErrorCode.VALIDATION_ERROR,
                    "Enter a course name.",
                ),
            )
            return
        }
        val colorHex = payload.colorHex.trim().ifBlank { "#2563EB" }
        val keywords = payload.glossaryHint?.trim().orEmpty()
        val id = payload.id?.takeIf { it.isNotBlank() }

        val courseId = withContext(ioDispatcher) {
            if (id == null) {
                val created = repository.createCourse(courseName, colorHex, keywords)
                created.id
            } else {
                val existing = repository.listCourses().firstOrNull { it.id == id }
                if (existing != null) {
                    repository.updateCourse(
                        existing.copy(
                            title = courseName,
                            colorHex = colorHex,
                            glossaryHint = keywords,
                            updatedAt = clock(),
                        ),
                    )
                }
                id
            }
        }
        if (id == null) selectLecture(courseId, null)
        emitter.emitNotebookReset()
        if (id == null) emitter.emitPlaybackReset()
        emitter.emitReply(
            IntentReplyFrame.success(
                request.intentId,
                data = buildJsonObject { put("courseId", courseId) },
            ),
        )
    }

    private suspend fun handleDeleteCourse(request: IntentRequestFrame) {
        val payload = json.decodeFromJsonElement<CourseIdPayload>(request.payload)
        val lecturesInCourse = withContext(ioDispatcher) {
            repository.listLectures(payload.courseId)
        }
        if (lecturesInCourse.any { captureController.isActivelyCapturing(it.id) }) {
            emitter.emitNotebookReset()
            emitter.emitReply(
                IntentReplyFrame.failure(
                    request.intentId,
                    HostErrorCode.CONFLICT,
                    "Stop recording before deleting this course.",
                ),
            )
            return
        }
        val playingId = player.progressFlow.value.lectureId
        var stoppedPlayback = false
        if (playingId != null && lecturesInCourse.any { it.id == playingId }) {
            player.stop()
            stoppedPlayback = true
        }
        withContext(ioDispatcher) {
            lecturesInCourse.forEach { lecture ->
                sessionStateStore.clearAnchorIfMatches(lecture.id)
                platformActions.deleteAudioDirectory(lecture.audioPath)
                emitter.clearSentRevision(lecture.id)
            }
            repository.deleteCourse(payload.courseId)
            lecturesInCourse.forEach { platformActions.deleteLectureMedia(it.id) }
        }
        if (sessionStateStore.activeCourseId == payload.courseId) {
            sessionStateStore.activeCourseId = null
            sessionStateStore.activeLectureId = null
        }
        emitter.emitNotebookReset()
        if (stoppedPlayback) {
            emitter.emitPlaybackReset()
        }
        emitter.emitReply(IntentReplyFrame.success(request.intentId))
    }

    private suspend fun handleSelectLecture(request: IntentRequestFrame) {
        val payload = json.decodeFromJsonElement<LectureIdPayload>(request.payload)
        val snapshot = withIOResultOrNull { repository.getLectureSnapshot(payload.lectureId) }
        if (snapshot == null) {
            emitter.emitReply(
                IntentReplyFrame.failure(
                    request.intentId,
                    HostErrorCode.NOT_FOUND,
                    "That session could not be found.",
                ),
            )
            return
        }
        selectLecture(snapshot.lecture.courseId, snapshot.lecture.id)
        emitter.emitNotebookReset()
        emitter.emitPlaybackReset()
        emitter.emitReply(IntentReplyFrame.success(request.intentId))
    }

    private fun selectLecture(courseId: String, lectureId: String?) {
        sessionStateStore.activeCourseId = courseId
        sessionStateStore.activeLectureId = lectureId
        val playingLectureId = player.progressFlow.value.lectureId
        if (playingLectureId != null && playingLectureId != lectureId) {
            player.stop()
        }
    }

    private suspend fun handleDeleteLecture(request: IntentRequestFrame) {
        val payload = json.decodeFromJsonElement<LectureIdPayload>(request.payload)
        val lectureId = payload.lectureId
        if (captureController.isActivelyCapturing(lectureId)) {
            emitter.emitNotebookReset()
            emitter.emitReply(
                IntentReplyFrame.failure(
                    request.intentId,
                    HostErrorCode.CONFLICT,
                    "Stop recording before deleting this session.",
                ),
            )
            return
        }
        var stoppedPlayback = false
        if (player.progressFlow.value.lectureId == lectureId) {
            player.stop()
            stoppedPlayback = true
        }
        withContext(ioDispatcher) {
            val snapshot = try {
                repository.getLectureSnapshot(lectureId)
            } catch (ce: CancellationException) {
                throw ce
            } catch (_: Exception) {
                null
            }
            repository.deleteLecture(lectureId)
            platformActions.deleteLectureMedia(lectureId)
            sessionStateStore.clearAnchorIfMatches(lectureId)
            if (snapshot != null) {
                platformActions.deleteAudioDirectory(snapshot.lecture.audioPath)
            }
        }
        if (sessionStateStore.activeLectureId == lectureId) {
            sessionStateStore.activeLectureId = null
        }
        emitter.clearSentRevision(lectureId)
        emitter.emitNotebookReset()
        if (stoppedPlayback) {
            emitter.emitPlaybackReset()
        }
        emitter.emitReply(IntentReplyFrame.success(request.intentId))
    }

    private suspend fun handleRenameLecture(request: IntentRequestFrame) {
        val payload = json.decodeFromJsonElement<NotebookRenameLecturePayload>(request.payload)
        val title = payload.title.replace(Regex("\\s+"), " ").trim().take(120).trimEnd()
        if (title.isEmpty()) {
            emitter.emitNotebookReset()
            emitter.emitReply(
                IntentReplyFrame.failure(
                    request.intentId,
                    HostErrorCode.VALIDATION_ERROR,
                    "Enter a session name.",
                ),
            )
            return
        }
        val renamed = try {
            withContext(ioDispatcher) {
                repository.renameLecture(payload.lectureId, title)
            }
        } catch (ce: CancellationException) {
            throw ce
        } catch (_: Exception) {
            emitter.emitNotebookReset()
            emitter.emitReply(
                IntentReplyFrame.failure(
                    request.intentId,
                    HostErrorCode.INTERNAL_ERROR,
                    "Could not rename this session.",
                ),
            )
            return
        }
        if (!renamed) {
            emitter.emitNotebookReset()
            emitter.emitReply(
                IntentReplyFrame.failure(
                    request.intentId,
                    HostErrorCode.NOT_FOUND,
                    "Session could not be found.",
                ),
            )
            return
        }
        emitter.emitNotebookReset()
        emitter.emitReply(IntentReplyFrame.success(request.intentId))
    }

    private suspend fun handleEditBlock(request: IntentRequestFrame) {
        val payload = json.decodeFromJsonElement<NotebookEditBlockPayload>(request.payload)
        val hasCodeLangField = request.payload.containsKey("codeLang")
        val rawCodeLang = payload.codeLang?.trim()
        val clearCodeLang = hasCodeLangField && (
            request.payload["codeLang"] is JsonNull ||
                rawCodeLang == null ||
                rawCodeLang.isEmpty() ||
                rawCodeLang.equals("plaintext", ignoreCase = true)
            )
        val codeLang = if (clearCodeLang) null else rawCodeLang?.takeIf { it.isNotEmpty() }

        val updated = try {
            withContext(ioDispatcher) {
                repository.applyUserEdit(
                    lectureId = payload.lectureId,
                    blockId = payload.blockId,
                    newType = payload.type,
                    newContentMd = payload.contentMd,
                    codeLang = codeLang,
                    clearCodeLang = clearCodeLang,
                )
            }
        } catch (ce: CancellationException) {
            throw ce
        } catch (_: IllegalArgumentException) {
            emitter.emitNotebookReset()
            emitter.emitReply(
                IntentReplyFrame.failure(
                    request.intentId,
                    HostErrorCode.CONFLICT,
                    "This note was updated elsewhere and has been refreshed.",
                ),
            )
            return
        } catch (_: NoSuchElementException) {
            emitter.emitNotebookReset()
            emitter.emitReply(
                IntentReplyFrame.failure(
                    request.intentId,
                    HostErrorCode.NOT_FOUND,
                    "That note block could not be found.",
                ),
            )
            return
        }

        emitter.emitNotebookBlockDeltaOrResync(
            lectureId = payload.lectureId,
            revision = updated.revision,
            mutations = listOf(BlockDelta.Update(updated)),
        )
        emitter.emitReply(
            IntentReplyFrame.success(
                request.intentId,
                data = buildJsonObject { put("revision", updated.revision) },
            ),
        )
    }

    private suspend fun handleCreateBlock(request: IntentRequestFrame) {
        val payload = json.decodeFromJsonElement<NotebookCreateBlockPayload>(request.payload)
        val afterBlockId = payload.afterBlockId?.takeIf { it.isNotBlank() }
        val codeLang = payload.codeLang?.trim()?.takeIf {
            it.isNotEmpty() && !it.equals("plaintext", ignoreCase = true)
        }
        val elapsedMs = if (captureController.activeLectureId() == payload.lectureId) {
            captureController.audioStatusFlow.value.elapsedMs.coerceAtLeast(0L)
        } else {
            0L
        }

        val mutation = if (afterBlockId == null) {
            SanitizedBlockMutation.AppendBlock(
                type = payload.type,
                contentMd = payload.contentMd,
                codeLang = codeLang,
                calloutKind = payload.calloutKind,
                audioStartMs = elapsedMs,
                audioEndMs = elapsedMs,
                targetStatus = BlockStatus.USER_LOCKED,
            )
        } else {
            SanitizedBlockMutation.InsertAfter(
                afterBlockId = afterBlockId,
                type = payload.type,
                contentMd = payload.contentMd,
                codeLang = codeLang,
                calloutKind = payload.calloutKind,
                audioStartMs = elapsedMs,
                audioEndMs = elapsedMs,
                targetStatus = BlockStatus.USER_LOCKED,
            )
        }

        val commitResult = try {
            withContext(ioDispatcher) {
                repository.commitLivePatchBatch(payload.lectureId, listOf(mutation), rawTranscript = "")
            }
        } catch (ce: CancellationException) {
            throw ce
        } catch (_: IllegalArgumentException) {
            emitter.emitNotebookReset()
            emitter.emitReply(
                IntentReplyFrame.failure(
                    request.intentId,
                    HostErrorCode.CONFLICT,
                    "Could not insert note block.",
                ),
            )
            return
        } catch (_: NoSuchElementException) {
            emitter.emitNotebookReset()
            emitter.emitReply(
                IntentReplyFrame.failure(
                    request.intentId,
                    HostErrorCode.NOT_FOUND,
                    "Session could not be found.",
                ),
            )
            return
        }

        emitter.emitNotebookBlockDeltaOrResync(
            lectureId = payload.lectureId,
            revision = commitResult.newRevision,
            mutations = commitResult.deltas,
        )
        emitter.emitReply(
            IntentReplyFrame.success(
                request.intentId,
                data = buildJsonObject { put("revision", commitResult.newRevision) },
            ),
        )
    }

    private suspend fun handleDeleteBlock(request: IntentRequestFrame) {
        val payload = json.decodeFromJsonElement<NotebookDeleteBlockPayload>(request.payload)
        val revision = try {
            withContext(ioDispatcher) {
                repository.deleteUserBlock(payload.lectureId, payload.blockId)
                repository.getLectureSnapshot(payload.lectureId).latestRevision
            }
        } catch (ce: CancellationException) {
            throw ce
        } catch (_: IllegalArgumentException) {
            emitter.emitNotebookReset()
            emitter.emitReply(
                IntentReplyFrame.failure(
                    request.intentId,
                    HostErrorCode.CONFLICT,
                    "Could not remove note block.",
                ),
            )
            return
        } catch (_: NoSuchElementException) {
            emitter.emitNotebookReset()
            emitter.emitReply(
                IntentReplyFrame.failure(
                    request.intentId,
                    HostErrorCode.NOT_FOUND,
                    "Session could not be found.",
                ),
            )
            return
        }

        emitter.emitNotebookBlockDeltaOrResync(
            lectureId = payload.lectureId,
            revision = revision,
            mutations = listOf(BlockDelta.Retract(blockId = payload.blockId)),
        )
        emitter.emitReply(
            IntentReplyFrame.success(
                request.intentId,
                data = buildJsonObject { put("revision", revision) },
            ),
        )
    }

    private suspend fun handleSearch(request: IntentRequestFrame) {
        val payload = json.decodeFromJsonElement<NotebookSearchPayload>(request.payload)
        val hits = withContext(ioDispatcher) {
            repository.searchBlocks(payload.query)
        }
        val delta = NotebookDeltaPatch(
            searchQuery = payload.query,
            searchHits = hits,
        )
        emitter.emitStatePatch(
            StatePatchFrame(
                kind = StatePatchKind.DELTA,
                generation = emitter.currentGeneration(HostDomain.NOTEBOOK),
                domain = HostDomain.NOTEBOOK,
                patch = HostLinkCodec.encodeObject(delta),
            ),
        )
        emitter.emitReply(
            IntentReplyFrame.success(
                intentId = request.intentId,
                data = HostLinkCodec.encodeObject(SearchResultsPayload(query = payload.query, hits = hits)),
            ),
        )
    }

    private suspend fun handleSearchTasks(request: IntentRequestFrame) {
        json.decodeFromJsonElement<NotebookSearchTasksPayload>(request.payload)
        val hits = withContext(ioDispatcher) { repository.searchTaskBlocks() }
        emitter.emitReply(
            IntentReplyFrame.success(
                intentId = request.intentId,
                data = HostLinkCodec.encodeObject(TaskSearchResults(hits)),
            ),
        )
    }

    private suspend fun handleExportMarkdown(request: IntentRequestFrame) {
        val payload = json.decodeFromJsonElement<NotebookExportMarkdownPayload>(request.payload)
        val pair = try {
            withContext(ioDispatcher) {
                val snapshot = repository.getLectureSnapshot(payload.lectureId)
                val content = repository.exportLectureMarkdown(payload.lectureId)
                snapshot.lecture.title to content
            }
        } catch (ce: CancellationException) {
            throw ce
        } catch (_: Throwable) {
            emitter.emitReply(
                IntentReplyFrame.failure(
                    intentId = request.intentId,
                    code = HostErrorCode.NOT_FOUND,
                    userMessage = when (payload.mode) {
                        ExportMode.CLIPBOARD -> CLIPBOARD_EXPORT_FAILURE_MESSAGE
                        ExportMode.FILE -> FILE_EXPORT_FAILURE_MESSAGE
                    },
                ),
            )
            return
        }

        when (payload.mode) {
            ExportMode.CLIPBOARD -> {
                val ok = platformActions.copyToClipboard(pair.second)
                if (ok) {
                    val out = ExportResultPayload(ok = true, mode = ExportMode.CLIPBOARD, message = "Copied")
                    emitter.emitReply(
                        IntentReplyFrame.success(
                            intentId = request.intentId,
                            data = HostLinkCodec.encodeObject(out),
                        ),
                    )
                } else {
                    emitter.emitReply(
                        IntentReplyFrame.failure(
                            intentId = request.intentId,
                            code = HostErrorCode.INTERNAL_ERROR,
                            userMessage = CLIPBOARD_EXPORT_FAILURE_MESSAGE,
                        ),
                    )
                }
            }
            ExportMode.FILE -> {
                pendingFileExportIntentId.set(request.intentId)
                val safeFileName = sanitizeFileName(pair.first) + ".md"
                platformActions.launchFileExport(safeFileName, pair.second)
            }
        }
    }

    private fun handleSaveAnchor(request: IntentRequestFrame) {
        val payload = json.decodeFromJsonElement<NotebookSaveAnchorPayload>(request.payload)
        sessionStateStore.saveAnchor(payload.lectureId, payload.blockId)
        emitter.emitReply(IntentReplyFrame.success(request.intentId))
    }

    private suspend fun handleRunAssistant(request: IntentRequestFrame) {
        val payload = json.decodeFromJsonElement<RunAssistantPayload>(request.payload)
        val summarize = summarizeSavedAudio
        if (payload !is RunAssistantPayload.Rebuild || summarize == null) {
            emitter.emitReply(
                IntentReplyFrame.failure(
                    request.intentId,
                    HostErrorCode.UNSUPPORTED_CAPABILITY,
                    userMessage = UNSUPPORTED_ASSISTANT_MESSAGE,
                ),
            )
            return
        }
        try {
            val updated = withContext(ioDispatcher) { summarize(payload.lectureId) }
            if (updated) emitter.emitNotebookReset()
            emitter.emitReply(IntentReplyFrame.success(request.intentId, buildJsonObject { put("updated", updated) }))
        } catch (error: AiAdapterException) {
            emitter.emitReply(
                IntentReplyFrame.failure(request.intentId, HostErrorCode.NETWORK_ERROR, error.userMessage),
            )
        }
    }

    private fun sanitizeFileName(raw: String): String {
        val cleaned = raw.trim().replace(Regex("""[\\/:*?"<>|]"""), "-")
        return cleaned.ifBlank { "lecture-notes" }
    }

    companion object {
        const val UNSUPPORTED_ASSISTANT_MESSAGE = "Assistant tools are not available on this device yet."
        private const val CLIPBOARD_EXPORT_FAILURE_MESSAGE = "Could not copy notes."
        private const val FILE_EXPORT_FAILURE_MESSAGE = "Could not save file on this tablet."
    }
}
