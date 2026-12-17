package dev.clouddisk.android.worker

import android.content.Context
import android.net.Uri
import android.provider.OpenableColumns
import androidx.work.CoroutineWorker
import androidx.work.WorkerParameters
import androidx.work.workDataOf
import dev.clouddisk.android.network.CloudDiskClient
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext

class ChunkUploadWorker(
    appContext: Context,
    params: WorkerParameters,
) : CoroutineWorker(appContext, params) {

    override suspend fun doWork(): Result = withContext(Dispatchers.IO) {
        val uriString = inputData.getString("uri") ?: return@withContext Result.failure()
        val parentId = inputData.getString("parentId")
        val uri = Uri.parse(uriString)
        val resolver = applicationContext.contentResolver

        var fileName = "upload.bin"
        var fileSize = 0L
        resolver.query(uri, null, null, null, null)?.use { cursor ->
            if (cursor.moveToFirst()) {
                val nameIdx = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME)
                val sizeIdx = cursor.getColumnIndex(OpenableColumns.SIZE)
                if (nameIdx >= 0) fileName = cursor.getString(nameIdx)
                if (sizeIdx >= 0) fileSize = cursor.getLong(sizeIdx)
            }
        }
        val mimeType = resolver.getType(uri) ?: "application/octet-stream"
        val client = CloudDiskClient(applicationContext)

        runCatching {
            client.uploadStreamChunked(
                name = fileName,
                mimeType = mimeType,
                sizeBytes = fileSize,
                parentId = parentId,
                streamProvider = {
                    resolver.openInputStream(uri) ?: throw IllegalStateException("Cannot open URI")
                },
                onChunkProgress = { done, total ->
                    setProgressAsync(workDataOf("completedChunks" to done, "totalChunks" to total))
                },
            )
        }.fold(
            onSuccess = { Result.success() },
            onFailure = { if (runAttemptCount < 3) Result.retry() else Result.failure() },
        )
    }
}
