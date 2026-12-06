package com.voicenote.app.service

import android.content.pm.ServiceInfo
import android.os.Build
import android.provider.Settings
import androidx.work.ExistingWorkPolicy
import com.voicenote.app.ui.PermissionHelper
import com.voicenote.app.worker.OutboxDrainWorker
import com.voicenote.core.model.CaptureState
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.test.runTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotEquals
import kotlin.test.assertNull
import kotlin.test.assertTrue

class LectureCaptureServiceTest {

    @Test
    fun stopsOrphanedServiceWhenStatusIsIdleAndNoActiveLectureExists() {
        assertTrue(
            LectureCaptureService.shouldStopForStatus(
                captureState = CaptureState.IDLE,
                observedActiveCapture = false,
                activeLectureId = null,
            ),
        )
        assertTrue(
            LectureCaptureService.shouldStopForStatus(
                captureState = CaptureState.IDLE,
                observedActiveCapture = true,
                activeLectureId = "lec-1",
            ),
        )
        assertFalse(
            LectureCaptureService.shouldStopForStatus(
                captureState = CaptureState.RECORDING,
                observedActiveCapture = false,
                activeLectureId = "lec-1",
            ),
        )
        assertFalse(
            LectureCaptureService.shouldStopForStatus(
                captureState = CaptureState.PAUSED,
                observedActiveCapture = true,
                activeLectureId = "lec-1",
            ),
        )
    }

    @Test
    fun outboxDrainWorkerUsesKeepWorkPolicyInsteadOfReplace() {
        assertEquals(ExistingWorkPolicy.KEEP, OutboxDrainWorker.WORK_POLICY)
        assertNotEquals(ExistingWorkPolicy.REPLACE, OutboxDrainWorker.WORK_POLICY)
    }

    @Test
    fun batterySettingsIntentUsesPlayCompliantSettingsScreenAction() {
        assertEquals(
            Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS,
            PermissionHelper.batterySettingsAction(),
        )
        assertNotEquals(
            Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS,
            PermissionHelper.batterySettingsAction(),
        )
    }

    @Test
    fun syncForegroundServiceTypeUsesDataSyncOnApi29PlusAndZeroBelow() {
        assertEquals(
            ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC,
            CaptureNotificationFactory.syncForegroundServiceType(Build.VERSION_CODES.UPSIDE_DOWN_CAKE),
        )
        assertEquals(
            0,
            CaptureNotificationFactory.syncForegroundServiceType(Build.VERSION_CODES.P),
        )
    }

    @Test
    fun onTimeoutTriggersAsyncCaptureStopOnAppScopeSurvivingServiceShutdown() = runTest {
        val stoppedLectureIds = mutableListOf<String>()
        val serviceScope = CoroutineScope(coroutineContext + SupervisorJob())
        val appScope = CoroutineScope(coroutineContext + SupervisorJob())

        assertNull(
            LectureCaptureService.triggerTimeoutCaptureStop(
                activeLectureId = null,
                scope = appScope,
                stopCapture = { stoppedLectureIds.add(it) },
            ),
        )

        val stopJob = LectureCaptureService.triggerTimeoutCaptureStop(
            activeLectureId = "lec-timeout-1",
            scope = appScope,
            stopCapture = { stoppedLectureIds.add(it) },
        )
        // Simulate immediate service teardown cancelling lifecycleScope right after onTimeout()
        serviceScope.cancel()
        stopJob?.join()
        appScope.cancel()

        assertEquals(listOf("lec-timeout-1"), stoppedLectureIds)
    }
}
