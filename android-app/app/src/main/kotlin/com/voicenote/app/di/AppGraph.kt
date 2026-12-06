package com.voicenote.app.di

import android.content.Context
import android.content.Intent
import androidx.core.content.ContextCompat
import com.voicenote.aipipeline.LecturePatchPipeline
import com.voicenote.aipipeline.OggCoalescer
import com.voicenote.aipipeline.OkHttpAiAdapter
import com.voicenote.app.BuildConfig
import com.voicenote.app.bridge.SessionStateStore
import com.voicenote.app.bridge.SharedPrefsKeyValueStorage
import com.voicenote.app.capture.AndroidAbnormalExitProvider
import com.voicenote.app.capture.CaptureServiceHook
import com.voicenote.app.capture.InterruptedLectureReconciler
import com.voicenote.app.capture.LectureCaptureCoordinator
import com.voicenote.app.service.CaptureNotificationFactory
import com.voicenote.app.service.LectureCaptureService
import com.voicenote.app.worker.OutboxDrainCoordinator
import com.voicenote.app.worker.OutboxDrainScheduler
import com.voicenote.app.worker.OutboxDrainWorker
import com.voicenote.audiocapture.SileroOpusAudioEngine
import com.voicenote.audiocapture.ogg.OggOpusCoalescer
import com.voicenote.audioplayback.Media3LecturePlayer
import com.voicenote.core.model.AbnormalTerminationInfo
import com.voicenote.core.port.AiCompletionPort
import com.voicenote.core.port.LectureAudioEngine
import com.voicenote.core.port.NotebookRepository
import com.voicenote.core.port.SettingsRepository
import com.voicenote.store.RoomNotebookRepository
import com.voicenote.store.db.NotebookDatabase
import com.voicenote.store.settings.PersistentSettingsRepository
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

class AppGraph(context: Context) {

    private val appContext = context.applicationContext
    private val processStartWallClockMs: Long = System.currentTimeMillis()

    val appScope: CoroutineScope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)

    val database: NotebookDatabase by lazy {
        NotebookDatabase.openFile(
            context = appContext,
            dbName = "voicenote.db",
            queryDispatcher = Dispatchers.IO,
        )
    }

    val repository: NotebookRepository by lazy {
        RoomNotebookRepository(database)
    }

    val settingsRepository: SettingsRepository by lazy {
        PersistentSettingsRepository(
            context = appContext,
            isDebugBuild = BuildConfig.DEBUG,
        )
    }

    val okHttpClient: OkHttpClient by lazy {
        OkHttpClient()
    }

    val aiPort: AiCompletionPort by lazy {
        OkHttpAiAdapter(okHttpClient)
    }

    val audioEngine: LectureAudioEngine by lazy {
        SileroOpusAudioEngine(appContext)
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
