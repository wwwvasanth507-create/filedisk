import { describe, expect, it } from 'vitest';
import {
  calculateChunkCount,
  mapByteRangeToChunks,
  planFileChunks,
} from './index';

describe('chunk-protocol', () => {
  const CHUNK_256_MIB = 256n * 1024n * 1024n;

  it('splits a 25 GiB file into 100 chunks of 256 MiB', () => {
    const size25GiB = 25n * 1024n * 1024n * 1024n;
    expect(calculateChunkCount(size25GiB, CHUNK_256_MIB)).toBe(100);
  });

  it('maps byte range near the end of a 100 GiB file to only the target chunks', () => {
    const size100GiB = 100n * 1024n * 1024n * 1024n;
    const start = size100GiB - 1024n * 1024n * 10n; // last 10 MiB
    const end = size100GiB - 1n;
    const slices = mapByteRangeToChunks(size100GiB, CHUNK_256_MIB, start, end);
    expect(slices).toHaveLength(1);
    expect(slices[0].chunkIndex).toBe(399);
    expect(slices[0].lengthBytes).toBe(1024n * 1024n * 10n);
  });

  it('splits cross-boundary byte ranges cleanly across adjacent chunks', () => {
    const total = 1000n;
    const chunkSize = 400n;
    const slices = mapByteRangeToChunks(total, chunkSize, 350n, 850n);
    expect(slices).toEqual([
      { chunkIndex: 0, chunkLocalStart: 350n, chunkLocalEnd: 399n, lengthBytes: 50n },
      { chunkIndex: 1, chunkLocalStart: 0n, chunkLocalEnd: 399n, lengthBytes: 400n },
      { chunkIndex: 2, chunkLocalStart: 0n, chunkLocalEnd: 50n, lengthBytes: 51n },
    ]);
  });

  it('plans last chunk with remainder bytes', () => {
    const descriptors = planFileChunks(1000n, 400n);
    expect(descriptors.map((d) => d.sizeBytes)).toEqual([400n, 400n, 200n]);
  });
});
