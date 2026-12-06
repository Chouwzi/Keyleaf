package com.voicenote.app.worker

import android.content.Context
import androidx.work.Constraints
import androidx.work.CoroutineWorker
import androidx.work.ExistingWorkPolicy
import androidx.work.ForegroundInfo
import androidx.work.NetworkType
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.OutOfQuotaPolicy
import androidx.work.WorkManager
import androidx.work.WorkerParameters
import com.voicenote.app.VoiceNoteApplication
import com.voicenote.app.service.CaptureNotificationFactory
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext

class OutboxDrainWorker(
    appContext: Context,
    params: WorkerParameters,
) : CoroutineWorker(appContext, params) {

    override suspend fun getForegroundInfo(): ForegroundInfo =
        CaptureNotificationFactory.buildSyncForegroundInfo(applicationContext)

    override suspend fun doWork(): Result = withContext(Dispatchers.IO) {
        val appGraph = (applicationContext as VoiceNoteApplication).appGraph
        when (appGraph.outboxDrainCoordinator.drainAllPending()) {
            DrainOutcome.SUCCESS -> Result.success()
            DrainOutcome.RETRY -> Result.retry()
        }
    }

    companion object {
        private const val UNIQUE_WORK_NAME = "voicenote_sync_work"
        internal val WORK_POLICY: ExistingWorkPolicy = ExistingWorkPolicy.KEEP

        fun enqueue(context: Context) {
            val constraints = Constraints.Builder()
                .setRequiredNetworkType(NetworkType.CONNECTED)
                .build()
            val request = OneTimeWorkRequestBuilder<OutboxDrainWorker>()
                .setConstraints(constraints)
                .setExpedited(OutOfQuotaPolicy.RUN_AS_NON_EXPEDITED_WORK_REQUEST)
                .build()
            WorkManager.getInstance(context.applicationContext)
                .enqueueUniqueWork(UNIQUE_WORK_NAME, WORK_POLICY, request)
        }
    }
}
