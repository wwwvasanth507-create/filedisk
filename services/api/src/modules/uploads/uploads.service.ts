import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { calculateChunkCount } from '@clouddisk/chunk-protocol';
import { buildFileManifest, validateFileManifest } from '@clouddisk/file-manifest';
import {
  ChunkStatus,
  NextChunkAllocationDto,
  UploadInitResponseDto,
  UploadJobStatus,
  UploadStatusDto,
} from '@clouddisk/shared-types';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../infrastructure/database/prisma.service';
import { StorageAllocatorService } from '../storage-allocator/storage-allocator.service';
import { SyncGateway } from '../synchronization/sync.gateway';
import { SyncService } from '../synchronization/sync.service';

@Injectable()
export class UploadsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly allocator: StorageAllocatorService,
    private readonly syncService: SyncService,
    private readonly syncGateway: SyncGateway,
  ) {}

  async initUpload(
    userId: string,
    deviceId: string,
    input: {
      parentId?: string | null;
      name: string;
      mimeType?: string | null;
      sizeBytes: bigint;
      chunkSizeBytes?: bigint | null;
      checksumSha256?: string | null;
      isE2ee?: boolean | null;
      overwriteFileId?: string | null;
      expectedEtag?: string | null;
    },
  ): Promise<UploadInitResponseDto> {
    const user = await this.prisma.user.findUniqueOrThrow({ where: { id: userId } });
    const chunkSizeBytes = input.chunkSizeBytes ?? user.defaultChunkSizeBytes;
    const totalChunks = calculateChunkCount(input.sizeBytes, chunkSizeBytes);

    let fileId: string;
    let versionNumber = 1;

    if (input.overwriteFileId) {
      const existing = await this.prisma.fileNode.findFirst({
        where: { id: input.overwriteFileId, userId, status: { not: 'deleted' } },
      });
      if (!existing) throw new NotFoundException('Target file not found for new version');
      if (input.expectedEtag && existing.etag !== input.expectedEtag) {
        throw new ConflictException(
          `ETag mismatch (expected ${input.expectedEtag}, current ${existing.etag}). Conflict resolution required.`,
        );
      }
      fileId = existing.id;
      versionNumber = existing.currentVersion + 1;
    } else {
      const file = await this.prisma.fileNode.create({
        data: {
          userId,
          parentId: input.parentId ?? null,
          name: input.name,
          mimeType: input.mimeType ?? 'application/octet-stream',
          sizeBytes: input.sizeBytes,
          checksumSha256: input.checksumSha256 ?? null,
          fileType: 'file',
          status: 'uploading',
          isE2ee: input.isE2ee ?? false,
        },
      });
      fileId = file.id;
    }

    const job = await this.prisma.uploadJob.create({
      data: {
        userId,
        fileId,
        deviceId,
        versionNumber,
        chunkSizeBytes,
        totalBytes: input.sizeBytes,
        status: 'in_progress',
      },
    });

    return {
      jobId: job.id,
      fileId,
      chunkSizeBytes: chunkSizeBytes.toString(),
      totalBytes: input.sizeBytes.toString(),
      totalChunks,
      status: 'in_progress',
      uploadedChunkIndices: [],
    };
  }

  async nextChunk(
    userId: string,
    jobId: string,
    chunkIndex: number,
    sizeBytes: bigint,
  ): Promise<NextChunkAllocationDto> {
    const job = await this.prisma.uploadJob.findFirst({ where: { id: jobId, userId } });
    if (!job) throw new NotFoundException('Upload job not found');
    if (job.status !== 'in_progress') {
      throw new ConflictException(`Upload job is ${job.status}`);
    }

    const totalChunks = calculateChunkCount(job.totalBytes, job.chunkSizeBytes);
    if (chunkIndex < 0 || chunkIndex >= totalChunks) {
      throw new BadRequestException(`chunkIndex ${chunkIndex} out of bounds [0, ${totalChunks - 1}]`);
    }

    const res = await this.allocator.allocateAndReserveChunk({
      userId,
      jobId: job.id,
      fileId: job.fileId,
      versionNumber: job.versionNumber,
      chunkIndex,
      sizeBytes,
    });

    return {
      jobId: job.id,
      chunkIndex,
      bucketId: res.bucketId,
      reservationId: res.reservationId,
      objectKey: res.objectKey,
      sizeBytes: sizeBytes.toString(),
      uploadUrl: res.uploadUrl,
      expiresAt: res.expiresAt.toISOString(),
    };
  }

  async proxyUploadChunk(
    userId: string,
    jobId: string,
    chunkIndex: number,
    reservationId: string,
    bytes: Buffer,
  ) {
    const job = await this.prisma.uploadJob.findFirst({ where: { id: jobId, userId } });
    if (!job) throw new NotFoundException('Upload job not found');
    await this.allocator.proxyUploadChunkBytes({
      jobId,
      chunkIndex,
      reservationId,
      bytes,
    });
    return { ok: true, sizeBytes: String(bytes.byteLength) };
  }

  async completeChunk(
    userId: string,
    jobId: string,
    input: {
      chunkIndex: number;
      reservationId: string;
      checksumSha256: string;
      sizeBytes: bigint;
    },
  ) {
    const job = await this.prisma.uploadJob.findFirst({ where: { id: jobId, userId } });
    if (!job) throw new NotFoundException('Upload job not found');

    const offsetBytes = BigInt(input.chunkIndex) * job.chunkSizeBytes;
    const completedBytes = await this.allocator.commitChunkAllocation({
      userId,
      jobId: job.id,
      fileId: job.fileId,
      versionNumber: job.versionNumber,
      chunkIndex: input.chunkIndex,
      reservationId: input.reservationId,
      checksumSha256: input.checksumSha256,
      sizeBytes: input.sizeBytes,
      offsetBytes,
    });

    this.syncGateway.emitUploadProgress(userId, {
      jobId: job.id,
      fileId: job.fileId,
      completedBytes: completedBytes.toString(),
      totalBytes: job.totalBytes.toString(),
      status: job.status,
    });

    return { ok: true, completedBytes: completedBytes.toString() };
  }

  async getStatus(userId: string, jobId: string): Promise<UploadStatusDto> {
    const job = await this.prisma.uploadJob.findFirst({
      where: { id: jobId, userId },
      include: { parts: true },
    });
    if (!job) throw new NotFoundException('Upload job not found');

    return {
      jobId: job.id,
      fileId: job.fileId,
      status: job.status as UploadJobStatus,
      totalBytes: job.totalBytes.toString(),
      completedBytes: job.completedBytes.toString(),
      chunkSizeBytes: job.chunkSizeBytes.toString(),
      totalChunks: calculateChunkCount(job.totalBytes, job.chunkSizeBytes),
      completedChunks: job.parts
        .filter((p) => p.status === 'uploaded')
        .map((p) => p.chunkIndex)
        .sort((a, b) => a - b),
      failedChunks: job.parts
        .filter((p) => p.status === 'failed')
        .map((p) => p.chunkIndex)
        .sort((a, b) => a - b),
    };
  }

  async listJobs(userId: string): Promise<UploadStatusDto[]> {
    const jobs = await this.prisma.uploadJob.findMany({
      where: { userId },
      include: { parts: true },
      orderBy: { createdAt: 'desc' },
      take: 50,
    });
    return jobs.map((job) => ({
      jobId: job.id,
      fileId: job.fileId,
      status: job.status as UploadJobStatus,
      totalBytes: job.totalBytes.toString(),
      completedBytes: job.completedBytes.toString(),
      chunkSizeBytes: job.chunkSizeBytes.toString(),
      totalChunks: calculateChunkCount(job.totalBytes, job.chunkSizeBytes),
      completedChunks: job.parts
        .filter((p) => p.status === 'uploaded')
        .map((p) => p.chunkIndex)
        .sort((a, b) => a - b),
      failedChunks: job.parts
        .filter((p) => p.status === 'failed')
        .map((p) => p.chunkIndex)
        .sort((a, b) => a - b),
    }));
  }

  async pause(userId: string, jobId: string): Promise<UploadStatusDto> {
    const job = await this.prisma.uploadJob.findFirst({ where: { id: jobId, userId } });
    if (!job) throw new NotFoundException('Upload job not found');
    await this.prisma.uploadJob.update({
      where: { id: jobId },
      data: { status: 'paused' },
    });
    return this.getStatus(userId, jobId);
  }

  async resume(userId: string, jobId: string): Promise<UploadInitResponseDto> {
    const job = await this.prisma.uploadJob.findFirst({
      where: { id: jobId, userId },
      include: { parts: true },
    });
    if (!job) throw new NotFoundException('Upload job not found');
    if (job.status === 'completed' || job.status === 'cancelled') {
      throw new ConflictException(`Cannot resume ${job.status} upload`);
    }
    await this.prisma.uploadJob.update({
      where: { id: jobId },
      data: { status: 'in_progress' },
    });
    return {
      jobId: job.id,
      fileId: job.fileId,
      chunkSizeBytes: job.chunkSizeBytes.toString(),
      totalBytes: job.totalBytes.toString(),
      totalChunks: calculateChunkCount(job.totalBytes, job.chunkSizeBytes),
      status: 'in_progress',
      uploadedChunkIndices: job.parts
        .filter((p) => p.status === 'uploaded')
        .map((p) => p.chunkIndex)
        .sort((a, b) => a - b),
    };
  }

  async cancel(userId: string, jobId: string): Promise<void> {
    const job = await this.prisma.uploadJob.findFirst({ where: { id: jobId, userId } });
    if (!job) throw new NotFoundException('Upload job not found');
    await this.allocator.releaseJobReservations(jobId);
    await this.prisma.uploadJob.update({
      where: { id: jobId },
      data: { status: 'cancelled' },
    });
    const file = await this.prisma.fileNode.findUnique({ where: { id: job.fileId } });
    if (file && file.status === 'uploading') {
      await this.prisma.fileNode.update({
        where: { id: file.id },
        data: { status: 'deleted', deletedAt: new Date() },
      });
    }
  }

  async complete(userId: string, deviceId: string, jobId: string, checksumSha256?: string) {
    const job = await this.prisma.uploadJob.findFirst({
      where: { id: jobId, userId },
      include: { file: true },
    });
    if (!job) throw new NotFoundException('Upload job not found');

    const chunks = await this.prisma.fileChunk.findMany({
      where: { fileId: job.fileId, versionNumber: job.versionNumber },
      include: { bucket: true },
      orderBy: { chunkIndex: 'asc' },
    });

    const manifest = buildFileManifest({
      fileId: job.fileId,
      versionNumber: job.versionNumber,
      fileName: job.file.name,
      totalSizeBytes: job.totalBytes,
      chunkSizeBytes: job.chunkSizeBytes,
      checksumSha256: checksumSha256 ?? job.file.checksumSha256,
      isE2ee: job.file.isE2ee,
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

    const validation = validateFileManifest(manifest);
    if (!validation.valid) {
      throw new BadRequestException({
        message: 'Upload incomplete or chunk manifest invalid',
        errors: validation.errors,
      });
    }

    const updatedFile = await this.prisma.$transaction(async (tx) => {
      await tx.uploadJob.update({
        where: { id: job.id },
        data: { status: 'completed', completedBytes: job.totalBytes },
      });

      await tx.fileVersion.create({
        data: {
          fileId: job.fileId,
          versionNumber: job.versionNumber,
          sizeBytes: job.totalBytes,
          checksumSha256: checksumSha256 ?? job.file.checksumSha256,
          manifestVersion: 1,
          manifestJson: manifest as unknown as Prisma.InputJsonValue,
        },
      });

      return tx.fileNode.update({
        where: { id: job.fileId },
        data: {
          status: 'active',
          sizeBytes: job.totalBytes,
          currentVersion: job.versionNumber,
          checksumSha256: checksumSha256 ?? job.file.checksumSha256,
          etag: crypto.randomUUID(),
        },
      });
    });

    await this.syncService.emitEvent(
      userId,
      updatedFile.id,
      deviceId,
      job.versionNumber > 1 ? 'file.updated' : 'file.created',
      { name: updatedFile.name, versionNumber: updatedFile.currentVersion },
    );

    await this.prisma.auditLog.create({
      data: {
        userId,
        deviceId,
        action: 'file.upload.complete',
        resourceType: 'file',
        resourceId: updatedFile.id,
        metadata: {
          name: updatedFile.name,
          sizeBytes: updatedFile.sizeBytes.toString(),
          chunkCount: chunks.length,
        },
      },
    });

    return {
      id: updatedFile.id,
      parentId: updatedFile.parentId,
      name: updatedFile.name,
      mimeType: updatedFile.mimeType,
      sizeBytes: updatedFile.sizeBytes.toString(),
      checksumSha256: updatedFile.checksumSha256,
      fileType: updatedFile.fileType,
      status: updatedFile.status,
      currentVersion: updatedFile.currentVersion,
      etag: updatedFile.etag,
      isE2ee: updatedFile.isE2ee,
      createdAt: updatedFile.createdAt.toISOString(),
      updatedAt: updatedFile.updatedAt.toISOString(),
      deletedAt: updatedFile.deletedAt?.toISOString() ?? null,
    };
  }
}
