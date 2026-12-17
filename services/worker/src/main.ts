import 'dotenv/config';
import { PrismaClient } from '@prisma/client';
import { Queue, Worker } from 'bullmq';
import { decryptSecret, randomTokenHex } from '@clouddisk/crypto';
import { buildChunkObjectKey } from '@clouddisk/chunk-protocol';
import { AllocatableBucket, R2StorageAdapter, selectBucketForChunk } from '@clouddisk/storage-engine';
import { AllocationPolicy, BucketStatus } from '@clouddisk/shared-types';

const prisma = new PrismaClient();
const connection = {
  host: process.env.REDIS_HOST ?? '127.0.0.1',
  port: Number(process.env.REDIS_PORT ?? 6379),
};

const masterKey =
  process.env.CLOUDDISK_MASTER_KEY ??
  '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';

async function adapterForAccount(r2AccountId: string): Promise<R2StorageAdapter> {
  const acc = await prisma.r2Account.findUniqueOrThrow({ where: { id: r2AccountId } });
  const accessKeyId = decryptSecret(
    { ciphertextBase64: acc.encryptedAccessKey, ivBase64: acc.accessKeyIv, tagBase64: acc.accessKeyTag },
    masterKey,
  );
  const secretAccessKey = decryptSecret(
    { ciphertextBase64: acc.encryptedSecretKey, ivBase64: acc.secretKeyIv, tagBase64: acc.secretKeyTag },
    masterKey,
  );
  return new R2StorageAdapter({
    endpoint: acc.endpoint,
    accessKeyId,
    secretAccessKey,
    forcePathStyle: true,
  });
}

export async function reapExpiredReservations(): Promise<number> {
  const now = new Date();
  const expired = await prisma.storageReservation.findMany({
    where: { status: 'active', expiresAt: { lt: now } },
    take: 200,
  });

  let count = 0;
  for (const res of expired) {
    await prisma.$transaction(async (tx) => {
      const fresh = await tx.storageReservation.findUnique({ where: { id: res.id } });
      if (!fresh || fresh.status !== 'active') return;

      await tx.storageReservation.update({
        where: { id: fresh.id },
        data: { status: 'expired' },
      });

      const bucket = await tx.bucket.findUnique({ where: { id: fresh.bucketId } });
      if (bucket) {
        const nextReserved =
          bucket.reservedBytes > fresh.reservedBytes ? bucket.reservedBytes - fresh.reservedBytes : 0n;
        await tx.bucket.update({
          where: { id: bucket.id },
          data: { reservedBytes: nextReserved },
        });
      }
      count++;
    });
  }
  return count;
}

export async function migrateBucketChunks(
  userId: string,
  sourceBucketId: string,
  preferredTargetBucketId?: string | null,
): Promise<{ migratedCount: number }> {
  const sourceBucket = await prisma.bucket.findUniqueOrThrow({ where: { id: sourceBucketId } });
  const sourceAdapter = await adapterForAccount(sourceBucket.r2AccountId);

  const chunks = await prisma.fileChunk.findMany({
    where: { bucketId: sourceBucketId, status: 'uploaded' },
    include: { file: true },
    orderBy: { createdAt: 'asc' },
  });

  let migratedCount = 0;
  for (const chunk of chunks) {
    const candidates = await prisma.bucket.findMany({
      where: {
        id: preferredTargetBucketId ? preferredTargetBucketId : { not: sourceBucketId },
        enabled: true,
        status: 'active',
        r2Account: { userId, status: 'active' },
      },
    });

    const allocatable: AllocatableBucket[] = candidates.map((b) => ({
      id: b.id,
      bucketName: b.bucketName,
      capacityBytes: b.capacityBytes,
      usedBytes: b.usedBytes,
      reservedBytes: b.reservedBytes,
      priority: b.priority,
      enabled: b.enabled,
      status: b.status as BucketStatus,
      createdAt: b.createdAt,
    }));

    const pick = selectBucketForChunk(allocatable, chunk.sizeBytes, 'fill_first' as AllocationPolicy);
    if (!pick) {
      throw new Error(`Insufficient space across other buckets to migrate chunk ${chunk.id}`);
    }

    const targetBucket = candidates.find((c) => c.id === pick.bucket.id)!;
    const targetAdapter = await adapterForAccount(targetBucket.r2AccountId);
    const newKey = buildChunkObjectKey(
      userId,
      chunk.fileId,
      chunk.versionNumber,
      chunk.chunkIndex,
      randomTokenHex(8),
    );

    const bytes = await sourceAdapter.getObjectRange(sourceBucket.bucketName, chunk.objectKey);
    await targetAdapter.putObject(targetBucket.bucketName, newKey, bytes);

    await prisma.$transaction(async (tx) => {
      await tx.fileChunk.update({
        where: { id: chunk.id },
        data: { bucketId: targetBucket.id, objectKey: newKey },
      });
      await tx.bucket.update({
        where: { id: targetBucket.id },
        data: { usedBytes: { increment: chunk.sizeBytes } },
      });
      await tx.bucket.update({
        where: { id: sourceBucket.id },
        data: { usedBytes: { decrement: chunk.sizeBytes } },
      });
    });

    await sourceAdapter.deleteObject(sourceBucket.bucketName, chunk.objectKey).catch(() => undefined);
    migratedCount++;
  }

  return { migratedCount };
}

async function main() {
  await prisma.$connect();
  const queue = new Queue('storage-jobs', { connection });

  await queue.upsertJobScheduler(
    'reap-expired-reservations',
    { every: 60_000 },
    { name: 'reap-expired-reservations', data: {} },
  );

  const worker = new Worker(
    'storage-jobs',
    async (job) => {
      if (job.name === 'reap-expired-reservations') {
        const released = await reapExpiredReservations();
        if (released > 0) console.log(`Reaped ${released} expired storage reservations`);
        return { released };
      }
      if (job.name === 'migrate-bucket') {
        const { userId, sourceBucketId, targetBucketId } = job.data as {
          userId: string;
          sourceBucketId: string;
          targetBucketId?: string | null;
        };
        return migrateBucketChunks(userId, sourceBucketId, targetBucketId);
      }
      return null;
    },
    { connection },
  );

  worker.on('failed', (job, err) => {
    console.error(`Worker job ${job?.name} failed:`, err);
  });

  console.log('CloudDisk BullMQ worker started');
}

if (require.main === module) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
