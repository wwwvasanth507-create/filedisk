import { describe, expect, it } from 'vitest';
import { GIB, MIB } from '@clouddisk/shared-types';
import {
  AllocatableBucket,
  getAvailableBytes,
  isOverCapacity,
  selectBucketForChunk,
} from './allocator';

const makeBucket = (
  id: string,
  capGiB: number,
  usedGiB: number,
  reservedGiB = 0,
  priority = 100,
  enabled = true,
  status: 'active' | 'read_only' | 'disconnected' = 'active',
  createdOffsetMs = 0,
): AllocatableBucket => ({
  id,
  bucketName: id,
  capacityBytes: BigInt(capGiB) * BigInt(GIB),
  usedBytes: BigInt(usedGiB) * BigInt(GIB),
  reservedBytes: BigInt(reservedGiB) * BigInt(GIB),
  priority,
  enabled,
  status,
  createdAt: new Date(1700000000000 + createdOffsetMs),
});

describe('storage-engine allocator', () => {
  const chunk256MiB = BigInt(256 * MIB);

  it('fill_first fills first bucket to 9GB then spills to next bucket', () => {
    const b1Full = makeBucket('r2-01', 9, 9, 0, 100, true, 'active', 1);
    const b2Avail = makeBucket('r2-02', 12, 8, 0, 100, true, 'active', 2);
    const b3Avail = makeBucket('r2-03', 20, 0, 0, 100, true, 'active', 3);

    const pick = selectBucketForChunk([b1Full, b2Avail, b3Avail], chunk256MiB, 'fill_first');
    expect(pick?.bucket.id).toBe('r2-02');
  });

  it('prevents over-allocation when 1GB remains and two 800MB chunks compete', () => {
    const b1 = makeBucket('r2-01', 1, 0, 0);
    const req800MB = 800n * BigInt(MIB);

    const first = selectBucketForChunk([b1], req800MB, 'fill_first');
    expect(first?.bucket.id).toBe('r2-01');

    // Simulate transactional reservation commit before second concurrent call
    b1.reservedBytes += req800MB;
    const second = selectBucketForChunk([b1], req800MB, 'fill_first');
    expect(second).toBeNull();
  });

  it('marks bucket over-capacity when limit is reduced below usedBytes without deleting data', () => {
    const b1 = makeBucket('r2-01', 5, 8, 0); // reduced from 9GB to 5GB while 8GB used
    expect(isOverCapacity(b1)).toBe(true);
    expect(getAvailableBytes(b1)).toBe(0n);
    expect(selectBucketForChunk([b1], chunk256MiB, 'fill_first')).toBeNull();
  });

  it('skips read_only, disconnected, and disabled buckets', () => {
    const b1 = makeBucket('r2-01', 20, 0, 0, 1, false, 'active');
    const b2 = makeBucket('r2-02', 20, 0, 0, 1, true, 'read_only');
    const b3 = makeBucket('r2-03', 20, 0, 0, 1, true, 'disconnected');
    const b4 = makeBucket('r2-04', 20, 0, 0, 10, true, 'active');

    const pick = selectBucketForChunk([b1, b2, b3, b4], chunk256MiB, 'priority');
    expect(pick?.bucket.id).toBe('r2-04');
  });

  it('supports best_fit, balanced, and round_robin policies', () => {
    const b1 = makeBucket('b1', 20, 10); // 10GB free (50% used)
    const b2 = makeBucket('b2', 10, 8);  // 2GB free (80% used)
    const b3 = makeBucket('b3', 50, 5);  // 45GB free (10% used)

    expect(selectBucketForChunk([b1, b2, b3], chunk256MiB, 'best_fit')?.bucket.id).toBe('b2');
    expect(selectBucketForChunk([b1, b2, b3], chunk256MiB, 'balanced')?.bucket.id).toBe('b3');

    const rr1 = selectBucketForChunk([b1, b2, b3], chunk256MiB, 'round_robin', 0);
    const rr2 = selectBucketForChunk([b1, b2, b3], chunk256MiB, 'round_robin', rr1!.nextCursor);
    expect(rr1?.bucket.id).toBe('b1');
    expect(rr2?.bucket.id).toBe('b2');
  });
});
