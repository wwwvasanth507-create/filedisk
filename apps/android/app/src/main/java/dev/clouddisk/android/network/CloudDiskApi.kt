package dev.clouddisk.android.network

import android.content.Context
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONArray
import org.json.JSONObject
import java.io.InputStream
import java.security.MessageDigest
import java.util.concurrent.TimeUnit

data class FileItem(
    val id: String,
    val parentId: String?,
    val name: String,
    val mimeType: String?,
    val sizeBytes: Long,
    val fileType: String,
    val etag: String,
)

data class StorageSummary(
    val totalCapacityBytes: Long,
    val totalUsedBytes: Long,
    val totalAvailableBytes: Long,
    val bucketCount: Int,
)

object ChunkMath {
    fun chunkCount(totalSize: Long, chunkSize: Long): Int {
        if (totalSize <= 0L) return 1
        return ((totalSize + chunkSize - 1L) / chunkSize).toInt()
    }

    fun chunkLengthAt(totalSize: Long, chunkSize: Long, index: Int): Long {
        if (totalSize <= 0L) return 0L
        val start = index.toLong() * chunkSize
        val remaining = totalSize - start
        return minOf(chunkSize, remaining)
    }

    fun sha256Hex(bytes: ByteArray, length: Int = bytes.size): String {
        val digest = MessageDigest.getInstance("SHA-256")
        digest.update(bytes, 0, length)
        return digest.digest().joinToString("") { "%02x".format(it) }
    }
}

class CloudDiskClient(private val context: Context) {
    private val prefs = context.getSharedPreferences("clouddisk_prefs", Context.MODE_PRIVATE)
    private val http = OkHttpClient.Builder()
        .connectTimeout(30, TimeUnit.SECONDS)
        .readTimeout(120, TimeUnit.SECONDS)
        .writeTimeout(120, TimeUnit.SECONDS)
        .build()

    var baseUrl: String
        get() = prefs.getString("base_url", "http://10.0.2.2:3001/v1") ?: "http://10.0.2.2:3001/v1"
        set(value) = prefs.edit().putString("base_url", value.trimEnd('/')).apply()

    var accessToken: String?
        get() = prefs.getString("access_token", null)
        set(value) = prefs.edit().putString("access_token", value).apply()

    private val jsonType = "application/json; charset=utf-8".toMediaType()

    private fun authRequest(url: String): Request.Builder {
        val builder = Request.Builder().url(url)
        accessToken?.let { builder.header("Authorization", "Bearer $it") }
        return builder
    }

    fun login(email: String, password: String): Boolean {
        val payload = JSONObject()
            .put("email", email)
            .put("password", password)
            .put("deviceName", android.os.Build.MODEL)
            .put("platform", "android")
        val req = Request.Builder()
            .url("$baseUrl/auth/login")
            .post(payload.toString().toRequestBody(jsonType))
            .build()
        http.newCall(req).execute().use { res ->
            if (!res.isSuccessful) return false
            val body = JSONObject(res.body?.string() ?: "{}")
            accessToken = body.getString("accessToken")
            return true
        }
    }

    fun summary(): StorageSummary {
        val req = authRequest("$baseUrl/storage/summary").get().build()
        http.newCall(req).execute().use { res ->
            val obj = JSONObject(res.body?.string() ?: "{}")
            return StorageSummary(
                totalCapacityBytes = obj.optString("totalCapacityBytes", "0").toLongOrNull() ?: 0L,
                totalUsedBytes = obj.optString("totalUsedBytes", "0").toLongOrNull() ?: 0L,
                totalAvailableBytes = obj.optString("totalAvailableBytes", "0").toLongOrNull() ?: 0L,
                bucketCount = obj.optInt("bucketCount", 0),
            )
        }
    }

    fun listFiles(parentId: String? = null, search: String? = null): List<FileItem> {
        val qs = buildString {
            if (!parentId.isNullOrBlank()) append("?parentId=$parentId")
            if (!search.isNullOrBlank()) append(if (isEmpty()) "?search=$search" else "&search=$search")
        }
        val req = authRequest("$baseUrl/files$qs").get().build()
        http.newCall(req).execute().use { res ->
            val arr = JSONArray(res.body?.string() ?: "[]")
            return (0 until arr.length()).map { i ->
                val o = arr.getJSONObject(i)
                FileItem(
                    id = o.getString("id"),
                    parentId = if (o.isNull("parentId")) null else o.getString("parentId"),
                    name = o.getString("name"),
                    mimeType = if (o.isNull("mimeType")) null else o.getString("mimeType"),
                    sizeBytes = o.optString("sizeBytes", "0").toLongOrNull() ?: 0L,
                    fileType = o.getString("fileType"),
                    etag = o.optString("etag", ""),
                )
            }
        }
    }

    fun getFileMetadata(id: String): FileItem {
        val req = authRequest("$baseUrl/files/$id/metadata").get().build()
        http.newCall(req).execute().use { res ->
            val o = JSONObject(res.body?.string() ?: "{}").getJSONObject("file")
            return FileItem(
                id = o.getString("id"),
                parentId = if (o.isNull("parentId")) null else o.getString("parentId"),
                name = o.getString("name"),
                mimeType = if (o.isNull("mimeType")) null else o.getString("mimeType"),
                sizeBytes = o.optString("sizeBytes", "0").toLongOrNull() ?: 0L,
                fileType = o.getString("fileType"),
                etag = o.optString("etag", ""),
            )
        }
    }

    fun createFolder(name: String, parentId: String?): FileItem {
        val payload = JSONObject().put("name", name).put("parentId", parentId ?: JSONObject.NULL)
        val req = authRequest("$baseUrl/files/folders")
            .post(payload.toString().toRequestBody(jsonType))
            .build()
        http.newCall(req).execute().use { res ->
            val o = JSONObject(res.body?.string() ?: "{}")
            return FileItem(
                id = o.getString("id"),
                parentId = if (o.isNull("parentId")) null else o.getString("parentId"),
                name = o.getString("name"),
                mimeType = null,
                sizeBytes = 0L,
                fileType = "folder",
                etag = o.optString("etag", ""),
            )
        }
    }

    fun renameFile(id: String, newName: String) {
        val payload = JSONObject().put("name", newName)
        val req = authRequest("$baseUrl/files/$id")
            .patch(payload.toString().toRequestBody(jsonType))
            .build()
        http.newCall(req).execute().close()
    }

    fun deleteFile(id: String) {
        val req = authRequest("$baseUrl/files/$id").delete().build()
        http.newCall(req).execute().close()
    }

    fun downloadChunkUrls(fileId: String): List<String> {
        val req = authRequest("$baseUrl/files/$fileId/download").get().build()
        http.newCall(req).execute().use { res ->
            val obj = JSONObject(res.body?.string() ?: "{}")
            val chunks = obj.getJSONArray("chunks")
            return (0 until chunks.length()).map { idx ->
                chunks.getJSONObject(idx).getString("downloadUrl")
            }
        }
    }

    fun openChunkStream(url: String): InputStream {
        val req = Request.Builder().url(url).get().build()
        val res = http.newCall(req).execute()
        return res.body?.byteStream() ?: throw IllegalStateException("Empty chunk body")
    }

    fun uploadStreamChunked(
        name: String,
        mimeType: String?,
        sizeBytes: Long,
        parentId: String?,
        streamProvider: () -> InputStream,
        onChunkProgress: (Int, Int) -> Unit,
    ) {
        val initPayload = JSONObject()
            .put("parentId", parentId ?: JSONObject.NULL)
            .put("name", name)
            .put("mimeType", mimeType ?: "application/octet-stream")
            .put("sizeBytes", sizeBytes.toString())

        val initObj = http.newCall(
            authRequest("$baseUrl/uploads/init")
                .post(initPayload.toString().toRequestBody(jsonType))
                .build(),
        ).execute().use { res -> JSONObject(res.body?.string() ?: "{}") }

        val jobId = initObj.getString("jobId")
        val chunkSize = initObj.getString("chunkSizeBytes").toLong()
        val totalChunks = initObj.getInt("totalChunks")

        streamProvider().use { input ->
            val buffer = ByteArray(minOf(chunkSize, 32L * 1024L * 1024L).toInt())
            for (idx in 0 until totalChunks) {
                val expectedLen = ChunkMath.chunkLengthAt(sizeBytes, chunkSize, idx)
                val chunkBytes = ByteArray(expectedLen.toInt())
                var offset = 0
                while (offset < expectedLen) {
                    val toRead = minOf(buffer.size, (expectedLen - offset).toInt())
                    val read = input.read(buffer, 0, toRead)
                    if (read <= 0) break
                    System.arraycopy(buffer, 0, chunkBytes, offset, read)
                    offset += read
                }

                val allocObj = http.newCall(
                    authRequest("$baseUrl/uploads/$jobId/next-chunk")
                        .post(
                            JSONObject()
                                .put("chunkIndex", idx)
                                .put("sizeBytes", offset.toString())
                                .toString()
                                .toRequestBody(jsonType),
                        )
                        .build(),
                ).execute().use { res -> JSONObject(res.body?.string() ?: "{}") }

                val uploadUrl = allocObj.getString("uploadUrl")
                val reservationId = allocObj.getString("reservationId")

                http.newCall(
                    Request.Builder()
                        .url(uploadUrl)
                        .put(chunkBytes.toRequestBody("application/octet-stream".toMediaType(), 0, offset))
                        .build(),
                ).execute().close()

                val checksum = ChunkMath.sha256Hex(chunkBytes, offset)
                http.newCall(
                    authRequest("$baseUrl/uploads/$jobId/complete-chunk")
                        .post(
                            JSONObject()
                                .put("chunkIndex", idx)
                                .put("reservationId", reservationId)
                                .put("checksumSha256", checksum)
                                .put("sizeBytes", offset.toString())
                                .toString()
                                .toRequestBody(jsonType),
                        )
                        .build(),
                ).execute().close()

                onChunkProgress(idx + 1, totalChunks)
            }
        }

        http.newCall(
            authRequest("$baseUrl/uploads/$jobId/complete")
                .post("{}".toRequestBody(jsonType))
                .build(),
        ).execute().close()
    }
}
