export type AllocationPolicy =
  | 'fill_first'
  | 'best_fit'
  | 'round_robin'
  | 'priority'
  | 'balanced';

export type BucketStatus = 'active' | 'read_only' | 'disconnected';
export type AccountStatus = 'active' | 'disconnected' | 'error';
export type FileType = 'file' | 'folder';
export type FileStatus = 'uploading' | 'active' | 'deleted';
export type ChunkStatus = 'pending' | 'uploaded' | 'failed';
export type UploadJobStatus = 'in_progress' | 'paused' | 'completed' | 'cancelled' | 'failed';
export type ReservationStatus = 'active' | 'committed' | 'released' | 'expired';
export type DevicePlatform = 'windows' | 'web' | 'android';

export type SyncEventType =
  | 'file.created'
  | 'file.updated'
  | 'file.renamed'
  | 'file.moved'
  | 'file.deleted'
  | 'file.restored'
  | 'file.locked'
  | 'file.unlocked'
  | 'bucket.updated';

export const GIB = 1024 * 1024 * 1024;
export const MIB = 1024 * 1024;
export const DEFAULT_BUCKET_CAPACITY_BYTES = 9 * GIB; // 9 GiB
export const DEFAULT_CHUNK_SIZE_BYTES = 256 * MIB; // 256 MiB

export interface UserProfile {
  id: string;
  email: string;
  status: string;
  defaultChunkSizeBytes: string;
  allocationPolicy: AllocationPolicy;
  createdAt: string;
}

export interface AuthTokens {
  accessToken: string;
  refreshToken: string;
  deviceId: string;
  user: UserProfile;
}

export interface R2AccountDto {
  id: string;
  name: string;
  accountId: string;
  endpoint: string;
  status: AccountStatus;
  createdAt: string;
  bucketCount?: number;
}

export interface BucketDto {
  id: string;
  r2AccountId: string;
  accountName?: string;
  bucketName: string;
  capacityBytes: string;
  usedBytes: string;
  reservedBytes: string;
  availableBytes: string;
  overCapacity: boolean;
  priority: number;
  enabled: boolean;
  status: BucketStatus;
  createdAt: string;
}

export interface FileNodeDto {
  id: string;
  parentId: string | null;
  name: string;
  mimeType: string | null;
  sizeBytes: string;
  checksumSha256: string | null;
  fileType: FileType;
  status: FileStatus;
  currentVersion: number;
  etag: string;
  isE2ee: boolean;
  createdAt: string;
  updatedAt: string;
  deletedAt: string | null;
}

export interface ChunkLocationDto {
  chunkIndex: number;
  bucketId: string;
  bucketName: string;
  objectKey: string;
  offsetBytes: string;
  sizeBytes: string;
  checksumSha256: string | null;
  status: ChunkStatus;
}

export interface FileManifestDto {
  manifestVersion: number;
  fileId: string;
  versionNumber: number;
  fileName: string;
  totalSizeBytes: string;
  chunkSizeBytes: string;
  checksumSha256: string | null;
  isE2ee: boolean;
  chunks: ChunkLocationDto[];
}

export interface DownloadChunkUrlDto {
  chunkIndex: number;
  bucketId: string;
  objectKey: string;
  offsetBytes: string;
  sizeBytes: string;
  checksumSha256: string | null;
  downloadUrl: string;
  expiresAt: string;
}

export interface DownloadSessionDto {
  file: FileNodeDto;
  manifest: FileManifestDto;
  chunks: DownloadChunkUrlDto[];
}

export interface UploadInitResponseDto {
  jobId: string;
  fileId: string;
  chunkSizeBytes: string;
  totalBytes: string;
  totalChunks: number;
  status: UploadJobStatus;
  uploadedChunkIndices: number[];
}

export interface NextChunkAllocationDto {
  jobId: string;
  chunkIndex: number;
  bucketId: string;
  reservationId: string;
  objectKey: string;
  sizeBytes: string;
  uploadUrl: string;
  expiresAt: string;
}

export interface UploadStatusDto {
  jobId: string;
  fileId: string;
  status: UploadJobStatus;
  totalBytes: string;
  completedBytes: string;
  chunkSizeBytes: string;
  totalChunks: number;
  completedChunks: number[];
  failedChunks: number[];
}

export interface SyncEventDto {
  sequenceNumber: string;
  fileId: string | null;
  deviceId: string | null;
  eventType: SyncEventType;
  payload: Record<string, unknown>;
  createdAt: string;
}

export interface StorageSummaryDto {
  totalCapacityBytes: string;
  totalUsedBytes: string;
  totalReservedBytes: string;
  totalAvailableBytes: string;
  bucketCount: number;
  activeBucketCount: number;
  accountCount: number;
  fileCount: number;
}
