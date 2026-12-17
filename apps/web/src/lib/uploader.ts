import { api } from './api';

export interface ActiveUploadItem {
  localId: string;
  jobId?: string;
  fileName: string;
  totalBytes: number;
  uploadedBytes: number;
  completedChunks: number;
  totalChunks: number;
  status: 'preparing' | 'uploading' | 'paused' | 'completed' | 'failed' | 'cancelled';
  error?: string;
}

async function sha256HexBuffer(buffer: ArrayBuffer): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', buffer);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

export async function uploadFileDirectToR2(params: {
  file: File;
  parentId: string | null;
  chunkSizeBytes?: number;
  onProgress: (patch: Partial<ActiveUploadItem>) => void;
  shouldPause: () => boolean;
  shouldCancel: () => boolean;
}): Promise<void> {
  const { file, parentId, onProgress, shouldPause, shouldCancel } = params;

  onProgress({ status: 'preparing', totalBytes: file.size, uploadedBytes: 0 });

  const initRes = await api.initUpload({
    parentId,
    name: file.name,
    mimeType: file.type || 'application/octet-stream',
    sizeBytes: String(file.size),
    chunkSizeBytes: params.chunkSizeBytes ? String(params.chunkSizeBytes) : undefined,
  });

  const chunkSize = Number(initRes.chunkSizeBytes);
  const totalChunks = initRes.totalChunks;
  let completedBytes = 0;

  onProgress({
    jobId: initRes.jobId,
    totalChunks,
    completedChunks: initRes.uploadedChunkIndices.length,
    status: 'uploading',
  });

  const uploadedSet = new Set(initRes.uploadedChunkIndices);

  for (let idx = 0; idx < totalChunks; idx++) {
    if (shouldCancel()) {
      await api.cancelUpload(initRes.jobId);
      onProgress({ status: 'cancelled' });
      return;
    }
    while (shouldPause()) {
      await api.pauseUpload(initRes.jobId);
      onProgress({ status: 'paused' });
      await new Promise((r) => setTimeout(r, 400));
      if (shouldCancel()) {
        await api.cancelUpload(initRes.jobId);
        onProgress({ status: 'cancelled' });
        return;
      }
      if (!shouldPause()) {
        await api.resumeUpload(initRes.jobId);
        onProgress({ status: 'uploading' });
      }
    }

    const start = idx * chunkSize;
    const end = Math.min(start + chunkSize, file.size);
    const slice = file.slice(start, end);
    const buf = await slice.arrayBuffer();

    if (uploadedSet.has(idx)) {
      completedBytes += buf.byteLength;
      continue;
    }

    const checksumSha256 = await sha256HexBuffer(buf);

    let lastErr: unknown = null;
    let chunkSuccess = false;
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        const alloc = await api.allocateNextChunk(initRes.jobId, idx, String(buf.byteLength));
        let directOk = false;
        try {
          const putRes = await fetch(alloc.uploadUrl, {
            method: 'PUT',
            body: buf,
          });
          directOk = putRes.ok;
          if (!putRes.ok) {
            throw new Error(`Direct R2 PUT failed (${putRes.status})`);
          }
        } catch {
          // If browser CORS blocks direct-to-R2 PUT, transparently proxy through local API
          const token = api.getAccessToken();
          const proxyRes = await fetch(
            `/v1/uploads/${initRes.jobId}/proxy-chunk/${idx}?reservationId=${encodeURIComponent(alloc.reservationId)}`,
            {
              method: 'POST',
              headers: {
                'Content-Type': 'application/octet-stream',
                ...(token ? { Authorization: `Bearer ${token}` } : {}),
              },
              body: buf,
            },
          );
          if (!proxyRes.ok) {
            throw new Error(`Proxy chunk upload failed (${proxyRes.status})`);
          }
          directOk = true;
        }

        if (directOk) {
          await api.completeChunk(initRes.jobId, {
            chunkIndex: idx,
            reservationId: alloc.reservationId,
            checksumSha256,
            sizeBytes: String(buf.byteLength),
          });
          chunkSuccess = true;
          break;
        }
      } catch (err) {
        lastErr = err;
        await new Promise((r) => setTimeout(r, attempt * 500));
      }
    }

    if (!chunkSuccess) {
      await api.cancelUpload(initRes.jobId).catch(() => undefined);
      const msg = lastErr instanceof Error ? lastErr.message : 'Chunk upload failed';
      onProgress({ status: 'failed', error: msg });
      throw new Error(msg);
    }

    completedBytes += buf.byteLength;
    onProgress({
      uploadedBytes: completedBytes,
      completedChunks: idx + 1,
    });
  }

  await api.completeUpload(initRes.jobId);
  onProgress({ status: 'completed', uploadedBytes: file.size, completedChunks: totalChunks });
}
