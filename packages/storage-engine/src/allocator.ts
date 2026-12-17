import { AllocationPolicy, BucketStatus } from '@clouddisk/shared-types';

export interface AllocatableBucket {
  id: string;
  bucketName: string;
  capacityBytes: bigint;
  usedBytes: bigint;
  reservedBytes: bigint;
  priority: number;
  enabled: boolean;
  status: BucketStatus;
  createdAt: Date;
}

export function getAvailableBytes(bucket: AllocatableBucket): bigint {
  const consumed = bucket.usedBytes + bucket.reservedBytes;
  return bucket.capacityBytes > consumed ? bucket.capacityBytes - consumed : 0n;
}

export function isOverCapacity(bucket: AllocatableBucket): boolean {
  return bucket.usedBytes + bucket.reservedBytes > bucket.capacityBytes;
}

export function isEligibleBucket(bucket: AllocatableBucket, requiredBytes: bigint): boolean {
  if (!bucket.enabled || bucket.status !== 'active') return false;
  return getAvailableBytes(bucket) >= requiredBytes;
}

/**
 * Pure deterministic bucket selection supporting all 5 CloudDisk allocation policies.
 * Caller executes this inside a PostgreSQL row-locked transaction (`SELECT ... FOR UPDATE`).
 */
export function selectBucketForChunk(
  buckets: AllocatableBucket[],
  requiredBytes: bigint,
  policy: AllocationPolicy,
  roundRobinCursor = 0,
): { bucket: AllocatableBucket; nextCursor: number } | null {
  const eligible = buckets.filter((b) => isEligibleBucket(b, requiredBytes));
  if (eligible.length === 0) return null;

  switch (policy) {
    case 'fill_first': {
      // Fill the first bucket (by priority ASC, then createdAt ASC) before spilling to the next
      const sorted = [...eligible].sort((a, b) => {
        if (a.priority !== b.priority) return a.priority - b.priority;
        return a.createdAt.getTime() - b.createdAt.getTime();
      });
      return { bucket: sorted[0], nextCursor: roundRobinCursor };
    }

    case 'best_fit': {
      // Smallest sufficient free space first
      const sorted = [...eligible].sort((a, b) => {
        const diff = getAvailableBytes(a) - getAvailableBytes(b);
        if (diff !== 0n) return diff < 0n ? -1 : 1;
        return a.priority - b.priority;
      });
      return { bucket: sorted[0], nextCursor: roundRobinCursor };
    }

    case 'round_robin': {
      const sorted = [...eligible].sort((a, b) => a.id.localeCompare(b.id));
      const idx = Math.abs(roundRobinCursor) % sorted.length;
      return { bucket: sorted[idx], nextCursor: (idx + 1) % sorted.length };
    }

    case 'priority': {
      // User-defined priority ASC, tie-break by highest available bytes
      const sorted = [...eligible].sort((a, b) => {
        if (a.priority !== b.priority) return a.priority - b.priority;
        const availDiff = getAvailableBytes(b) - getAvailableBytes(a);
        return availDiff < 0n ? -1 : availDiff > 0n ? 1 : 0;
      });
      return { bucket: sorted[0], nextCursor: roundRobinCursor };
    }

    case 'balanced': {
      // Lowest utilization ratio (used + reserved) / capacity
      const sorted = [...eligible].sort((a, b) => {
        // Cross-multiply to avoid floating point precision issues:
        // (consumedA / capA) < (consumedB / capB) <=> consumedA * capB < consumedB * capA
        const consumedA = a.usedBytes + a.reservedBytes;
        const consumedB = b.usedBytes + b.reservedBytes;
        const lhs = consumedA * b.capacityBytes;
        const rhs = consumedB * a.capacityBytes;
        if (lhs !== rhs) return lhs < rhs ? -1 : 1;
        return a.priority - b.priority;
      });
      return { bucket: sorted[0], nextCursor: roundRobinCursor };
    }
  }
}
