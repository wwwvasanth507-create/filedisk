import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { InjectQueue } from '@nestjs/bullmq';
import { Queue } from 'bullmq';
import {
  BucketDto,
  BucketStatus,
  DEFAULT_BUCKET_CAPACITY_BYTES,
  StorageSummaryDto,
} from '@clouddisk/shared-types';
import { PrismaService } from '../../infrastructure/database/prisma.service';
import { StorageAccountsService } from '../storage-accounts/storage-accounts.service';
import { SyncService } from '../synchronization/sync.service';

@Injectable()
export class BucketsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly accountsService: StorageAccountsService,
    private readonly syncService: SyncService,
    @InjectQueue('storage-jobs') private readonly storageQueue: Queue,
  ) {}

  private toDto(b: {
    id: string;
    r2AccountId: string;
    bucketName: string;
    capacityBytes: bigint;
    usedBytes: bigint;
    reservedBytes: bigint;
    priority: number;
    enabled: boolean;
    status: string;
    createdAt: Date;
    r2Account?: { name: string };
  }): BucketDto {
    const consumed = b.usedBytes + b.reservedBytes;
    const available = b.capacityBytes > consumed ? b.capacityBytes - consumed : 0n;
    return {
      id: b.id,
      r2AccountId: b.r2AccountId,
      accountName: b.r2Account?.name,
      bucketName: b.bucketName,
      capacityBytes: b.capacityBytes.toString(),
      usedBytes: b.usedBytes.toString(),
      reservedBytes: b.reservedBytes.toString(),
      availableBytes: available.toString(),
      overCapacity: consumed > b.capacityBytes,
      priority: b.priority,
      enabled: b.enabled,
      status: b.status as BucketStatus,
      createdAt: b.createdAt.toISOString(),
    };
  }

  async register(
    userId: string,
    input: {
      r2AccountId: string;
      bucketName: string;
      capacityBytes?: bigint;
      priority?: number;
      enabled?: boolean;
    },
  ): Promise<BucketDto> {
    const account = await this.prisma.r2Account.findFirst({
      where: { id: input.r2AccountId, userId },
    });
    if (!account) throw new NotFoundException('R2 account not found');

    const adapter = await this.accountsService.getAdapterForAccount(account.id);
    try {
      await adapter.ensureBucketExists(input.bucketName);
    } catch {
      // Bucket may already exist without CreateBucket permission; proceed if registered manually
    }
    await adapter.ensureBucketCors(input.bucketName, [
      'http://localhost:5173',
      'http://127.0.0.1:5173',
      'http://localhost:1420',
      'tauri://localhost',
    ]);

    const existing = await this.prisma.bucket.findUnique({
      where: {
        r2AccountId_bucketName: {
          r2AccountId: input.r2AccountId,
          bucketName: input.bucketName,
        },
      },
    });
    if (existing) throw new ConflictException('Bucket is already registered for this account');

    const bucket = await this.prisma.bucket.create({
      data: {
        r2AccountId: input.r2AccountId,
        bucketName: input.bucketName,
        capacityBytes: input.capacityBytes ?? BigInt(DEFAULT_BUCKET_CAPACITY_BYTES),
        priority: input.priority ?? 100,
        enabled: input.enabled ?? true,
      },
      include: { r2Account: { select: { name: true } } },
    });

    await this.prisma.auditLog.create({
      data: {
        userId,
        action: 'storage.bucket.register',
        resourceType: 'bucket',
        resourceId: bucket.id,
        metadata: {
          bucketName: bucket.bucketName,
          capacityBytes: bucket.capacityBytes.toString(),
        },
      },
    });
    await this.syncService.emitEvent(userId, null, null, 'bucket.updated', { bucketId: bucket.id });
    return this.toDto(bucket);
  }

  async list(userId: string): Promise<BucketDto[]> {
    const buckets = await this.prisma.bucket.findMany({
      where: { r2Account: { userId } },
      include: { r2Account: { select: { name: true } } },
      orderBy: [{ priority: 'asc' }, { createdAt: 'asc' }],
    });
    return buckets.map((b) => this.toDto(b));
  }

  async update(
    userId: string,
    id: string,
    input: {
      capacityBytes?: bigint;
      priority?: number;
      enabled?: boolean;
      status?: BucketStatus;
    },
  ): Promise<BucketDto> {
    const bucket = await this.prisma.bucket.findFirst({
      where: { id, r2Account: { userId } },
    });
    if (!bucket) throw new NotFoundException('Bucket not found');

    const data: Record<string, unknown> = {};
    // Note: capacity increase does not move data; capacity decrease never deletes existing data.
    if (input.capacityBytes !== undefined) {
      if (input.capacityBytes <= 0n) throw new BadRequestException('capacityBytes must be > 0');
      data.capacityBytes = input.capacityBytes;
    }
    if (input.priority !== undefined) data.priority = input.priority;
    if (input.enabled !== undefined) data.enabled = input.enabled;
    if (input.status !== undefined) data.status = input.status;

    const updated = await this.prisma.bucket.update({
      where: { id },
      data,
      include: { r2Account: { select: { name: true } } },
    });

    await this.prisma.auditLog.create({
      data: {
        userId,
        action: 'storage.bucket.update',
        resourceType: 'bucket',
        resourceId: id,
        metadata: {
          capacityBytes: updated.capacityBytes.toString(),
          priority: updated.priority,
          enabled: updated.enabled,
          status: updated.status,
        },
      },
    });
    await this.syncService.emitEvent(userId, null, null, 'bucket.updated', { bucketId: id });
    return this.toDto(updated);
  }

  async removeSafely(userId: string, id: string): Promise<void> {
    const bucket = await this.prisma.bucket.findFirst({
      where: { id, r2Account: { userId } },
      include: { _count: { select: { chunks: true } } },
    });
    if (!bucket) throw new NotFoundException('Bucket not found');

    if (bucket._count.chunks > 0) {
      throw new ConflictException(
        'Bucket still contains active file chunks. Migrate data via POST /storage/buckets/:id/migrate before deleting.',
      );
    }
    await this.prisma.bucket.delete({ where: { id } });
    await this.syncService.emitEvent(userId, null, null, 'bucket.updated', {
      bucketId: id,
      deleted: true,
    });
  }

  async triggerMigration(userId: string, sourceBucketId: string, targetBucketId?: string) {
    const source = await this.prisma.bucket.findFirst({
      where: { id: sourceBucketId, r2Account: { userId } },
    });
    if (!source) throw new NotFoundException('Source bucket not found');

    // Mark source read-only during migration so no new chunks land here
    await this.prisma.bucket.update({
      where: { id: sourceBucketId },
      data: { status: 'read_only', enabled: false },
    });

    const job = await this.storageQueue.add('migrate-bucket', {
      userId,
      sourceBucketId,
      targetBucketId: targetBucketId ?? null,
    });

    return { jobId: String(job.id), status: 'queued' };
  }

  async getSummary(userId: string): Promise<StorageSummaryDto> {
    const [buckets, accountCount, fileCount] = await Promise.all([
      this.prisma.bucket.findMany({ where: { r2Account: { userId } } }),
      this.prisma.r2Account.count({ where: { userId, status: 'active' } }),
      this.prisma.fileNode.count({ where: { userId, fileType: 'file', status: 'active' } }),
    ]);

    let totalCapacity = 0n;
    let totalUsed = 0n;
    let totalReserved = 0n;
    let totalAvailable = 0n;
    let activeCount = 0;

    for (const b of buckets) {
      totalCapacity += b.capacityBytes;
      totalUsed += b.usedBytes;
      totalReserved += b.reservedBytes;
      if (b.enabled && b.status === 'active') {
        activeCount++;
        const consumed = b.usedBytes + b.reservedBytes;
        if (b.capacityBytes > consumed) {
          totalAvailable += b.capacityBytes - consumed;
        }
      }
    }

    return {
      totalCapacityBytes: totalCapacity.toString(),
      totalUsedBytes: totalUsed.toString(),
      totalReservedBytes: totalReserved.toString(),
      totalAvailableBytes: totalAvailable.toString(),
      bucketCount: buckets.length,
      activeBucketCount: activeCount,
      accountCount,
      fileCount,
    };
  }
}
