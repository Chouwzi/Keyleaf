package com.keyleaf.app.bridge

import com.keyleaf.core.model.AudioStatusPayload
import com.keyleaf.core.model.Lecture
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
