package com.voicenote.app.service

import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.PowerManager
import androidx.core.app.ServiceCompat
import androidx.lifecycle.LifecycleService
import androidx.lifecycle.lifecycleScope
import com.voicenote.app.VoiceNoteApplication
import com.voicenote.core.model.CaptureState
import kotlinx.coroutines.Job
import kotlinx.coroutines.launch

class LectureCaptureService : LifecycleService() {

    private var wakeLock: PowerManager.WakeLock? = null
    private var statusObserverJob: Job? = null
    private var activeCourseName: String = "Lecture"
    private var lastElapsedSecond: Long = -1L
    private var lastNotifiedState: CaptureState? = null
    private var lastNotifiedSilenced: Boolean? = null
    private var observedActiveCapture: Boolean = false

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        super.onStartCommand(intent, flags, startId)
        val appGraph = (application as VoiceNoteApplication).appGraph

        when (intent?.action) {
            ACTION_START -> {
                val courseName = intent.getStringExtra(EXTRA_COURSE_NAME)?.trim().orEmpty()
                if (courseName.isNotEmpty()) {
                    activeCourseName = courseName
                }
                observedActiveCapture = false
                acquireWakeLock()
                val initialNotification = CaptureNotificationFactory.buildCaptureNotification(
                    context = this,
                    courseName = activeCourseName,
                    captureState = CaptureState.RECORDING,
                    elapsedMs = 0L,
                    isSilenced = false,
                )
                val foregroundType = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                    ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE
                } else {
                    0
                }
                ServiceCompat.startForeground(
                    this,
                    CaptureNotificationFactory.CAPTURE_NOTIFICATION_ID,
                    initialNotification,
                    foregroundType,
                )
                startObservingStatus()
                if (
                    shouldStopForStatus(
                        captureState = appGraph.captureCoordinator.audioStatusFlow.value.captureState,
                        observedActiveCapture = observedActiveCapture,
                        activeLectureId = appGraph.captureCoordinator.activeLectureId(),
                    )
                ) {
                    stopForegroundAndSelf()
                }
            }
            ACTION_PAUSE -> {
                lifecycleScope.launch {
                    appGraph.captureCoordinator.activeLectureId()?.let { id ->
                        appGraph.captureCoordinator.pauseLecture(id)
                    }
                }
            }
            ACTION_RESUME -> {
                lifecycleScope.launch {
                    appGraph.captureCoordinator.activeLectureId()?.let { id ->
                        appGraph.captureCoordinator.resumeLecture(id)
                    }
                }
            }
            ACTION_STOP -> {
                lifecycleScope.launch {
                    val activeId = appGraph.captureCoordinator.activeLectureId()
                    if (activeId != null) {
                        appGraph.captureCoordinator.stopLecture(activeId)
                    } else {
                        stopForegroundAndSelf()
                    }
                }
            }
        }

        return START_NOT_STICKY
    }

    private fun startObservingStatus() {
        if (statusObserverJob?.isActive == true) return
        val appGraph = (application as VoiceNoteApplication).appGraph
        val notificationManager = getSystemService(android.app.NotificationManager::class.java)

        statusObserverJob = lifecycleScope.launch {
            appGraph.captureCoordinator.audioStatusFlow.collect { audioState ->
                if (audioState.captureState != CaptureState.IDLE) {
                    observedActiveCapture = true
                } else if (
                    shouldStopForStatus(
                        captureState = audioState.captureState,
                        observedActiveCapture = observedActiveCapture,
                        activeLectureId = appGraph.captureCoordinator.activeLectureId(),
                    )
                ) {
                    stopForegroundAndSelf()
                    return@collect
                }

                val elapsedSecond = audioState.elapsedMs / 1_000L
                val stateChanged = lastNotifiedState != audioState.captureState ||
                    lastNotifiedSilenced != audioState.isSilenced
                val secondChanged = elapsedSecond != lastElapsedSecond
                if (stateChanged || secondChanged) {
                    lastNotifiedState = audioState.captureState
                    lastNotifiedSilenced = audioState.isSilenced
                    lastElapsedSecond = elapsedSecond
                    val updated = CaptureNotificationFactory.buildCaptureNotification(
                        context = this@LectureCaptureService,
                        courseName = activeCourseName,
                        captureState = audioState.captureState,
                        elapsedMs = audioState.elapsedMs,
                        isSilenced = audioState.isSilenced,
                    )
                    notificationManager?.notify(
                        CaptureNotificationFactory.CAPTURE_NOTIFICATION_ID,
                        updated,
                    )
                }
            }
        }
    }

    private fun acquireWakeLock() {
        val powerManager = getSystemService(PowerManager::class.java) ?: return
        val current = wakeLock
        if (current != null && current.isHeld) return
        val lock = powerManager.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, WAKE_LOCK_TAG).apply {
            setReferenceCounted(false)
            acquire(WAKE_LOCK_TIMEOUT_MS)
        }
        wakeLock = lock
    }

    private fun releaseWakeLock() {
        val lock = wakeLock ?: return
        runCatching {
            if (lock.isHeld) {
                lock.release()
            }
        }
        wakeLock = null
    }

    private fun stopForegroundAndSelf() {
        statusObserverJob?.cancel()
        statusObserverJob = null
        releaseWakeLock()
        ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE)
        stopSelf()
    }

    override fun onDestroy() {
        statusObserverJob?.cancel()
        statusObserverJob = null
        releaseWakeLock()
        super.onDestroy()
    }

    companion object {
        const val ACTION_START = "com.voicenote.app.action.START_CAPTURE"
        const val ACTION_PAUSE = "com.voicenote.app.action.PAUSE_CAPTURE"
        const val ACTION_RESUME = "com.voicenote.app.action.RESUME_CAPTURE"
        const val ACTION_STOP = "com.voicenote.app.action.STOP_CAPTURE"
        const val EXTRA_COURSE_NAME = "com.voicenote.app.extra.COURSE_NAME"

        private const val WAKE_LOCK_TAG = "VoiceNote:LectureCapture"
        private const val WAKE_LOCK_TIMEOUT_MS = 4 * 60 * 60 * 1_000L

        fun startIntent(context: Context, courseName: String): Intent =
            Intent(context, LectureCaptureService::class.java).apply {
                action = ACTION_START
                putExtra(EXTRA_COURSE_NAME, courseName)
            }

        fun stopIntent(context: Context): Intent =
            Intent(context, LectureCaptureService::class.java).apply {
                action = ACTION_STOP
            }

        internal fun shouldStopForStatus(
            captureState: CaptureState,
            observedActiveCapture: Boolean,
            activeLectureId: String?,
        ): Boolean = captureState == CaptureState.IDLE &&
            (observedActiveCapture || activeLectureId == null)
    }
}
