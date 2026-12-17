import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { AllocationPolicy, BucketStatus } from '@clouddisk/shared-types';
import {
  AllocatableBucket,
  selectBucketForChunk,
} from '@clouddisk/storage-engine';
import { buildChunkObjectKey } from '@clouddisk/chunk-protocol';
import { randomTokenHex } from '@clouddisk/crypto';
import { PrismaService } from '../../infrastructure/database/prisma.service';
import { StorageAccountsService } from '../storage-accounts/storage-accounts.service';

interface LockedBucketRow {
  id: string;
  r2_account_id: string;
  bucket_name: string;
  capacity_bytes: bigint;
  used_bytes: bigint;
  reserved_bytes: bigint;
  priority: number;
  enabled: boolean;
  status: string;
  created_at: Date;
}

@Injectable()
export class StorageAllocatorService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly accountsService: StorageAccountsService,
  ) {}

  /**
   * Atomically selects a bucket per user's allocation policy using row-level locking
   * (`SELECT ... FOR UPDATE`), creates a time-bounded StorageReservation, and returns
   * a short-lived presigned PUT URL so bytes flow directly from client -> R2.
   */
  async allocateAndReserveChunk(params: {
    userId: string;
    jobId: string;
    fileId: string;
    versionNumber: number;
    chunkIndex: number;
    sizeBytes: bigint;
  }) {
    const ttlSeconds = Number(process.env.RESERVATION_TTL_SECONDS ?? 900);
    const expiresAt = new Date(Date.now() + ttlSeconds * 1000);

    const allocation = await this.prisma.$transaction(
      async (tx) => {
        const user = await tx.user.findUniqueOrThrow({
          where: { id: params.userId },
          select: { allocationPolicy: true, roundRobinCursor: true },
        });

        // Release any prior active reservation for this exact (jobId, chunkIndex) on retry
        const existingReservations = await tx.storageReservation.findMany({
          where: {
            jobId: params.jobId,
            chunkIndex: params.chunkIndex,
            status: 'active',
          },
        });
        for (const oldRes of existingReservations) {
          await tx.storageReservation.update({
            where: { id: oldRes.id },
            data: { status: 'released' },
          });
          await tx.bucket.update({
            where: { id: oldRes.bucketId },
            data: { reservedBytes: { decrement: oldRes.reservedBytes } },
          });
        }

        // Lock all buckets belonging to this user's active R2 accounts in deterministic ID order
        const rows = await tx.$queryRaw<LockedBucketRow[]>`
          SELECT b.id, b.r2_account_id, b.bucket_name, b.capacity_bytes, b.used_bytes,
                 b.reserved_bytes, b.priority, b.enabled, b.status, b.created_at
          FROM buckets b
          INNER JOIN r2_accounts a ON a.id = b.r2_account_id
          WHERE a.user_id = ${params.userId}::uuid
            AND a.status = 'active'
          ORDER BY b.id ASC
          FOR UPDATE OF b
        `;

        const allocatable: AllocatableBucket[] = rows.map((r) => ({
          id: r.id,
          bucketName: r.bucket_name,
          capacityBytes: BigInt(r.capacity_bytes),
          usedBytes: BigInt(r.used_bytes),
          reservedBytes: BigInt(r.reserved_bytes),
          priority: Number(r.priority),
          enabled: Boolean(r.enabled),
          status: r.status as BucketStatus,
          createdAt: new Date(r.created_at),
        }));

        const policy = user.allocationPolicy as AllocationPolicy;
        const selected = selectBucketForChunk(
          allocatable,
          params.sizeBytes,
          policy,
          user.roundRobinCursor,
        );

        if (!selected) {
          throw new ConflictException(
            'Insufficient available storage across enabled active buckets for this chunk',
          );
        }

        if (policy === 'round_robin' && selected.nextCursor !== user.roundRobinCursor) {
          await tx.user.update({
            where: { id: params.userId },
            data: { roundRobinCursor: selected.nextCursor },
          });
        }

        const chosenRow = rows.find((r) => r.id === selected.bucket.id)!;
        const objectKey = buildChunkObjectKey(
          params.userId,
          params.fileId,
          params.versionNumber,
          params.chunkIndex,
          randomTokenHex(8),
        );

        // Increment reserved_bytes atomically
        await tx.bucket.update({
          where: { id: selected.bucket.id },
          data: {
            reservedBytes: { increment: params.sizeBytes },
          },
        });

        const reservation = await tx.storageReservation.create({
          data: {
            bucketId: selected.bucket.id,
            jobId: params.jobId,
            chunkIndex: params.chunkIndex,
            reservedBytes: params.sizeBytes,
            status: 'active',
            expiresAt,
          },
        });

        await tx.uploadPart.upsert({
          where: {
            jobId_chunkIndex: {
              jobId: params.jobId,
              chunkIndex: params.chunkIndex,
            },
          },
          create: {
            jobId: params.jobId,
            chunkIndex: params.chunkIndex,
            bucketId: selected.bucket.id,
            objectKey,
            sizeBytes: params.sizeBytes,
            status: 'reserved',
          },
          update: {
            bucketId: selected.bucket.id,
            objectKey,
            sizeBytes: params.sizeBytes,
            status: 'reserved',
          },
        });

        return {
          reservationId: reservation.id,
          bucketId: selected.bucket.id,
          r2AccountId: chosenRow.r2_account_id,
          bucketName: chosenRow.bucket_name,
          objectKey,
        };
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted },
    );

    const adapter = await this.accountsService.getAdapterForAccount(allocation.r2AccountId);
    const presignedTtl = Number(process.env.PRESIGNED_URL_TTL_SECONDS ?? 900);
    const uploadUrl = await adapter.createPresignedUploadUrl(
      allocation.bucketName,
      allocation.objectKey,
      Number(params.sizeBytes),
      presignedTtl,
    );

    return {
      reservationId: allocation.reservationId,
      bucketId: allocation.bucketId,
      objectKey: allocation.objectKey,
      uploadUrl,
      expiresAt,
    };
  }

  /**
   * Verifies chunk existence/size on R2, commits reservation -> usedBytes, and records FileChunk.
   */
  async commitChunkAllocation(params: {
    userId: string;
    jobId: string;
    fileId: string;
    versionNumber: number;
    chunkIndex: number;
    reservationId: string;
    checksumSha256: string;
    sizeBytes: bigint;
    offsetBytes: bigint;
  }) {
    const reservation = await this.prisma.storageReservation.findFirst({
      where: {
        id: params.reservationId,
        jobId: params.jobId,
        chunkIndex: params.chunkIndex,
      },
      include: { bucket: true },
    });
    if (!reservation) throw new NotFoundException('Storage reservation not found');
    if (reservation.status !== 'active') {
      throw new ConflictException(`Reservation is ${reservation.status}, cannot commit`);
    }

    const part = await this.prisma.uploadPart.findUnique({
      where: {
        jobId_chunkIndex: {
          jobId: params.jobId,
          chunkIndex: params.chunkIndex,
        },
      },
    });
    if (!part || !part.objectKey) {
      throw new BadRequestException('Upload part record missing');
    }

    // Verify object was actually uploaded to R2 with expected byte length
    const adapter = await this.accountsService.getAdapterForAccount(reservation.bucket.r2AccountId);
    const head = await adapter.headObject(reservation.bucket.bucketName, part.objectKey);
    if (!head.exists || BigInt(head.contentLength) !== params.sizeBytes) {
      throw new BadRequestException(
        `R2 verification failed: expected ${params.sizeBytes} bytes, found ${head.exists ? head.contentLength : 'missing'}`,
      );
    }

    return this.prisma.$transaction(async (tx) => {
      // Mark reservation committed and move reservedBytes -> usedBytes
      await tx.storageReservation.update({
        where: { id: reservation.id },
        data: { status: 'committed' },
      });

      await tx.bucket.update({
        where: { id: reservation.bucketId },
        data: {
          reservedBytes: { decrement: reservation.reservedBytes },
          usedBytes: { increment: params.sizeBytes },
        },
      });

      await tx.uploadPart.update({
        where: { id: part.id },
        data: { status: 'uploaded' },
      });

      await tx.fileChunk.upsert({
        where: {
          fileId_versionNumber_chunkIndex: {
            fileId: params.fileId,
            versionNumber: params.versionNumber,
            chunkIndex: params.chunkIndex,
          },
        },
        create: {
          fileId: params.fileId,
          versionNumber: params.versionNumber,
          bucketId: reservation.bucketId,
          chunkIndex: params.chunkIndex,
          objectKey: part.objectKey!,
          offsetBytes: params.offsetBytes,
          sizeBytes: params.sizeBytes,
          checksumSha256: params.checksumSha256,
          status: 'uploaded',
        },
        update: {
          bucketId: reservation.bucketId,
          objectKey: part.objectKey!,
          offsetBytes: params.offsetBytes,
          sizeBytes: params.sizeBytes,
          checksumSha256: params.checksumSha256,
          status: 'uploaded',
        },
      });

      const uploadedParts = await tx.uploadPart.findMany({
        where: { jobId: params.jobId, status: 'uploaded' },
      });
      const completedBytes = uploadedParts.reduce((acc, p) => acc + p.sizeBytes, 0n);

      await tx.uploadJob.update({
        where: { id: params.jobId },
        data: { completedBytes },
      });

      return completedBytes;
    });
  }

  /**
   * Fallback upload path when browser direct-to-R2 PUT is blocked by bucket CORS.
   */
  async proxyUploadChunkBytes(params: {
    jobId: string;
    chunkIndex: number;
    reservationId: string;
    bytes: Buffer;
  }) {
    const reservation = await this.prisma.storageReservation.findFirst({
      where: {
        id: params.reservationId,
        jobId: params.jobId,
        chunkIndex: params.chunkIndex,
        status: 'active',
      },
      include: { bucket: true },
    });
    if (!reservation) throw new NotFoundException('Active storage reservation not found');

    const part = await this.prisma.uploadPart.findUnique({
      where: {
        jobId_chunkIndex: {
          jobId: params.jobId,
          chunkIndex: params.chunkIndex,
        },
      },
    });
    if (!part || !part.objectKey) {
      throw new BadRequestException('Upload part record missing');
    }

    const adapter = await this.accountsService.getAdapterForAccount(reservation.bucket.r2AccountId);
    await adapter.putObject(reservation.bucket.bucketName, part.objectKey, params.bytes);
  }

  /**
   * Releases all active reservations for a cancelled or failed upload job.
   */
  async releaseJobReservations(jobId: string): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      const active = await tx.storageReservation.findMany({
        where: { jobId, status: 'active' },
      });
      for (const res of active) {
        await tx.bucket.update({
          where: { id: res.bucketId },
          data: { reservedBytes: { decrement: res.reservedBytes } },
        });
        await tx.storageReservation.update({
          where: { id: res.id },
          data: { status: 'released' },
        });
      }
    });
  }
}
