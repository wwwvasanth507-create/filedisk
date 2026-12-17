import {
  AllocationPolicy,
  AuthTokens,
  BucketDto,
  BucketStatus,
  DownloadSessionDto,
  FileManifestDto,
  FileNodeDto,
  NextChunkAllocationDto,
  R2AccountDto,
  StorageSummaryDto,
  SyncEventDto,
  UploadInitResponseDto,
  UploadStatusDto,
  UserProfile,
} from '@clouddisk/shared-types';

export class CloudDiskApiClient {
  private accessToken: string | null = null;
  private refreshToken: string | null = null;

  constructor(private readonly baseUrl: string) {}

  setTokens(accessToken: string | null, refreshToken?: string | null) {
    this.accessToken = accessToken;
    if (refreshToken !== undefined) this.refreshToken = refreshToken;
  }

  getAccessToken() {
    return this.accessToken;
  }

  private async request<T>(path: string, init: RequestInit = {}, retryOn401 = true): Promise<T> {
    const headers = new Headers(init.headers ?? {});
    if (!headers.has('Content-Type') && init.body && !(init.body instanceof FormData)) {
      headers.set('Content-Type', 'application/json');
    }
    if (this.accessToken) {
      headers.set('Authorization', `Bearer ${this.accessToken}`);
    }
    const res = await fetch(`${this.baseUrl}${path}`, { ...init, headers });
    if (res.status === 401 && retryOn401 && this.refreshToken) {
      const refreshed = await this.refresh();
      if (refreshed) {
        return this.request<T>(path, init, false);
      }
    }
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new Error(`API ${res.status} ${res.statusText}: ${text}`);
    }
    if (res.status === 204) return undefined as T;
    return (await res.json()) as T;
  }

  async register(email: string, password: string, deviceName = 'Web Browser', platform = 'web') {
    const data = await this.request<AuthTokens>('/auth/register', {
      method: 'POST',
      body: JSON.stringify({ email, password, deviceName, platform }),
    }, false);
    this.setTokens(data.accessToken, data.refreshToken);
    return data;
  }

  async login(email: string, password: string, deviceName = 'Web Browser', platform = 'web') {
    const data = await this.request<AuthTokens>('/auth/login', {
      method: 'POST',
      body: JSON.stringify({ email, password, deviceName, platform }),
    }, false);
    this.setTokens(data.accessToken, data.refreshToken);
    return data;
  }

  async refresh(): Promise<boolean> {
    if (!this.refreshToken) return false;
    try {
      const data = await this.request<AuthTokens>('/auth/refresh', {
        method: 'POST',
        body: JSON.stringify({ refreshToken: this.refreshToken }),
      }, false);
      this.setTokens(data.accessToken, data.refreshToken);
      return true;
    } catch {
      return false;
    }
  }

  async logout() {
    await this.request('/auth/logout', { method: 'POST' }, false);
    this.setTokens(null, null);
  }

  me() {
    return this.request<UserProfile>('/auth/me');
  }

  updateSettings(body: { defaultChunkSizeBytes?: string; allocationPolicy?: AllocationPolicy }) {
    return this.request<UserProfile>('/auth/settings', {
      method: 'PATCH',
      body: JSON.stringify(body),
    });
  }

  getStorageSummary() {
    return this.request<StorageSummaryDto>('/storage/summary');
  }

  listAccounts() {
    return this.request<R2AccountDto[]>('/storage/accounts');
  }

  createAccount(body: {
    name: string;
    accountId: string;
    endpoint: string;
    accessKeyId: string;
    secretAccessKey: string;
  }) {
    return this.request<R2AccountDto>('/storage/accounts', {
      method: 'POST',
      body: JSON.stringify(body),
    });
  }

  testAccount(id: string) {
    return this.request<{ ok: boolean; buckets: string[] }>(`/storage/accounts/${id}/test`, {
      method: 'POST',
    });
  }

  deleteAccount(id: string) {
    return this.request<void>(`/storage/accounts/${id}`, { method: 'DELETE' });
  }

  listBuckets() {
    return this.request<BucketDto[]>('/storage/buckets');
  }

  createBucket(body: {
    r2AccountId: string;
    bucketName: string;
    capacityBytes?: string;
    priority?: number;
    enabled?: boolean;
  }) {
    return this.request<BucketDto>('/storage/buckets', {
      method: 'POST',
      body: JSON.stringify(body),
    });
  }

  updateBucket(
    id: string,
    body: { capacityBytes?: string; priority?: number; enabled?: boolean; status?: BucketStatus },
  ) {
    return this.request<BucketDto>(`/storage/buckets/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(body),
    });
  }

  migrateBucket(id: string, targetBucketId?: string) {
    return this.request<{ jobId: string; status: string }>(`/storage/buckets/${id}/migrate`, {
      method: 'POST',
      body: JSON.stringify({ targetBucketId }),
    });
  }

  deleteBucket(id: string) {
    return this.request<void>(`/storage/buckets/${id}`, { method: 'DELETE' });
  }

  listFiles(parentId?: string | null, includeDeleted = false, search?: string) {
    const qs = new URLSearchParams();
    if (parentId) qs.set('parentId', parentId);
    if (includeDeleted) qs.set('includeDeleted', 'true');
    if (search) qs.set('search', search);
    const suffix = qs.toString() ? `?${qs.toString()}` : '';
    return this.request<FileNodeDto[]>(`/files${suffix}`);
  }

  createFolder(name: string, parentId?: string | null) {
    return this.request<FileNodeDto>('/files/folders', {
      method: 'POST',
      body: JSON.stringify({ name, parentId: parentId ?? null }),
    });
  }

  updateFile(id: string, body: { name?: string; parentId?: string | null; expectedEtag?: string }) {
    return this.request<FileNodeDto>(`/files/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(body),
    });
  }

  deleteFile(id: string) {
    return this.request<void>(`/files/${id}`, { method: 'DELETE' });
  }

  restoreFile(id: string) {
    return this.request<FileNodeDto>(`/files/${id}/restore`, { method: 'POST' });
  }

  getFileMetadata(id: string) {
    return this.request<{ file: FileNodeDto; manifest: FileManifestDto }>(`/files/${id}/metadata`);
  }

  getDownloadSession(id: string) {
    return this.request<DownloadSessionDto>(`/files/${id}/download`);
  }

  initUpload(body: {
    parentId?: string | null;
    name: string;
    mimeType?: string | null;
    sizeBytes: string;
    chunkSizeBytes?: string;
    checksumSha256?: string | null;
    isE2ee?: boolean;
    overwriteFileId?: string;
    expectedEtag?: string;
  }) {
    return this.request<UploadInitResponseDto>('/uploads/init', {
      method: 'POST',
      body: JSON.stringify(body),
    });
  }

  allocateNextChunk(jobId: string, chunkIndex: number, sizeBytes: string) {
    return this.request<NextChunkAllocationDto>(`/uploads/${jobId}/next-chunk`, {
      method: 'POST',
      body: JSON.stringify({ chunkIndex, sizeBytes }),
    });
  }

  completeChunk(
    jobId: string,
    body: { chunkIndex: number; reservationId: string; checksumSha256: string; sizeBytes: string },
  ) {
    return this.request<{ ok: boolean; completedBytes: string }>(`/uploads/${jobId}/complete-chunk`, {
      method: 'POST',
      body: JSON.stringify(body),
    });
  }

  getUploadStatus(jobId: string) {
    return this.request<UploadStatusDto>(`/uploads/${jobId}/status`);
  }

  listUploads() {
    return this.request<UploadStatusDto[]>('/uploads');
  }

  pauseUpload(jobId: string) {
    return this.request<UploadStatusDto>(`/uploads/${jobId}/pause`, { method: 'POST' });
  }

  resumeUpload(jobId: string) {
    return this.request<UploadInitResponseDto>(`/uploads/${jobId}/resume`, { method: 'POST' });
  }

  cancelUpload(jobId: string) {
    return this.request<void>(`/uploads/${jobId}/cancel`, { method: 'POST' });
  }

  completeUpload(jobId: string, checksumSha256?: string) {
    return this.request<FileNodeDto>(`/uploads/${jobId}/complete`, {
      method: 'POST',
      body: JSON.stringify({ checksumSha256 }),
    });
  }

  listDevices() {
    return this.request<Array<{ id: string; deviceName: string; platform: string; lastSeen: string; revokedAt: string | null }>>('/devices');
  }

  revokeDevice(id: string) {
    return this.request<void>(`/devices/${id}`, { method: 'DELETE' });
  }

  listAuditLogs() {
    return this.request<Array<{ id: string; action: string; resourceType: string | null; resourceId: string | null; createdAt: string }>>('/audit');
  }

  listSyncEvents(since = '0') {
    return this.request<SyncEventDto[]>(`/sync/events?since=${encodeURIComponent(since)}`);
  }

  listShares() {
    return this.request<Array<{ id: string; fileId: string; token: string; expiresAt: string | null; hasPassword: boolean; downloadCount: number }>>('/shares');
  }

  createShare(fileId: string, body: { expiresInHours?: number; password?: string; maxDownloads?: number }) {
    return this.request<{ id: string; token: string; shareUrl: string }>(`/shares/${fileId}`, {
      method: 'POST',
      body: JSON.stringify(body),
    });
  }

  deleteShare(id: string) {
    return this.request<void>(`/shares/${id}`, { method: 'DELETE' });
  }
}
