package dev.clouddisk.android.provider

import android.database.Cursor
import android.database.MatrixCursor
import android.os.CancellationSignal
import android.os.ParcelFileDescriptor
import android.provider.DocumentsContract.Document
import android.provider.DocumentsContract.Root
import android.provider.DocumentsProvider
import dev.clouddisk.android.network.CloudDiskClient
import dev.clouddisk.android.network.FileItem
import java.io.FileNotFoundException
import kotlin.concurrent.thread

/**
 * Exposes CloudDisk as a native Android Storage Access Framework (SAF) DocumentsProvider
 * so any Android app can open, stream, or delete files directly via the system file picker.
 */
class CloudDiskDocumentsProvider : DocumentsProvider() {

    private lateinit var client: CloudDiskClient

    companion object {
        private const val ROOT_ID = "clouddisk_root"
        private const val ROOT_DOC_ID = "root"

        private val DEFAULT_ROOT_PROJECTION = arrayOf(
            Root.COLUMN_ROOT_ID,
            Root.COLUMN_MIME_TYPES,
            Root.COLUMN_FLAGS,
            Root.COLUMN_TITLE,
            Root.COLUMN_SUMMARY,
            Root.COLUMN_DOCUMENT_ID,
            Root.COLUMN_AVAILABLE_BYTES,
        )

        private val DEFAULT_DOCUMENT_PROJECTION = arrayOf(
            Document.COLUMN_DOCUMENT_ID,
            Document.COLUMN_MIME_TYPE,
            Document.COLUMN_DISPLAY_NAME,
            Document.COLUMN_LAST_MODIFIED,
            Document.COLUMN_FLAGS,
            Document.COLUMN_SIZE,
        )
    }

    override fun onCreate(): Boolean {
        val ctx = context ?: return false
        client = CloudDiskClient(ctx)
        return true
    }

    override fun queryRoots(projection: Array<out String>?): Cursor {
        val result = MatrixCursor(projection ?: DEFAULT_ROOT_PROJECTION)
        if (client.accessToken == null) return result

        val available = runCatching { client.summary().totalAvailableBytes }.getOrDefault(0L)
        result.newRow().apply {
            add(Root.COLUMN_ROOT_ID, ROOT_ID)
            add(Root.COLUMN_DOCUMENT_ID, ROOT_DOC_ID)
            add(Root.COLUMN_TITLE, "CloudDisk")
            add(Root.COLUMN_SUMMARY, "Unified R2 Storage")
            add(Root.COLUMN_FLAGS, Root.FLAG_SUPPORTS_CREATE or Root.FLAG_SUPPORTS_SEARCH)
            add(Root.COLUMN_MIME_TYPES, "*/*")
            add(Root.COLUMN_AVAILABLE_BYTES, available)
        }
        return result
    }

    override fun queryDocument(documentId: String, projection: Array<out String>?): Cursor {
        val result = MatrixCursor(projection ?: DEFAULT_DOCUMENT_PROJECTION)
        if (documentId == ROOT_DOC_ID) {
            result.newRow().apply {
                add(Document.COLUMN_DOCUMENT_ID, ROOT_DOC_ID)
                add(Document.COLUMN_MIME_TYPE, Document.MIME_TYPE_DIR)
                add(Document.COLUMN_DISPLAY_NAME, "CloudDisk")
                add(Document.COLUMN_LAST_MODIFIED, System.currentTimeMillis())
                add(Document.COLUMN_FLAGS, Document.FLAG_DIR_SUPPORTS_CREATE)
                add(Document.COLUMN_SIZE, 0L)
            }
            return result
        }

        val item = client.getFileMetadata(documentId)
        appendFileRow(result, item)
        return result
    }

    override fun queryChildDocuments(
        parentDocumentId: String,
        projection: Array<out String>?,
        sortOrder: String?,
    ): Cursor {
        val result = MatrixCursor(projection ?: DEFAULT_DOCUMENT_PROJECTION)
        val pid = if (parentDocumentId == ROOT_DOC_ID) null else parentDocumentId
        val items = runCatching { client.listFiles(pid) }.getOrDefault(emptyList())
        items.forEach { appendFileRow(result, it) }
        return result
    }

    override fun openDocument(
        documentId: String,
        mode: String,
        signal: CancellationSignal?,
    ): ParcelFileDescriptor {
        if (mode.contains("w")) {
            throw UnsupportedOperationException("Use CloudDisk upload worker for multi-chunk writes")
        }
        val urls = runCatching { client.downloadChunkUrls(documentId) }
            .getOrElse { throw FileNotFoundException("Unable to resolve chunks for $documentId") }

        val pipe = ParcelFileDescriptor.createReliablePipe()
        val readSide = pipe[0]
        val writeSide = pipe[1]

        thread(name = "clouddisk-saf-stream") {
            ParcelFileDescriptor.AutoCloseOutputStream(writeSide).use { out ->
                for (url in urls) {
                    if (signal?.isCanceled == true) break
                    client.openChunkStream(url).use { chunkIn ->
                        chunkIn.copyTo(out)
                    }
                }
            }
        }
        return readSide
    }

    override fun createDocument(
        parentDocumentId: String,
        mimeType: String,
        displayName: String,
    ): String {
        val pid = if (parentDocumentId == ROOT_DOC_ID) null else parentDocumentId
        if (mimeType == Document.MIME_TYPE_DIR) {
            return client.createFolder(displayName, pid).id
        }
        throw UnsupportedOperationException("Create file via CloudDisk UploadWorker")
    }

    override fun renameDocument(documentId: String, displayName: String): String {
        client.renameFile(documentId, displayName)
        return documentId
    }

    override fun deleteDocument(documentId: String) {
        client.deleteFile(documentId)
    }

    private fun appendFileRow(cursor: MatrixCursor, item: FileItem) {
        val isDir = item.fileType == "folder"
        val flags = if (isDir) {
            Document.FLAG_DIR_SUPPORTS_CREATE or Document.FLAG_SUPPORTS_RENAME or Document.FLAG_SUPPORTS_DELETE
        } else {
            Document.FLAG_SUPPORTS_RENAME or Document.FLAG_SUPPORTS_DELETE
        }
        cursor.newRow().apply {
            add(Document.COLUMN_DOCUMENT_ID, item.id)
            add(Document.COLUMN_MIME_TYPE, if (isDir) Document.MIME_TYPE_DIR else (item.mimeType ?: "application/octet-stream"))
            add(Document.COLUMN_DISPLAY_NAME, item.name)
            add(Document.COLUMN_LAST_MODIFIED, System.currentTimeMillis())
            add(Document.COLUMN_FLAGS, flags)
            add(Document.COLUMN_SIZE, item.sizeBytes)
        }
    }
}
