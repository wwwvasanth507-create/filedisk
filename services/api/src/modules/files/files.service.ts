import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { mapByteRangeToChunks } from '@clouddisk/chunk-protocol';
import { buildFileManifest } from '@clouddisk/file-manifest';
import { randomTokenHex } from '@clouddisk/crypto';
import {
  ChunkStatus,
  DownloadSessionDto,
  FileManifestDto,
  FileNodeDto,
  FileStatus,
  FileType,
} from '@clouddisk/shared-types';
import { PrismaService } from '../../infrastructure/database/prisma.service';
import { StorageAccountsService } from '../storage-accounts/storage-accounts.service';
import { SyncService } from '../synchronization/sync.service';

@Injectable()
export class FilesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly accountsService: StorageAccountsService,
    private readonly syncService: SyncService,
  ) {}

  toDto(f: {
    id: string;
    parentId: string | null;
    name: string;
    mimeType: string | null;
    sizeBytes: bigint;
    checksumSha256: string | null;
    fileType: string;
    status: string;
    currentVersion: number;
    etag: string;
    isE2ee: boolean;
    createdAt: Date;
    updatedAt: Date;
    deletedAt: Date | null;
  }): FileNodeDto {
    return {
      id: f.id,
      parentId: f.parentId,
      name: f.name,
      mimeType: f.mimeType,
      sizeBytes: f.sizeBytes.toString(),
      checksumSha256: f.checksumSha256,
      fileType: f.fileType as FileType,
      status: f.status as FileStatus,
      currentVersion: f.currentVersion,
      etag: f.etag,
      isE2ee: f.isE2ee,
      createdAt: f.createdAt.toISOString(),
      updatedAt: f.updatedAt.toISOString(),
      deletedAt: f.deletedAt?.toISOString() ?? null,
    };
  }

  async list(
    userId: string,
    parentId?: string | null,
    includeDeleted = false,
    search?: string,
  ): Promise<FileNodeDto[]> {
    const where: Record<string, unknown> = {
      userId,
      status: includeDeleted ? { in: ['active', 'deleted'] } : 'active',
    };
    if (search && search.trim().length > 0) {
      where.name = { contains: search.trim(), mode: 'insensitive' };
    } else if (parentId !== undefined) {
      where.parentId = parentId;
    } else {
      where.parentId = null;
    }

    const nodes = await this.prisma.fileNode.findMany({
      where,
      orderBy: [{ fileType: 'desc' }, { name: 'asc' }],
    });
    return nodes.map((n) => this.toDto(n));
  }

  async createFolder(
    userId: string,
    deviceId: string,
    name: string,
    parentId?: string | null,
  ): Promise<FileNodeDto> {
    if (parentId) {
      const parent = await this.prisma.fileNode.findFirst({
        where: { id: parentId, userId, fileType: 'folder', status: 'active' },
      });
      if (!parent) throw new NotFoundException('Parent folder not found');
    }

    const folder = await this.prisma.fileNode.create({
      data: {
        userId,
        parentId: parentId ?? null,
        name,
        fileType: 'folder',
        status: 'active',
        sizeBytes: 0n,
      },
    });
    await this.syncService.emitEvent(userId, folder.id, deviceId, 'file.created', {
      name: folder.name,
      fileType: 'folder',
    });
    return this.toDto(folder);
  }

  async update(
    userId: string,
    deviceId: string,
    id: string,
    input: { name?: string; parentId?: string | null; expectedEtag?: string },
  ): Promise<FileNodeDto> {
    const existing = await this.prisma.fileNode.findFirst({
      where: { id, userId, status: { not: 'deleted' } },
    });
    if (!existing) throw new NotFoundException('File or folder not found');

    if (input.expectedEtag && existing.etag !== input.expectedEtag) {
      throw new ConflictException({
        message: 'Optimistic concurrency ETag mismatch',
        currentEtag: existing.etag,
      });
    }

    if (input.parentId) {
      if (input.parentId === id) {
        throw new BadRequestException('Cannot move a folder into itself');
      }
      const targetParent = await this.prisma.fileNode.findFirst({
        where: { id: input.parentId, userId, fileType: 'folder', status: 'active' },
      });
      if (!targetParent) throw new NotFoundException('Target parent folder not found');
    }

    const updated = await this.prisma.fileNode.update({
      where: { id },
      data: {
        name: input.name ?? existing.name,
        parentId: input.parentId !== undefined ? input.parentId : existing.parentId,
        etag: crypto.randomUUID(),
      },
    });

    const eventType =
      input.parentId !== undefined && input.parentId !== existing.parentId
        ? 'file.moved'
        : 'file.renamed';
    await this.syncService.emitEvent(userId, updated.id, deviceId, eventType, {
      name: updated.name,
      parentId: updated.parentId,
    });
    return this.toDto(updated);
  }

  private async collectSubtreeIds(userId: string, rootId: string): Promise<string[]> {
    const allNodes = await this.prisma.fileNode.findMany({
      where: { userId },
      select: { id: true, parentId: true },
    });
    const byParent = new Map<string, string[]>();
    for (const n of allNodes) {
      if (n.parentId) {
        const list = byParent.get(n.parentId) ?? [];
        list.push(n.id);
        byParent.set(n.parentId, list);
      }
    }
    const collected: string[] = [];
    const queue = [rootId];
    while (queue.length > 0) {
      const curr = queue.shift()!;
      collected.push(curr);
      for (const child of byParent.get(curr) ?? []) {
        queue.push(child);
      }
    }
    return collected;
  }

  async softDelete(userId: string, deviceId: string, id: string, softOnly = false): Promise<void> {
    const existing = await this.prisma.fileNode.findFirst({ where: { id, userId } });
    if (!existing) throw new NotFoundException('File not found');

    if (softOnly) {
      await this.prisma.fileNode.update({
        where: { id },
        data: { status: 'deleted', deletedAt: new Date(), etag: crypto.randomUUID() },
      });
      await this.syncService.emitEvent(userId, id, deviceId, 'file.deleted', {
        name: existing.name,
      });
      return;
    }

    // Permanent delete: remove R2 chunk objects, release reservations, free bucket space
    const targetIds = await this.collectSubtreeIds(userId, id);

    const chunks = await this.prisma.fileChunk.findMany({
      where: { fileId: { in: targetIds } },
      include: { bucket: true },
    });

    const adapterCache = new Map<
      string,
      Awaited<ReturnType<StorageAccountsService['getAdapterForAccount']>>
    >();
    const freedByBucket = new Map<string, bigint>();

    for (const chunk of chunks) {
      try {
        let adapter = adapterCache.get(chunk.bucket.r2AccountId);
        if (!adapter) {
          adapter = await this.accountsService.getAdapterForAccount(chunk.bucket.r2AccountId);
          adapterCache.set(chunk.bucket.r2AccountId, adapter);
        }
        await adapter.deleteObject(chunk.bucket.bucketName, chunk.objectKey);
      } catch {
        // Proceed even if object was already missing in R2
      }
      if (chunk.status === 'uploaded') {
        freedByBucket.set(
          chunk.bucketId,
          (freedByBucket.get(chunk.bucketId) ?? 0n) + chunk.sizeBytes,
        );
      }
    }

    // Also delete any partially uploaded R2 objects from in-progress UploadParts
    const jobs = await this.prisma.uploadJob.findMany({
      where: { fileId: { in: targetIds } },
      include: { parts: { include: { bucket: true } }, reservations: true },
    });
    for (const job of jobs) {
      for (const part of job.parts) {
        if (part.bucket && part.objectKey && part.status !== 'uploaded') {
          try {
            let adapter = adapterCache.get(part.bucket.r2AccountId);
            if (!adapter) {
              adapter = await this.accountsService.getAdapterForAccount(part.bucket.r2AccountId);
              adapterCache.set(part.bucket.r2AccountId, adapter);
            }
            await adapter.deleteObject(part.bucket.bucketName, part.objectKey);
          } catch {
            // ignore missing partial objects
          }
        }
      }
    }

    await this.prisma.$transaction(async (tx) => {
      // Release any active storage reservations on these jobs
      const jobIds = jobs.map((j) => j.id);
      if (jobIds.length > 0) {
        const activeRes = await tx.storageReservation.findMany({
          where: { jobId: { in: jobIds }, status: 'active' },
        });
        for (const r of activeRes) {
          const b = await tx.bucket.findUnique({ where: { id: r.bucketId } });
          if (b) {
            const nextRes = b.reservedBytes > r.reservedBytes ? b.reservedBytes - r.reservedBytes : 0n;
            await tx.bucket.update({ where: { id: b.id }, data: { reservedBytes: nextRes } });
          }
        }
      }

      // Decrement used_bytes on every affected bucket safely
      for (const [bucketId, freed] of freedByBucket.entries()) {
        const b = await tx.bucket.findUnique({ where: { id: bucketId } });
        if (b) {
          const nextUsed = b.usedBytes > freed ? b.usedBytes - freed : 0n;
          await tx.bucket.update({ where: { id: bucketId }, data: { usedBytes: nextUsed } });
        }
      }

      // Remove file records (cascades chunks, versions, jobs, reservations, locks, shares)
      await tx.fileNode.deleteMany({
        where: { id: { in: targetIds }, userId },
      });
    });

    await this.prisma.auditLog.create({
      data: {
        userId,
        deviceId,
        action: 'file.delete.purge',
        resourceType: existing.fileType,
        resourceId: id,
        metadata: {
          name: existing.name,
          deletedChunks: chunks.length,
        },
      },
    });

    await this.syncService.emitEvent(userId, null, deviceId, 'file.deleted', {
      fileId: id,
      name: existing.name,
      purged: true,
    });
  }

  async restore(userId: string, deviceId: string, id: string): Promise<FileNodeDto> {
    const existing = await this.prisma.fileNode.findFirst({
      where: { id, userId, status: 'deleted' },
    });
    if (!existing) throw new NotFoundException('Deleted file not found');
    const restored = await this.prisma.fileNode.update({
      where: { id },
      data: { status: 'active', deletedAt: null, etag: crypto.randomUUID() },
    });
    await this.syncService.emitEvent(userId, id, deviceId, 'file.restored', {
      name: restored.name,
    });
    return this.toDto(restored);
  }

  async getMetadata(
    userId: string,
    id: string,
  ): Promise<{ file: FileNodeDto; manifest: FileManifestDto }> {
    const file = await this.prisma.fileNode.findFirst({
      where: { id, userId },
    });
    if (!file) throw new NotFoundException('File not found');

    const chunks = await this.prisma.fileChunk.findMany({
      where: { fileId: file.id, versionNumber: file.currentVersion },
      include: { bucket: true },
      orderBy: { chunkIndex: 'asc' },
    });

    const version = await this.prisma.fileVersion.findUnique({
      where: {
        fileId_versionNumber: {
          fileId: file.id,
          versionNumber: file.currentVersion,
        },
      },
    });

    const chunkSize =
      chunks.length > 0
        ? chunks[0].sizeBytes
        : BigInt(process.env.DEFAULT_CHUNK_SIZE_BYTES ?? 268435456);

    const manifest =
      (version?.manifestJson as unknown as FileManifestDto) ??
      buildFileManifest({
        fileId: file.id,
        versionNumber: file.currentVersion,
        fileName: file.name,
        totalSizeBytes: file.sizeBytes,
        chunkSizeBytes: chunkSize,
        checksumSha256: file.checksumSha256,
        isE2ee: file.isE2ee,
        chunks: chunks.map((c) => ({
          chunkIndex: c.chunkIndex,
          bucketId: c.bucketId,
          bucketName: c.bucket.bucketName,
          objectKey: c.objectKey,
          offsetBytes: c.offsetBytes.toString(),
          sizeBytes: c.sizeBytes.toString(),
          checksumSha256: c.checksumSha256,
          status: c.status as ChunkStatus,
        })),
      });

    return { file: this.toDto(file), manifest };
  }

  async createDownloadSession(userId: string, id: string): Promise<DownloadSessionDto> {
    const { file, manifest } = await this.getMetadata(userId, id);
    if (file.fileType !== 'file') {
      throw new BadRequestException('Cannot download a folder directly');
    }

    const dbChunks = await this.prisma.fileChunk.findMany({
      where: { fileId: file.id, versionNumber: file.currentVersion, status: 'uploaded' },
      include: { bucket: true },
      orderBy: { chunkIndex: 'asc' },
    });

    const ttlSeconds = Number(process.env.PRESIGNED_URL_TTL_SECONDS ?? 900);
    const expiresAt = new Date(Date.now() + ttlSeconds * 1000).toISOString();

    const adapterCache = new Map<string, Awaited<ReturnType<StorageAccountsService['getAdapterForAccount']>>>();
    const chunks = [];

    for (const c of dbChunks) {
      let adapter = adapterCache.get(c.bucket.r2AccountId);
      if (!adapter) {
        adapter = await this.accountsService.getAdapterForAccount(c.bucket.r2AccountId);
        adapterCache.set(c.bucket.r2AccountId, adapter);
      }
      const downloadUrl = await adapter.createPresignedDownloadUrl(
        c.bucket.bucketName,
        c.objectKey,
        ttlSeconds,
      );
      chunks.push({
        chunkIndex: c.chunkIndex,
        bucketId: c.bucketId,
        objectKey: c.objectKey,
        offsetBytes: c.offsetBytes.toString(),
        sizeBytes: c.sizeBytes.toString(),
        checksumSha256: c.checksumSha256,
        downloadUrl,
        expiresAt,
      });
    }

    return { file, manifest, chunks };
  }

  /**
   * Streams an arbitrary inclusive byte range [startByte, endByte] by fetching ONLY the
   * required chunks from their respective R2 buckets.
   */
  async readByteRange(
    userId: string,
    id: string,
    startByte: bigint,
    endByte: bigint,
  ): Promise<{ buffer: Buffer; totalSize: bigint; mimeType: string; name: string }> {
    const file = await this.prisma.fileNode.findFirst({ where: { id, userId, status: 'active' } });
    if (!file || file.fileType !== 'file') throw new NotFoundException('File not found');

    if (file.sizeBytes === 0n) {
      return {
        buffer: Buffer.alloc(0),
        totalSize: 0n,
        mimeType: file.mimeType ?? 'application/octet-stream',
        name: file.name,
      };
    }

    const dbChunks = await this.prisma.fileChunk.findMany({
      where: { fileId: file.id, versionNumber: file.currentVersion, status: 'uploaded' },
      include: { bucket: true },
      orderBy: { chunkIndex: 'asc' },
    });

    const job = await this.prisma.uploadJob.findFirst({
      where: { fileId: file.id, versionNumber: file.currentVersion, status: 'completed' },
    });
    const chunkSize = job?.chunkSizeBytes ?? (dbChunks[0]?.sizeBytes || 1n);

    const slices = mapByteRangeToChunks(file.sizeBytes, chunkSize, startByte, endByte);
    const buffers: Buffer[] = [];
    const adapterCache = new Map<string, Awaited<ReturnType<StorageAccountsService['getAdapterForAccount']>>>();

    for (const slice of slices) {
      const chunk = dbChunks.find((c) => c.chunkIndex === slice.chunkIndex);
      if (!chunk) throw new NotFoundException(`Missing chunk ${slice.chunkIndex}`);
      let adapter = adapterCache.get(chunk.bucket.r2AccountId);
      if (!adapter) {
        adapter = await this.accountsService.getAdapterForAccount(chunk.bucket.r2AccountId);
        adapterCache.set(chunk.bucket.r2AccountId, adapter);
      }
      const part = await adapter.getObjectRange(
        chunk.bucket.bucketName,
        chunk.objectKey,
        Number(slice.chunkLocalStart),
        Number(slice.chunkLocalEnd),
      );
      buffers.push(part);
    }

    return {
      buffer: Buffer.concat(buffers),
      totalSize: file.sizeBytes,
      mimeType: file.mimeType ?? 'application/octet-stream',
      name: file.name,
    };
  }

  async acquireLock(userId: string, deviceId: string, fileId: string, ttlSeconds = 120) {
    const file = await this.prisma.fileNode.findFirst({ where: { id: fileId, userId } });
    if (!file) throw new NotFoundException('File not found');

    const now = new Date();
    const expiresAt = new Date(now.getTime() + ttlSeconds * 1000);
    const existing = await this.prisma.fileLock.findUnique({ where: { fileId } });

    if (existing && existing.expiresAt > now && existing.deviceId !== deviceId) {
      throw new ConflictException(`File is locked by device ${existing.deviceId}`);
    }

    const lockToken = existing?.deviceId === deviceId ? existing.lockToken : randomTokenHex(16);
    const lock = await this.prisma.fileLock.upsert({
      where: { fileId },
      create: { fileId, deviceId, lockToken, expiresAt },
      update: { deviceId, lockToken, expiresAt },
    });
    await this.syncService.emitEvent(userId, fileId, deviceId, 'file.locked', {
      expiresAt: expiresAt.toISOString(),
    });
    return lock;
  }

  async releaseLock(userId: string, deviceId: string, fileId: string) {
    const file = await this.prisma.fileNode.findFirst({ where: { id: fileId, userId } });
    if (!file) throw new NotFoundException('File not found');
    await this.prisma.fileLock.deleteMany({ where: { fileId, deviceId } });
    await this.syncService.emitEvent(userId, fileId, deviceId, 'file.unlocked', {});
  }

  async listVersions(userId: string, fileId: string) {
    const file = await this.prisma.fileNode.findFirst({ where: { id: fileId, userId } });
    if (!file) throw new NotFoundException('File not found');
    const versions = await this.prisma.fileVersion.findMany({
      where: { fileId },
      orderBy: { versionNumber: 'desc' },
    });
    return versions.map((v) => ({
      id: v.id,
      fileId: v.fileId,
      versionNumber: v.versionNumber,
      sizeBytes: v.sizeBytes.toString(),
      checksumSha256: v.checksumSha256,
      createdAt: v.createdAt.toISOString(),
    }));
  }
}
