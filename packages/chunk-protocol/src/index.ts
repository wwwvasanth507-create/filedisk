import { DEFAULT_CHUNK_SIZE_BYTES } from '@clouddisk/shared-types';

export interface ChunkDescriptor {
  chunkIndex: number;
  offsetBytes: bigint;
  sizeBytes: bigint;
}

export interface ByteRangeSlice {
  chunkIndex: number;
  chunkLocalStart: bigint;
  chunkLocalEnd: bigint; // inclusive
  lengthBytes: bigint;
}

export function calculateChunkCount(
  totalSizeBytes: bigint,
  chunkSizeBytes: bigint = BigInt(DEFAULT_CHUNK_SIZE_BYTES),
): number {
  if (totalSizeBytes < 0n) throw new Error('totalSizeBytes must be >= 0');
  if (chunkSizeBytes <= 0n) throw new Error('chunkSizeBytes must be > 0');
  if (totalSizeBytes === 0n) return 1; // 0-byte file has 1 empty chunk marker or 0 chunks; 1 simplifies object tracking
  return Number((totalSizeBytes + chunkSizeBytes - 1n) / chunkSizeBytes);
}

export function planFileChunks(
  totalSizeBytes: bigint,
  chunkSizeBytes: bigint = BigInt(DEFAULT_CHUNK_SIZE_BYTES),
): ChunkDescriptor[] {
  if (totalSizeBytes < 0n) throw new Error('totalSizeBytes must be >= 0');
  if (chunkSizeBytes <= 0n) throw new Error('chunkSizeBytes must be > 0');
  if (totalSizeBytes === 0n) {
    return [{ chunkIndex: 0, offsetBytes: 0n, sizeBytes: 0n }];
  }
  const count = calculateChunkCount(totalSizeBytes, chunkSizeBytes);
  const chunks: ChunkDescriptor[] = [];
  let offset = 0n;
  for (let i = 0; i < count; i++) {
    const remaining = totalSizeBytes - offset;
    const size = remaining < chunkSizeBytes ? remaining : chunkSizeBytes;
    chunks.push({
      chunkIndex: i,
      offsetBytes: offset,
      sizeBytes: size,
    });
    offset += size;
  }
  return chunks;
}

/**
 * Maps a file-level inclusive byte range [startByte, endByte] to the exact subset of chunks
 * and local byte offsets within each chunk. Enables seeking in 100GB+ files without downloading earlier chunks.
 */
export function mapByteRangeToChunks(
  totalSizeBytes: bigint,
  chunkSizeBytes: bigint,
  startByte: bigint,
  endByte: bigint,
): ByteRangeSlice[] {
  if (totalSizeBytes <= 0n) return [];
  if (startByte < 0n || endByte < startByte || endByte >= totalSizeBytes) {
    throw new Error(`Invalid byte range [${startByte}, ${endByte}] for file size ${totalSizeBytes}`);
  }
  if (chunkSizeBytes <= 0n) throw new Error('chunkSizeBytes must be > 0');

  const firstChunk = Number(startByte / chunkSizeBytes);
  const lastChunk = Number(endByte / chunkSizeBytes);
  const slices: ByteRangeSlice[] = [];

  for (let idx = firstChunk; idx <= lastChunk; idx++) {
    const chunkStart = BigInt(idx) * chunkSizeBytes;
    const remaining = totalSizeBytes - chunkStart;
    const actualChunkLen = remaining < chunkSizeBytes ? remaining : chunkSizeBytes;
    const chunkEnd = chunkStart + actualChunkLen - 1n;

    const sliceGlobalStart = startByte > chunkStart ? startByte : chunkStart;
    const sliceGlobalEnd = endByte < chunkEnd ? endByte : chunkEnd;

    const localStart = sliceGlobalStart - chunkStart;
    const localEnd = sliceGlobalEnd - chunkStart;

    slices.push({
      chunkIndex: idx,
      chunkLocalStart: localStart,
      chunkLocalEnd: localEnd,
      lengthBytes: localEnd - localStart + 1n,
    });
  }

  return slices;
}

export function buildChunkObjectKey(
  userId: string,
  fileId: string,
  versionNumber: number,
  chunkIndex: number,
  nonce: string,
): string {
  const padded = String(chunkIndex).padStart(6, '0');
  return `chunks/${userId}/${fileId}/v${versionNumber}/${padded}-${nonce}`;
}
