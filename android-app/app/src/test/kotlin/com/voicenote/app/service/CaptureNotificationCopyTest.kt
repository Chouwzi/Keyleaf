package com.voicenote.app.service

import com.voicenote.core.model.CaptureState
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse

class CaptureNotificationCopyTest {

    @Test
    fun formatsElapsedTimeInMmSsAndHhMmSs() {
        assertEquals("00:00", CaptureNotificationCopy.formatElapsed(0L))
        assertEquals("01:05", CaptureNotificationCopy.formatElapsed(65_000L))
        assertEquals("59:59", CaptureNotificationCopy.formatElapsed(3_599_000L))
        assertEquals("01:01:05", CaptureNotificationCopy.formatElapsed(3_665_000L))
    }

    @Test
    fun buildsApprovedZeroEmojiZeroJargonCopyForAllStates() {
        val recording = CaptureNotificationCopy.buildSpec(
            courseName = "Data Structures",
            captureState = CaptureState.RECORDING,
            elapsedMs = 42 * 60_000L + 18_000L,
            isSilenced = false,
        )
        assertEquals("Recording: Data Structures", recording.title)
        assertEquals("Listening \u00B7 42:18", recording.contentText)
        assertEquals("Pause", recording.primaryActionLabel)
        assertEquals("End", recording.secondaryActionLabel)

        val paused = CaptureNotificationCopy.buildSpec(
            courseName = "Data Structures",
            captureState = CaptureState.PAUSED,
            elapsedMs = 42 * 60_000L,
            isSilenced = false,
        )
        assertEquals("Paused: Data Structures", paused.title)
        assertEquals("Tap to return to your notes", paused.contentText)
        assertEquals("Resume", paused.primaryActionLabel)
        assertEquals("End", paused.secondaryActionLabel)

        val silenced = CaptureNotificationCopy.buildSpec(
            courseName = "Data Structures",
            captureState = CaptureState.RECORDING,
            elapsedMs = 42 * 60_000L,
            isSilenced = true,
        )
        assertEquals("Paused: Data Structures", silenced.title)
        assertEquals("Microphone paused by another app. Return to app to resume.", silenced.contentText)
        assertEquals("Resume", silenced.primaryActionLabel)
        assertEquals("End", silenced.secondaryActionLabel)

        assertEquals("Keyleaf", CaptureNotificationCopy.SYNC_TITLE)

        listOf(
            recording.title,
            recording.contentText,
            paused.title,
            paused.contentText,
            silenced.contentText,
            CaptureNotificationCopy.CHANNEL_RECORDING_NAME,
            CaptureNotificationCopy.CHANNEL_SYNC_NAME,
            CaptureNotificationCopy.SYNC_TITLE,
            CaptureNotificationCopy.SYNC_TEXT,
        ).forEach { copy ->
            assertNoBannedJargonOrEmoji(copy)
        }
    }

    private fun assertNoBannedJargonOrEmoji(value: String) {
        val bannedTerms = listOf(
            Regex("""\bVAD\b""", RegexOption.IGNORE_CASE),
            Regex("""\bOpus\b""", RegexOption.IGNORE_CASE),
            Regex("""\bOgg\b""", RegexOption.IGNORE_CASE),
            Regex("""\bChunk\b""", RegexOption.IGNORE_CASE),
            Regex("""\bOutbox\b""", RegexOption.IGNORE_CASE),
            Regex("""\bWake\s*Lock\b""", RegexOption.IGNORE_CASE),
            Regex("""\bForeground\s*Service\b""", RegexOption.IGNORE_CASE),
            Regex("""\bisClientSilenced\b""", RegexOption.IGNORE_CASE),
            Regex("""[\uD83C-\uDBFF\uDC00-\uDFFF]"""),
        )
        for (pattern in bannedTerms) {
            assertFalse(pattern.containsMatchIn(value), "Forbidden token $pattern found in: $value")
        }
    }
}
