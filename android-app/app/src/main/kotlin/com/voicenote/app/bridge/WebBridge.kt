package com.voicenote.app.bridge

import com.voicenote.aipipeline.PipelineEvent
import com.voicenote.core.model.AppSettings
import com.voicenote.core.model.AppTheme
import com.voicenote.core.model.ApplyPatchOpsPayload
import com.voicenote.core.model.BlockDelta
import com.voicenote.core.model.BlockStatus
import com.voicenote.core.model.BlockType
import com.voicenote.core.model.BridgeEnvelope
import com.voicenote.core.model.BridgeMessageType
import com.voicenote.core.model.CalloutKind
import com.voicenote.core.model.CasCommitStatus
import com.voicenote.core.model.EndpointHealth
import com.voicenote.core.model.ExportMode
import com.voicenote.core.model.ExportResultPayload
import com.voicenote.core.model.HydrateStatePayload
import com.voicenote.core.model.LiveTranscriptPayload
import com.voicenote.core.model.PlaybackProgress
import com.voicenote.core.model.SanitizedBlockMutation
import com.voicenote.core.model.SearchResultsPayload
import com.voicenote.core.model.VaultStatus
import com.voicenote.core.port.AiCompletionPort
import com.voicenote.core.port.LecturePlayer
import com.voicenote.core.port.NotebookRepository
import com.voicenote.core.port.SettingsRepository
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.drop
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.serialization.Serializable
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.decodeFromJsonElement
import kotlinx.serialization.json.encodeToJsonElement
import kotlinx.serialization.json.floatOrNull
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.longOrNull
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicReference

class WebBridge(
    private val repository: NotebookRepository,
    private val settingsRepository: SettingsRepository,
    private val aiPort: AiCompletionPort,
    private val player: LecturePlayer,
    private val captureController: CaptureController,
    private val sessionStateStore: SessionStateStore,
    private val platformActions: PlatformActions,
    private val transport: BridgeTransport,
    private val pipelineEvents: Flow<PipelineEvent>,
    private val scope: CoroutineScope,
    private val ioDispatcher: CoroutineDispatcher = Dispatchers.IO,
    private val clock: () -> Long = { System.currentTimeMillis() },
) {
    private val wireJson = Json {
        encodeDefaults = true
        ignoreUnknownKeys = true
        coerceInputValues = true
    }

    private val observing = AtomicBoolean(false)
    private val pendingFileExportRequestId = AtomicReference<String?>(null)
    private val notificationPromptedInSession = AtomicBoolean(false)
    private val actorLock = Any()
    private val sendOrderLock = Any()
    private val lastSentRevisionByLecture = mutableMapOf<String, Long>()
    private val mutationQueue = Channel<suspend () -> Unit>(Channel.UNLIMITED)
    private var mutationActorJob: Job? = null
    private var observerJobs: List<Job> = emptyList()

    fun startObserving() {
        if (!observing.compareAndSet(false, true)) return
        observerJobs = listOf(
            scope.launch {
                captureController.audioStatusFlow.drop(1).collect { statusValue ->
                    sendToWeb(
                        type = BridgeMessageType.AUDIO_STATUS,
                        requestId = null,
                        payload = wireJson.encodeToJsonElement(statusValue).jsonObject,
                    )
                }
            },
            scope.launch {
                player.progressFlow.drop(1).collect { progress ->
                    sendToWeb(
                        type = BridgeMessageType.PLAYBACK_PROGRESS,
                        requestId = null,
                        payload = wireJson.encodeToJsonElement(progress).jsonObject,
                    )
                }
            },
            scope.launch {
                pipelineEvents.collect { event ->
                    handlePipelineEvent(event)
                }
            },
        )
    }

    fun stopObserving() {
        observing.set(false)
        observerJobs.forEach { it.cancel() }
        observerJobs = emptyList()
        synchronized(actorLock) {
            mutationActorJob?.cancel()
            mutationActorJob = null
        }
    }

    fun refreshPermissions() {
        enqueueMutation {
            emitHydrate(requestId = null)
        }
    }

    fun onFileExportCompleted(ok: Boolean) {
        val reqId = pendingFileExportRequestId.getAndSet(null)
        val resultText = if (ok) "Saved" else "Could not save file on this tablet."
        val payload = ExportResultPayload(
            ok = ok,
            mode = ExportMode.FILE,
            message = resultText,
        )
        sendToWeb(
            type = BridgeMessageType.EXPORT_RESULT,
            requestId = reqId,
            payload = wireJson.encodeToJsonElement(payload).jsonObject,
        )
    }

    fun onRawMessage(rawJson: String) {
        val envelope = runCatching {
            wireJson.decodeFromString<BridgeEnvelope>(rawJson)
        }.getOrNull() ?: return

        if (
            envelope.type == BridgeMessageType.TEST_CONNECTION ||
            envelope.type == BridgeMessageType.SEARCH_QUERY
        ) {
            scope.launch {
                runCatching {
                    dispatchEnvelope(envelope)
                }.onFailure { t ->
                    if (t is CancellationException) throw t
                    t.printStackTrace()
                }
            }
        } else {
            enqueueMutation {
                dispatchEnvelope(envelope)
            }
        }
    }

    private fun enqueueMutation(task: suspend () -> Unit) {
        mutationQueue.trySend(task)
        synchronized(actorLock) {
            if (mutationActorJob?.isActive != true) {
                mutationActorJob = scope.launch {
                    for (work in mutationQueue) {
                        runCatching {
                            work()
                        }.onFailure { t ->
                            if (t is CancellationException) throw t
                            t.printStackTrace()
                        }
                    }
                }
            }
        }
    }

    private suspend fun dispatchEnvelope(envelope: BridgeEnvelope) {
        val p = envelope.payload
        val reqId = envelope.requestId
        when (envelope.type) {
            BridgeMessageType.READY -> handleReady(reqId, p)
            BridgeMessageType.SELECT_COURSE -> handleSelectCourse(reqId, p)
            BridgeMessageType.SAVE_COURSE -> handleSaveCourse(reqId, p)
            BridgeMessageType.DELETE_COURSE -> handleDeleteCourse(reqId, p)
            BridgeMessageType.SELECT_LECTURE -> handleSelectLecture(reqId, p)
            BridgeMessageType.DELETE_LECTURE -> handleDeleteLecture(reqId, p)
            BridgeMessageType.START_LECTURE -> handleStartLecture(reqId, p)
            BridgeMessageType.PAUSE_LECTURE -> handlePauseLecture(p)
            BridgeMessageType.RESUME_LECTURE -> handleResumeLecture(p)
            BridgeMessageType.STOP_LECTURE -> handleStopLecture(p)
            BridgeMessageType.USER_EDIT_BLOCK -> handleUserEditBlock(p)
            BridgeMessageType.USER_CREATE_BLOCK -> handleUserCreateBlock(p)
            BridgeMessageType.USER_DELETE_BLOCK -> handleUserDeleteBlock(p)
            BridgeMessageType.SEEK_AUDIO -> handleSeekAudio(p)
            BridgeMessageType.TOGGLE_PLAY_PAUSE -> handleTogglePlayPause(p)
            BridgeMessageType.SET_PLAYBACK_SPEED -> handleSetPlaybackSpeed(p)
            BridgeMessageType.SEARCH_QUERY -> handleSearchQuery(reqId, p)
            BridgeMessageType.SAVE_SETTINGS -> handleSaveSettings(reqId, p)
            BridgeMessageType.TEST_CONNECTION -> handleTestConnection(reqId, p)
            BridgeMessageType.SET_THEME -> handleSetTheme(reqId, p)
            BridgeMessageType.EXPORT_MARKDOWN -> handleExportMarkdown(reqId, p)
            BridgeMessageType.SAVE_ANCHOR -> handleSaveAnchor(p)
            BridgeMessageType.REQUEST_PERMISSIONS -> handleRequestPermissions(p)
        }
    }

    private suspend fun handleReady(requestId: String?, payload: JsonObject) {
        val hydrate = emitHydrate(requestId)
        sessionStateStore.lastTheme = hydrate.theme
        platformActions.onThemeChanged(hydrate.theme)

        val explicitAnchor = payload.strOrNull("anchorBlockId")
        val targetLectureId = hydrate.activeLectureId
        val anchorToRestore = explicitAnchor ?: targetLectureId?.let { sessionStateStore.anchorForLecture(it) }
        if (anchorToRestore != null) {
            platformActions.restoreAnchor(anchorToRestore)
        }

        val currentPlayback = player.progressFlow.value
        if (currentPlayback.lectureId != null) {
            sendToWeb(
                type = BridgeMessageType.PLAYBACK_PROGRESS,
                requestId = null,
                payload = wireJson.encodeToJsonElement(currentPlayback).jsonObject,
            )
        }
    }

    private suspend fun handleSelectCourse(requestId: String?, payload: JsonObject) {
        val courseId = payload.strOrNull("courseId") ?: return
        sessionStateStore.activeCourseId = courseId
        val firstLectureId = withContext(ioDispatcher) {
            repository.listLectures(courseId).firstOrNull()?.id
        }
        sessionStateStore.activeLectureId = firstLectureId
        emitHydrate(requestId)
    }

    private suspend fun handleSaveCourse(requestId: String?, payload: JsonObject) {
        val courseName = payload.strOrNull("title")?.trim() ?: return
        val colorHex = payload.strOrNull("colorHex")?.trim()?.ifBlank { "#2563EB" } ?: "#2563EB"
        val keywords = payload.strOrNull("glossaryHint")?.trim().orEmpty()
        val id = payload.strOrNull("id")

        withContext(ioDispatcher) {
            if (id == null) {
                val created = repository.createCourse(courseName, colorHex, keywords)
                sessionStateStore.activeCourseId = created.id
                sessionStateStore.activeLectureId = null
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
            }
        }
        emitHydrate(requestId)
    }

    private suspend fun handleDeleteCourse(requestId: String?, payload: JsonObject) {
        val courseId = payload.strOrNull("courseId") ?: return
        val lecturesInCourse = withContext(ioDispatcher) {
            repository.listLectures(courseId)
        }
        if (lecturesInCourse.any { captureController.isActivelyCapturing(it.id) }) {
            emitHydrate(requestId)
            return
        }
        val playingId = player.progressFlow.value.lectureId
        if (playingId != null && lecturesInCourse.any { it.id == playingId }) {
            player.stop()
        }
        withContext(ioDispatcher) {
            lecturesInCourse.forEach { lecture ->
                sessionStateStore.clearAnchorIfMatches(lecture.id)
                platformActions.deleteAudioDirectory(lecture.audioPath)
                synchronized(sendOrderLock) {
                    lastSentRevisionByLecture.remove(lecture.id)
                }
            }
            repository.deleteCourse(courseId)
        }
        if (sessionStateStore.activeCourseId == courseId) {
            sessionStateStore.activeCourseId = null
            sessionStateStore.activeLectureId = null
        }
        emitHydrate(requestId)
    }

    private suspend fun handleSelectLecture(requestId: String?, payload: JsonObject) {
        val lectureId = payload.strOrNull("lectureId") ?: return
        val snapshot = withContext(ioDispatcher) {
            runCatching { repository.getLectureSnapshot(lectureId) }.getOrNull()
        } ?: return
        sessionStateStore.activeCourseId = snapshot.lecture.courseId
        sessionStateStore.activeLectureId = snapshot.lecture.id
        emitHydrate(requestId)
    }

    private suspend fun handleDeleteLecture(requestId: String?, payload: JsonObject) {
        val lectureId = payload.strOrNull("lectureId") ?: return
        if (captureController.isActivelyCapturing(lectureId)) {
            emitHydrate(requestId)
            return
        }
        if (player.progressFlow.value.lectureId == lectureId) {
            player.stop()
        }
        withContext(ioDispatcher) {
            val snapshot = runCatching { repository.getLectureSnapshot(lectureId) }.getOrNull()
            repository.deleteLecture(lectureId)
            sessionStateStore.clearAnchorIfMatches(lectureId)
            if (snapshot != null) {
                platformActions.deleteAudioDirectory(snapshot.lecture.audioPath)
            }
        }
        if (sessionStateStore.activeLectureId == lectureId) {
            sessionStateStore.activeLectureId = null
        }
        synchronized(sendOrderLock) {
            lastSentRevisionByLecture.remove(lectureId)
        }
        emitHydrate(requestId)
    }

    private suspend fun handleStartLecture(requestId: String?, payload: JsonObject) {
        val courseId = payload.strOrNull("courseId") ?: return
        if (captureController.activeLectureId() != null) {
            emitHydrate(requestId)
            return
        }
        val perms = platformActions.currentPermissions()
        if (!perms.microphoneGranted) {
            val kind = if (!perms.notificationsGranted) {
                PermissionKind.ALL
            } else {
                PermissionKind.MICROPHONE
            }
            platformActions.requestPermissions(kind)
            emitHydrate(requestId)
            return
        }
        if (!perms.notificationsGranted && notificationPromptedInSession.compareAndSet(false, true)) {
            platformActions.requestPermissions(PermissionKind.NOTIFICATIONS)
        }
        player.stop()
        val lecture = captureController.startLecture(courseId, payload.strOrNull("title"))
        sessionStateStore.activeCourseId = courseId
        sessionStateStore.activeLectureId = lecture.id
        emitHydrate(requestId)
        sendToWeb(
            type = BridgeMessageType.AUDIO_STATUS,
            requestId = null,
            payload = wireJson.encodeToJsonElement(captureController.audioStatusFlow.value).jsonObject,
        )
    }

    private suspend fun handlePauseLecture(payload: JsonObject) {
        val lectureId = payload.strOrNull("lectureId") ?: return
        captureController.pauseLecture(lectureId)
        sendToWeb(
            type = BridgeMessageType.AUDIO_STATUS,
            requestId = null,
            payload = wireJson.encodeToJsonElement(captureController.audioStatusFlow.value).jsonObject,
        )
        emitHydrate(requestId = null)
    }

    private suspend fun handleResumeLecture(payload: JsonObject) {
        val lectureId = payload.strOrNull("lectureId") ?: return
        captureController.resumeLecture(lectureId)
        sendToWeb(
            type = BridgeMessageType.AUDIO_STATUS,
            requestId = null,
            payload = wireJson.encodeToJsonElement(captureController.audioStatusFlow.value).jsonObject,
        )
        emitHydrate(requestId = null)
    }

    private suspend fun handleStopLecture(payload: JsonObject) {
        val lectureId = payload.strOrNull("lectureId") ?: return
        captureController.stopLecture(lectureId)
        sendToWeb(
            type = BridgeMessageType.AUDIO_STATUS,
            requestId = null,
            payload = wireJson.encodeToJsonElement(captureController.audioStatusFlow.value).jsonObject,
        )
        emitHydrate(requestId = null)
    }

    private suspend fun handleUserEditBlock(payload: JsonObject) {
        val lectureId = payload.strOrNull("lectureId") ?: return
        val blockId = payload.strOrNull("blockId") ?: return
        val contentMd = payload.rawStrOrNull("contentMd") ?: return
        val type = payload.strOrNull("type")?.let { BlockType.fromWire(it) }
        val hasCodeLangField = payload.containsKey("codeLang")
        val rawCodeLang = payload.rawStrOrNull("codeLang")?.trim()
        val clearCodeLang = hasCodeLangField && (
            payload["codeLang"] is JsonNull ||
                rawCodeLang == null ||
                rawCodeLang.isEmpty() ||
                rawCodeLang.equals("plaintext", ignoreCase = true)
            )
        val codeLang = if (clearCodeLang) null else rawCodeLang?.takeIf { it.isNotEmpty() }

        val updated = try {
            withContext(ioDispatcher) {
                repository.applyUserEdit(lectureId, blockId, type, contentMd, codeLang, clearCodeLang)
            }
        } catch (ce: CancellationException) {
            throw ce
        } catch (_: IllegalArgumentException) {
            emitHydrate(requestId = null)
            return
        } catch (_: NoSuchElementException) {
            emitHydrate(requestId = null)
            return
        }
        sendPatchOpsOrResync(
            lectureId = lectureId,
            revision = updated.revision,
            mutations = listOf(BlockDelta.Update(updated)),
        )
    }

    private suspend fun handleUserCreateBlock(payload: JsonObject) {
        val lectureId = payload.strOrNull("lectureId") ?: return
        val typeWire = payload.strOrNull("type") ?: return
        val blockType = BlockType.fromWire(typeWire)
        val contentMd = payload.rawStrOrNull("contentMd").orEmpty()
        val afterBlockId = payload.strOrNull("afterBlockId")
        val codeLang = payload.strOrNull("codeLang")?.trim()?.takeIf {
            it.isNotEmpty() && !it.equals("plaintext", ignoreCase = true)
        }
        val calloutKind = payload.strOrNull("calloutKind")?.let { CalloutKind.fromWire(it) }
        val elapsedMs = if (captureController.activeLectureId() == lectureId) {
            captureController.audioStatusFlow.value.elapsedMs.coerceAtLeast(0L)
        } else {
            0L
        }

        val mutation = if (afterBlockId == null) {
            SanitizedBlockMutation.AppendBlock(
                type = blockType,
                contentMd = contentMd,
                codeLang = codeLang,
                calloutKind = calloutKind,
                audioStartMs = elapsedMs,
                audioEndMs = elapsedMs,
                targetStatus = BlockStatus.USER_LOCKED,
            )
        } else {
            SanitizedBlockMutation.InsertAfter(
                afterBlockId = afterBlockId,
                type = blockType,
                contentMd = contentMd,
                codeLang = codeLang,
                calloutKind = calloutKind,
                audioStartMs = elapsedMs,
                audioEndMs = elapsedMs,
                targetStatus = BlockStatus.USER_LOCKED,
            )
        }

        val commitResult = try {
            withContext(ioDispatcher) {
                repository.commitLivePatchBatch(lectureId, listOf(mutation), rawTranscript = "")
            }
        } catch (ce: CancellationException) {
            throw ce
        } catch (_: IllegalArgumentException) {
            emitHydrate(requestId = null)
            return
        } catch (_: NoSuchElementException) {
            emitHydrate(requestId = null)
            return
        }
        sendPatchOpsOrResync(
            lectureId = lectureId,
            revision = commitResult.newRevision,
            mutations = commitResult.deltas,
        )
    }

    private suspend fun handleUserDeleteBlock(payload: JsonObject) {
        val lectureId = payload.strOrNull("lectureId") ?: return
        val blockId = payload.strOrNull("blockId") ?: return
        val revision = try {
            withContext(ioDispatcher) {
                repository.deleteUserBlock(lectureId, blockId)
                repository.getLectureSnapshot(lectureId).latestRevision
            }
        } catch (ce: CancellationException) {
            throw ce
        } catch (_: IllegalArgumentException) {
            emitHydrate(requestId = null)
            return
        } catch (_: NoSuchElementException) {
            emitHydrate(requestId = null)
            return
        }
        sendPatchOpsOrResync(
            lectureId = lectureId,
            revision = revision,
            mutations = listOf(BlockDelta.Retract(blockId = blockId)),
        )
    }

    private suspend fun handleSeekAudio(payload: JsonObject) {
        val lectureId = payload.strOrNull("lectureId") ?: return
        val positionMs = (
            (payload["positionMs"]?.takeUnless { it is JsonNull } as? JsonPrimitive)?.longOrNull ?: 0L
        ).coerceAtLeast(0L)
        val lecture = withContext(ioDispatcher) {
            runCatching { repository.getLectureSnapshot(lectureId).lecture }.getOrNull()
        } ?: return
        player.playAt(lecture.id, lecture.audioPath, positionMs)
    }

    private suspend fun handleTogglePlayPause(payload: JsonObject) {
        val rawElement = payload["lectureId"]?.takeUnless { it is JsonNull }
        if (rawElement == null) {
            player.stop()
            return
        }
        val lectureId = (rawElement as? JsonPrimitive)?.contentOrNull?.takeIf { it.isNotBlank() }
        if (lectureId == null) {
            player.stop()
            return
        }
        val currentLectureId = player.progressFlow.value.lectureId
        if (currentLectureId != lectureId) {
            val lecture = withContext(ioDispatcher) {
                runCatching { repository.getLectureSnapshot(lectureId).lecture }.getOrNull()
            } ?: return
            player.playAt(lecture.id, lecture.audioPath, 0L)
        } else {
            player.togglePlayPause()
        }
    }

    private fun handleSetPlaybackSpeed(payload: JsonObject) {
        val speed = (payload["speed"]?.takeUnless { it is JsonNull } as? JsonPrimitive)?.floatOrNull ?: return
        if (speed.isFinite() && speed > 0f) {
            player.setPlaybackSpeed(speed)
        }
    }

    private suspend fun handleSearchQuery(requestId: String?, payload: JsonObject) {
        val query = payload.rawStrOrNull("query").orEmpty()
        val hits = withContext(ioDispatcher) {
            repository.searchBlocks(query)
        }
        val resultsPayload = SearchResultsPayload(query = query, hits = hits)
        sendToWeb(
            type = BridgeMessageType.SEARCH_RESULTS,
            requestId = requestId,
            payload = wireJson.encodeToJsonElement(resultsPayload).jsonObject,
        )
    }

    private suspend fun handleSaveSettings(requestId: String?, payload: JsonObject) {
        val settingsObj = payload["settings"]?.takeUnless { it is JsonNull } ?: return
        val incomingRaw = runCatching {
            wireJson.decodeFromJsonElement<IncomingSettingsPayload>(settingsObj)
        }.getOrNull() ?: return
        val merged = withContext(ioDispatcher) {
            val current = settingsRepository.getSettings()
            val incoming = incomingRaw.toMergeCandidate(current)
            val next = current.mergeIncoming(incoming)
            val isFullVaultReset =
                incoming.clearApiKey == true &&
                    incoming.clearCfAccessSecret == true &&
                    incoming.apiKey.isBlank() &&
                    incoming.cfAccessClientSecret.isBlank()
            if (isFullVaultReset && current.vaultStatus == VaultStatus.CORRUPTED) {
                settingsRepository.resetVault()
            }
            settingsRepository.saveSettings(next)
            next
        }
        sessionStateStore.lastTheme = merged.theme
        platformActions.onThemeChanged(merged.theme)
        emitHydrate(requestId)
    }

    private suspend fun handleTestConnection(requestId: String?, payload: JsonObject) {
        val storedSettings = withContext(ioDispatcher) { settingsRepository.getSettings() }
        val incomingSettings = payload["settings"]?.takeUnless { it is JsonNull }?.let {
            runCatching { wireJson.decodeFromJsonElement<IncomingSettingsPayload>(it) }.getOrNull()
        }
        val targetSettings = if (incomingSettings != null) {
            storedSettings.mergeIncoming(incomingSettings.toMergeCandidate(storedSettings))
        } else {
            storedSettings
        }

        val rawHealth = withContext(ioDispatcher) {
            runCatching { aiPort.testConnection(targetSettings) }.getOrElse {
                EndpointHealth(
                    ok = false,
                    latencyMs = 0L,
                    model = targetSettings.liveModel,
                    error = CONNECTION_FALLBACK_TEXT,
                )
            }
        }
        val cleanHealth = if (rawHealth.ok) {
            rawHealth.copy(error = null)
        } else {
            rawHealth.copy(error = sanitizeConnectionFailure(rawHealth.error))
        }
        sendToWeb(
            type = BridgeMessageType.TEST_CONNECTION_RESULT,
            requestId = requestId,
            payload = wireJson.encodeToJsonElement(cleanHealth).jsonObject,
        )
    }

    private suspend fun handleSetTheme(requestId: String?, payload: JsonObject) {
        val themeEl = payload["theme"]?.takeUnless { it is JsonNull } ?: return
        val nextTheme = runCatching {
            wireJson.decodeFromJsonElement<AppTheme>(themeEl)
        }.getOrNull() ?: return
        withContext(ioDispatcher) {
            val current = settingsRepository.getSettings()
            settingsRepository.saveSettings(current.copy(theme = nextTheme))
        }
        sessionStateStore.lastTheme = nextTheme
        platformActions.onThemeChanged(nextTheme)
        emitHydrate(requestId)
    }

    private suspend fun handleExportMarkdown(requestId: String?, payload: JsonObject) {
        val lectureId = payload.strOrNull("lectureId") ?: return
        val modeEl = payload["mode"]?.takeUnless { it is JsonNull } ?: return
        val mode = runCatching {
            wireJson.decodeFromJsonElement<ExportMode>(modeEl)
        }.getOrNull() ?: return
        val pair = try {
            withContext(ioDispatcher) {
                val snapshot = repository.getLectureSnapshot(lectureId)
                val content = repository.exportLectureMarkdown(lectureId)
                snapshot.lecture.title to content
            }
        } catch (ce: CancellationException) {
            throw ce
        } catch (_: Throwable) {
            val failPayload = ExportResultPayload(
                ok = false,
                mode = mode,
                message = when (mode) {
                    ExportMode.CLIPBOARD -> "Could not copy notes."
                    ExportMode.FILE -> "Could not save file on this tablet."
                },
            )
            sendToWeb(
                type = BridgeMessageType.EXPORT_RESULT,
                requestId = requestId,
                payload = wireJson.encodeToJsonElement(failPayload).jsonObject,
            )
            return
        }
        when (mode) {
            ExportMode.CLIPBOARD -> {
                val ok = platformActions.copyToClipboard(pair.second)
                val outPayload = ExportResultPayload(
                    ok = ok,
                    mode = ExportMode.CLIPBOARD,
                    message = if (ok) "Copied" else "Could not copy notes.",
                )
                sendToWeb(
                    type = BridgeMessageType.EXPORT_RESULT,
                    requestId = requestId,
                    payload = wireJson.encodeToJsonElement(outPayload).jsonObject,
                )
            }
            ExportMode.FILE -> {
                pendingFileExportRequestId.set(requestId)
                val safeFileName = sanitizeFileName(pair.first) + ".md"
                platformActions.launchFileExport(safeFileName, pair.second)
            }
        }
    }

    private fun handleSaveAnchor(payload: JsonObject) {
        val lectureId = payload.strOrNull("lectureId") ?: return
        val blockId = payload.strOrNull("blockId")
        sessionStateStore.saveAnchor(lectureId, blockId)
    }

    private fun handleRequestPermissions(payload: JsonObject) {
        val kind = PermissionKind.fromWire(payload.strOrNull("kind"))
        platformActions.requestPermissions(kind)
    }

    private fun handlePipelineEvent(event: PipelineEvent) {
        when (event) {
            is PipelineEvent.TranscriptUpdated -> {
                val payload = LiveTranscriptPayload(
                    lectureId = event.lectureId,
                    text = event.text,
                    timestampMs = event.timestampMs,
                )
                sendToWeb(
                    type = BridgeMessageType.LIVE_TRANSCRIPT,
                    requestId = null,
                    payload = wireJson.encodeToJsonElement(payload).jsonObject,
                )
            }
            is PipelineEvent.PatchCommitted -> {
                if (event.result.deltas.isEmpty()) return
                sendPatchOpsOrResync(
                    lectureId = event.lectureId,
                    revision = event.result.newRevision,
                    mutations = event.result.deltas,
                )
            }
            is PipelineEvent.ConsolidationCommitted -> {
                val rev = event.result.newRevision ?: return
                if (event.result.status != CasCommitStatus.COMMITTED || event.result.deltas.isEmpty()) {
                    return
                }
                sendPatchOpsOrResync(
                    lectureId = event.lectureId,
                    revision = rev,
                    mutations = event.result.deltas,
                )
            }
            is PipelineEvent.ChunkBookmarked,
            is PipelineEvent.SyncStateChanged -> Unit
        }
    }

    private suspend fun emitHydrate(requestId: String?): HydrateStatePayload {
        var attempt = 0
        while (true) {
            val hydrate = buildHydratePayload()
            val sent = synchronized(sendOrderLock) {
                val activeLecId = hydrate.activeLectureId
                val prev = if (activeLecId != null) {
                    lastSentRevisionByLecture[activeLecId] ?: -1L
                } else {
                    -1L
                }
                if (activeLecId == null || hydrate.revision >= prev) {
                    if (activeLecId != null) {
                        lastSentRevisionByLecture[activeLecId] = hydrate.revision
                    }
                    sendToWeb(
                        type = BridgeMessageType.HYDRATE_STATE,
                        requestId = requestId,
                        payload = wireJson.encodeToJsonElement(hydrate).jsonObject,
                    )
                    true
                } else {
                    false
                }
            }
            if (sent) return hydrate
            attempt++
            if (attempt >= MAX_HYDRATE_SYNC_RETRIES) {
                enqueueMutation {
                    emitHydrate(requestId = requestId)
                }
                return hydrate
            }
            kotlinx.coroutines.yield()
        }
    }

    private fun sendPatchOpsOrResync(
        lectureId: String,
        revision: Long,
        mutations: List<BlockDelta>,
    ) {
        val inOrder = synchronized(sendOrderLock) {
            val prev = lastSentRevisionByLecture[lectureId] ?: -1L
            if (revision > prev) {
                lastSentRevisionByLecture[lectureId] = revision
                val patchPayload = ApplyPatchOpsPayload(
                    lectureId = lectureId,
                    revision = revision,
                    mutations = mutations,
                )
                sendToWeb(
                    type = BridgeMessageType.APPLY_PATCH_OPS,
                    requestId = null,
                    payload = wireJson.encodeToJsonElement(patchPayload).jsonObject,
                )
                true
            } else {
                false
            }
        }
        if (!inOrder && sessionStateStore.activeLectureId == lectureId) {
            enqueueMutation {
                emitHydrate(requestId = null)
            }
        }
    }

    private suspend fun buildHydratePayload(): HydrateStatePayload = withContext(ioDispatcher) {
        val courses = repository.listCourses()
        val storedSettings = settingsRepository.getSettings()
        val redactedSettings = storedSettings.redactedForWeb()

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
            runCatching { repository.getLectureSnapshot(activeLectureId) }.getOrNull()
        } else {
            null
        }

        HydrateStatePayload(
            courses = courses,
            activeCourseId = activeCourseId,
            lectures = lectures,
            activeLectureId = activeLectureId,
            blocks = snapshot?.blocks ?: emptyList(),
            revision = snapshot?.latestRevision ?: 0L,
            theme = storedSettings.theme,
            settings = redactedSettings,
            audioStatus = captureController.audioStatusFlow.value,
            permissions = platformActions.currentPermissions(),
        )
    }

    private fun sendToWeb(type: String, requestId: String?, payload: JsonObject) {
        val envelope = BridgeEnvelope(type = type, requestId = requestId, payload = payload)
        val encoded = wireJson.encodeToString(envelope)
        synchronized(sendOrderLock) {
            transport.sendToWeb(encoded)
        }
    }

    private fun JsonObject.rawStrOrNull(key: String): String? {
        val el = this[key]?.takeUnless { it is JsonNull } ?: return null
        return (el as? JsonPrimitive)?.contentOrNull
    }

    private fun JsonObject.strOrNull(key: String): String? =
        rawStrOrNull(key)?.takeIf { it.isNotBlank() }

    private fun sanitizeFileName(raw: String): String {
        val cleaned = raw.trim().replace(Regex("""[\\/:*?"<>|]"""), "-")
        return cleaned.ifBlank { "lecture-notes" }
    }

    private fun sanitizeConnectionFailure(raw: String?): String {
        val trimmed = raw?.trim().orEmpty()
        return if (trimmed in APPROVED_CONNECTION_FAILURES) trimmed else CONNECTION_FALLBACK_TEXT
    }

    @Serializable
    private data class IncomingSettingsPayload(
        val baseUrl: String? = null,
        val apiKey: String = "",
        val liveModel: String? = null,
        val consolidatorModel: String? = null,
        val cfAccessClientId: String? = null,
        val cfAccessClientSecret: String = "",
        val theme: AppTheme? = null,
        val clearApiKey: Boolean? = null,
        val clearCfAccessSecret: Boolean? = null,
    ) {
        fun toMergeCandidate(current: AppSettings): AppSettings = AppSettings(
            baseUrl = baseUrl ?: current.baseUrl,
            apiKey = apiKey,
            liveModel = liveModel ?: current.liveModel,
            consolidatorModel = consolidatorModel ?: current.consolidatorModel,
            cfAccessClientId = cfAccessClientId ?: current.cfAccessClientId,
            cfAccessClientSecret = cfAccessClientSecret,
            theme = theme ?: current.theme,
            clearApiKey = clearApiKey,
            clearCfAccessSecret = clearCfAccessSecret,
        )
    }

    companion object {
        private const val MAX_HYDRATE_SYNC_RETRIES = 16
        private const val CONNECTION_FALLBACK_TEXT =
            "Could not reach server. Check the server address or Wi-Fi."

        private val APPROVED_CONNECTION_FAILURES = setOf(
            "Enter a valid server address.",
            "Enter a fast note mode name.",
            "Invalid access key.",
            "Access denied. Check your access key.",
            "Access denied. Check your access key or private access settings.",
            "Selected note mode was not found on the server.",
            "Server is busy right now. Please try again shortly.",
            "Server had a temporary problem. Please try again.",
            "Server returned an unexpected response.",
            "Secure connection failed. Check your server address.",
            "Server took too long to respond.",
            CONNECTION_FALLBACK_TEXT,
        )
    }
}
