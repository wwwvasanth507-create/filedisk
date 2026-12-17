import { ChunkLocationDto, FileManifestDto } from '@clouddisk/shared-types';

export function buildFileManifest(params: {
  fileId: string;
  versionNumber: number;
  fileName: string;
  totalSizeBytes: bigint;
  chunkSizeBytes: bigint;
  checksumSha256: string | null;
  isE2ee: boolean;
  chunks: ChunkLocationDto[];
}): FileManifestDto {
  const sortedChunks = [...params.chunks].sort((a, b) => a.chunkIndex - b.chunkIndex);
  return {
    manifestVersion: 1,
    fileId: params.fileId,
    versionNumber: params.versionNumber,
    fileName: params.fileName,
    totalSizeBytes: params.totalSizeBytes.toString(),
    chunkSizeBytes: params.chunkSizeBytes.toString(),
    checksumSha256: params.checksumSha256,
    isE2ee: params.isE2ee,
    chunks: sortedChunks,
  };
}

export function validateFileManifest(manifest: FileManifestDto): { valid: boolean; errors: string[] } {
  const errors: string[] = [];
  if (manifest.manifestVersion !== 1) {
    errors.push(`Unsupported manifestVersion: ${manifest.manifestVersion}`);
  }
  const totalSize = BigInt(manifest.totalSizeBytes);
  let sumSize = 0n;
  for (let i = 0; i < manifest.chunks.length; i++) {
    const c = manifest.chunks[i];
    if (c.chunkIndex !== i) {
      errors.push(`Missing or out-of-order chunkIndex: expected ${i}, got ${c.chunkIndex}`);
    }
    if (c.status !== 'uploaded') {
      errors.push(`Chunk ${c.chunkIndex} is not uploaded (status=${c.status})`);
    }
    sumSize += BigInt(c.sizeBytes);
  }
  if (sumSize !== totalSize) {
    errors.push(`Manifest chunk sum ${sumSize} does not match totalSizeBytes ${totalSize}`);
  }
  return { valid: errors.length === 0, errors };
}
