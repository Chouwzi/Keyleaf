package com.voicenote.app.service

import com.voicenote.core.model.CaptureState
import kotlin.test.Test
import kotlin.test.assertFalse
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
}
