package com.voicenote.app.bridge

import com.voicenote.core.model.AudioStatusPayload
import com.voicenote.core.model.Lecture
import kotlinx.coroutines.flow.StateFlow

interface CaptureController {
    val audioStatusFlow: StateFlow<AudioStatusPayload>
    fun activeLectureId(): String?
    fun isActivelyCapturing(lectureId: String): Boolean
    suspend fun startLecture(courseId: String, title: String?): Lecture
    suspend fun pauseLecture(lectureId: String)
    suspend fun resumeLecture(lectureId: String)
    suspend fun stopLecture(lectureId: String)
}
