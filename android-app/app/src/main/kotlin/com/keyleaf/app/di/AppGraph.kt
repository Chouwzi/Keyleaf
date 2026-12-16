package com.keyleaf.app.di

import android.content.Context
import android.content.Intent
import androidx.core.content.ContextCompat
import com.keyleaf.aipipeline.LecturePatchPipeline
import com.keyleaf.aipipeline.OggCoalescer
import com.keyleaf.aipipeline.OkHttpAiAdapter
import com.keyleaf.app.BuildConfig
import com.keyleaf.app.ui.readSavedAudioParts
import com.keyleaf.core.model.AppSettings
import com.keyleaf.app.bridge.SessionStateStore
import com.keyleaf.app.bridge.SharedPrefsKeyValueStorage
import com.keyleaf.app.capture.AndroidAbnormalExitProvider
import com.keyleaf.app.capture.CaptureServiceHook
import com.keyleaf.app.capture.InterruptedLectureReconciler
import com.keyleaf.app.capture.LectureCaptureCoordinator
import com.keyleaf.app.service.CaptureNotificationFactory
import com.keyleaf.app.service.LectureCaptureService
import com.keyleaf.app.worker.OutboxDrainCoordinator
import com.keyleaf.app.worker.OutboxDrainScheduler
import com.keyleaf.app.worker.OutboxDrainWorker
import com.keyleaf.audiocapture.SileroOpusAudioEngine
import com.keyleaf.audiocapture.audio.AudioInputDeviceSelector
import com.keyleaf.audiocapture.ogg.OggOpusCoalescer
import com.keyleaf.audioplayback.Media3LecturePlayer
import com.keyleaf.core.model.AbnormalTerminationInfo
import com.keyleaf.core.port.AiCompletionPort
import com.keyleaf.core.port.LectureAudioEngine
import com.keyleaf.core.port.NotebookRepository
import com.keyleaf.core.port.SettingsRepository
import com.keyleaf.store.RoomNotebookRepository
import com.keyleaf.store.db.NotebookDatabase
import com.keyleaf.store.settings.PersistentSettingsRepository
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import okhttp3.OkHttpClient
import java.io.File
import java.util.concurrent.atomic.AtomicReference

class AppGraph(context: Context) {

    private val appContext = context.applicationContext
    private val processStartWallClockMs: Long = System.currentTimeMillis()

    val appScope: CoroutineScope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)

    val database: NotebookDatabase by lazy {
        NotebookDatabase.openFile(
            context = appContext,
            dbName = "keyleaf.db",
            queryDispatcher = Dispatchers.IO,
        )
    }

    val repository: NotebookRepository by lazy {
        RoomNotebookRepository(database)
    }

    val settingsRepository: SettingsRepository by lazy {
        val defaults = if (
            BuildConfig.APPLICATION_ID.startsWith("com.keyleaf.app.webpreview") ||
            BuildConfig.APPLICATION_ID.startsWith("com.keyleaf.app.preview.") ||
            BuildConfig.APPLICATION_ID.startsWith("com.keyleaf.app.a13")
        ) {
            AppSettings.default(isDebugBuild = false).copy(
                baseUrl = "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions",
                liveModel = "gemini-3.1-flash-lite",
                consolidatorModel = "gemini-3.1-flash-lite",
            )
        } else {
            AppSettings.default(BuildConfig.DEBUG)
        }
        PersistentSettingsRepository(
            context = appContext,
            defaultSettings = defaults,
        )
    }

    val okHttpClient: OkHttpClient by lazy {
        OkHttpClient()
    }

    val aiPort: AiCompletionPort by lazy {
        OkHttpAiAdapter(okHttpClient)
    }

    val audioInputDeviceSelector: AudioInputDeviceSelector by lazy {
        AudioInputDeviceSelector(appContext)
    }

    private val selectedCaptureSourceId = AtomicReference(AudioInputDeviceSelector.DEFAULT_SOURCE_ID)

    fun selectCaptureSource(sourceId: String) {
        val resolved = audioInputDeviceSelector.resolveSource(sourceId)
        selectedCaptureSourceId.set(resolved.sourceOption.id)
    }

    val audioEngine: LectureAudioEngine by lazy {
        SileroOpusAudioEngine(
            context = appContext,
            preferredSourceIdProvider = { selectedCaptureSourceId.get() },
        )
    }

    val oggCoalescer: OggCoalescer by lazy {
        OggCoalescer { chunkFiles ->
            withContext(Dispatchers.IO) {
                val coalesceDir = File(appContext.cacheDir, "coalesced_ogg").apply { mkdirs() }
                val tempOut = File.createTempFile("coalesced_", ".ogg", coalesceDir)
                try {
                    OggOpusCoalescer.coalesce(chunkFiles, tempOut)
                    tempOut.readBytes()
                } finally {
                    tempOut.delete()
                }
            }
        }
    }

    val pipeline: LecturePatchPipeline by lazy {
        LecturePatchPipeline(
            repository = repository,
            settingsRepository = settingsRepository,
            aiPort = aiPort,
            oggCoalescer = oggCoalescer,
            savedAudioSummaryCacheDir = File(appContext.cacheDir, "saved-audio-summary"),
            readSavedAudioParts = { audio, consume -> readSavedAudioParts(audio, appContext.cacheDir, consume) },
        )
    }

    val player: Media3LecturePlayer by lazy {
        Media3LecturePlayer(
            context = appContext,
            coroutineDispatcher = Dispatchers.Main.immediate,
        )
    }

    val sessionStateStore: SessionStateStore by lazy {
        SessionStateStore(SharedPrefsKeyValueStorage(appContext))
    }

    val outboxDrainScheduler: OutboxDrainScheduler by lazy {
        OutboxDrainScheduler {
            OutboxDrainWorker.enqueue(appContext)
        }
    }

    val captureCoordinator: LectureCaptureCoordinator by lazy {
        LectureCaptureCoordinator(
            repository = repository,
            audioEngine = audioEngine,
            pipeline = pipeline,
            lecturesRootDir = File(appContext.filesDir, "lectures"),
            outboxDrainScheduler = outboxDrainScheduler,
            serviceHook = object : CaptureServiceHook {
                override fun startForegroundCapture(courseName: String) {
                    ContextCompat.startForegroundService(
                        appContext,
                        LectureCaptureService.startIntent(appContext, courseName),
                    )
                }

                override fun stopForegroundCapture() {
                    runCatching {
                        appContext.stopService(Intent(appContext, LectureCaptureService::class.java))
                    }
                }
            },
            appScope = appScope,
            ioDispatcher = Dispatchers.IO,
        )
    }

    val outboxDrainCoordinator: OutboxDrainCoordinator by lazy {
        OutboxDrainCoordinator(
            repository = repository,
            pipeline = pipeline,
            isActivelyCapturing = { lectureId -> captureCoordinator.isActivelyCapturing(lectureId) },
        )
    }

    private val _lastAbnormalTerminationFlow = MutableStateFlow<AbnormalTerminationInfo?>(null)
    val lastAbnormalTerminationFlow: StateFlow<AbnormalTerminationInfo?> =
        _lastAbnormalTerminationFlow.asStateFlow()

    val interruptedLectureReconciler: InterruptedLectureReconciler by lazy {
        InterruptedLectureReconciler(
            repository = repository,
            isActivelyCapturing = { lectureId -> captureCoordinator.isActivelyCapturing(lectureId) },
            outboxDrainScheduler = outboxDrainScheduler,
            sessionStateStore = sessionStateStore,
            abnormalExitProvider = AndroidAbnormalExitProvider(appContext),
            reconcileBeforeTimestampMs = processStartWallClockMs,
        )
    }

    fun warmUpAsync() {
        appScope.launch(Dispatchers.IO) {
            runCatching { settingsRepository.getSettings() }
            runCatching { repository.listCourses() }
            val report = runCatching { interruptedLectureReconciler.reconcile() }.getOrNull()
            if (report?.abnormalTermination != null) {
                _lastAbnormalTerminationFlow.value = report.abnormalTermination
            }
            if (report?.shouldShowOemRecoveryGuidance == true) {
                runCatching { CaptureNotificationFactory.postOemRecoveryNotification(appContext) }
            }
        }
    }
}
