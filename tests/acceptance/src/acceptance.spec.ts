import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createHash, randomBytes } from 'node:crypto';
import { spawn, ChildProcess } from 'node:child_process';
import path from 'node:path';
import { CloudDiskApiClient } from '@clouddisk/api-client';
import { LocalS3Server } from './s3-test-server';

function sha256(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex');
}

async function waitForApi(baseUrl: string) {
  for (let i = 0; i < 40; i++) {
    try {
      const r = await fetch(`${baseUrl}/auth/me`);
      if (r.status === 401 || r.status === 200) return;
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error('CloudDisk API did not start in time');
}

describe('CloudDisk End-to-End Acceptance Suite', () => {
  let s3A: LocalS3Server;
  let s3B: LocalS3Server;
  let endpointA: string;
  let endpointB: string;
  let apiProc: ChildProcess;
  const apiBase = 'http://127.0.0.1:3011/v1';

  beforeAll(async () => {
    s3A = new LocalS3Server();
    s3B = new LocalS3Server();
    endpointA = await s3A.start();
    endpointB = await s3B.start();

    const apiDir = path.resolve(__dirname, '../../../services/api');
    apiProc = spawn('node', ['dist/main.js'], {
      cwd: apiDir,
      env: {
        ...process.env,
        API_PORT: '3011',
        API_PREFIX: 'v1',
        DATABASE_URL:
          process.env.DATABASE_URL ??
          'postgresql://clouddisk:clouddisk_dev@127.0.0.1:5432/clouddisk?schema=public',
      },
      stdio: 'pipe',
    });

    await waitForApi(apiBase);
  });

  afterAll(async () => {
    apiProc?.kill();
    await s3A?.stop();
    await s3B?.stop();
  });

  it('connects multiple R2 accounts, enforces custom bucket caps, distributes chunks, resumes, streams ranges, migrates, and syncs across devices', async () => {
    const email = `e2e-${Date.now()}@clouddisk.test`;
    const pcClient = new CloudDiskApiClient(apiBase);
    await pcClient.register(email, 'StrongPass123!', 'Windows Z: PC', 'windows');

    // Configure 1 MiB chunks for fast realistic multi-bucket distribution tests
    const CHUNK_1_MIB = String(1024 * 1024);
    await pcClient.updateSettings({
      defaultChunkSizeBytes: CHUNK_1_MIB,
      allocationPolicy: 'fill_first',
    });

    // 1. Connect two independent R2 accounts
    const accA = await pcClient.createAccount({
      name: 'R2 Account A',
      accountId: 'acc-a',
      endpoint: endpointA,
      accessKeyId: 'keyA',
      secretAccessKey: 'secretA',
    });
    const accB = await pcClient.createAccount({
      name: 'R2 Account B',
      accountId: 'acc-b',
      endpoint: endpointB,
      accessKeyId: 'keyB',
      secretAccessKey: 'secretB',
    });
    expect((await pcClient.testAccount(accA.id)).ok).toBe(true);
    expect((await pcClient.testAccount(accB.id)).ok).toBe(true);

    // 2. Register Buckets: B1 = 2 MiB, B2 = 3 MiB, B3 = 5 MiB (Fill First)
    const cap2MiB = String(2 * 1024 * 1024);
    const cap3MiB = String(3 * 1024 * 1024);
    const cap5MiB = String(5 * 1024 * 1024);

    const b1 = await pcClient.createBucket({
      r2AccountId: accA.id,
      bucketName: 'r2-bucket-01',
      capacityBytes: cap2MiB,
      priority: 1,
    });
    const b2 = await pcClient.createBucket({
      r2AccountId: accB.id,
      bucketName: 'r2-bucket-02',
      capacityBytes: cap3MiB,
      priority: 2,
    });
    const b3 = await pcClient.createBucket({
      r2AccountId: accB.id,
      bucketName: 'r2-bucket-03',
      capacityBytes: cap5MiB,
      priority: 3,
    });

    // 3. Upload a 4.5 MiB file (5 chunks of <=1 MiB): must fill B1 (2 MiB) then spill to B2 (2.5 MiB)!
    const payload = randomBytes(4 * 1024 * 1024 + 512 * 1024);
    const expectedHash = sha256(payload);

    const init = await pcClient.initUpload({
      name: 'movie_backup.bin',
      mimeType: 'application/octet-stream',
      sizeBytes: String(payload.byteLength),
    });
    expect(init.totalChunks).toBe(5);

    // Upload first 2 chunks, then simulate disconnect -> pause -> resume -> upload remaining 3 chunks
    for (let idx = 0; idx < 2; idx++) {
      const slice = payload.subarray(idx * 1024 * 1024, (idx + 1) * 1024 * 1024);
      const alloc = await pcClient.allocateNextChunk(init.jobId, idx, String(slice.byteLength));
      const putRes = await fetch(alloc.uploadUrl, { method: 'PUT', body: slice });
      expect(putRes.ok).toBe(true);
      await pcClient.completeChunk(init.jobId, {
        chunkIndex: idx,
        reservationId: alloc.reservationId,
        checksumSha256: sha256(slice),
        sizeBytes: String(slice.byteLength),
      });
    }

    await pcClient.pauseUpload(init.jobId);
    const resumed = await pcClient.resumeUpload(init.jobId);
    expect(resumed.uploadedChunkIndices).toEqual([0, 1]);

    for (let idx = 2; idx < 5; idx++) {
      const slice = payload.subarray(idx * 1024 * 1024, (idx + 1) * 1024 * 1024);
      const alloc = await pcClient.allocateNextChunk(init.jobId, idx, String(slice.byteLength));
      const putRes = await fetch(alloc.uploadUrl, { method: 'PUT', body: slice });
      expect(putRes.ok).toBe(true);
      await pcClient.completeChunk(init.jobId, {
        chunkIndex: idx,
        reservationId: alloc.reservationId,
        checksumSha256: sha256(slice),
        sizeBytes: String(slice.byteLength),
      });
    }

    const uploadedFile = await pcClient.completeUpload(init.jobId, expectedHash);
    const meta = await pcClient.getFileMetadata(uploadedFile.id);
    expect(meta.manifest.chunks[0].bucketId).toBe(b1.id);
    expect(meta.manifest.chunks[1].bucketId).toBe(b1.id);
    // Bucket 1 is now full (2/2 MiB); chunks 2,3,4 must automatically spill into Bucket 2!
    expect(meta.manifest.chunks[2].bucketId).toBe(b2.id);
    expect(meta.manifest.chunks[3].bucketId).toBe(b2.id);
    expect(meta.manifest.chunks[4].bucketId).toBe(b2.id);

    // 4. Download & reconstruct full file, verify SHA-256
    const dlSession = await pcClient.getDownloadSession(uploadedFile.id);
    const parts: Buffer[] = [];
    for (const ch of dlSession.chunks) {
      const r = await fetch(ch.downloadUrl);
      parts.push(Buffer.from(await r.arrayBuffer()));
    }
    expect(sha256(Buffer.concat(parts))).toBe(expectedHash);

    // 5. Byte-range streaming near the end of the file fetches ONLY chunk 4
    s3A.getCountByKey.clear();
    s3B.getCountByKey.clear();
    const rangeStart = payload.byteLength - 1024;
    const rangeEnd = payload.byteLength - 1;
    const streamRes = await fetch(`${apiBase}/files/${uploadedFile.id}/stream`, {
      headers: {
        Authorization: `Bearer ${pcClient.getAccessToken()}`,
        Range: `bytes=${rangeStart}-${rangeEnd}`,
      },
    });
    expect(streamRes.status).toBe(206);
    const rangeBuf = Buffer.from(await streamRes.arrayBuffer());
    expect(rangeBuf.equals(payload.subarray(rangeStart, rangeEnd + 1))).toBe(true);
    expect(s3A.getCountByKey.size).toBe(0); // Chunk 0 & 1 in Account A were NOT touched!
    expect(s3B.getCountByKey.size).toBe(1); // Only chunk 4 in Account B was fetched!

    // 6. Capacity decrease below usedBytes marks bucket over-capacity without deleting data
    const shrunk = await pcClient.updateBucket(b1.id, { capacityBytes: String(1024 * 1024) });
    expect(shrunk.overCapacity).toBe(true);
    expect(shrunk.availableBytes).toBe('0');

    // 7. Transactional concurrency test: B3 has 5 MiB; two concurrent 3 MiB allocations -> 1 succeeds, 1 fails
    const raceInit = await pcClient.initUpload({
      name: 'race.bin',
      sizeBytes: String(6 * 1024 * 1024),
      chunkSizeBytes: String(3 * 1024 * 1024),
    });
    // Temporarily disable b2 so only b3 (5 MiB) is eligible
    await pcClient.updateBucket(b2.id, { enabled: false });
    const [r1, r2] = await Promise.allSettled([
      pcClient.allocateNextChunk(raceInit.jobId, 0, String(3 * 1024 * 1024)),
      pcClient.allocateNextChunk(raceInit.jobId, 1, String(3 * 1024 * 1024)),
    ]);
    expect([r1.status, r2.status].sort()).toEqual(['fulfilled', 'rejected']);
    await pcClient.cancelUpload(raceInit.jobId);
    await pcClient.updateBucket(b2.id, { enabled: true });

    // 8. Multi-device sync & optimistic concurrency conflict test
    const androidClient = new CloudDiskApiClient(apiBase);
    await androidClient.login(email, 'StrongPass123!', 'Pixel 9', 'android');
    const renamed = await androidClient.updateFile(uploadedFile.id, {
      name: 'movie_renamed_from_android.bin',
      expectedEtag: uploadedFile.etag,
    });
    expect(renamed.name).toBe('movie_renamed_from_android.bin');

    // Stale ETag edit must fail with conflict (409) instead of silently overwriting
    await expect(
      pcClient.updateFile(uploadedFile.id, {
        name: 'stale_overwrite.bin',
        expectedEtag: uploadedFile.etag,
      }),
    ).rejects.toThrow(/409/);

    const events = await pcClient.listSyncEvents('0');
    expect(events.some((e) => e.eventType === 'file.renamed')).toBe(true);

    // 9. Safe bucket migration & deletion via worker logic: move all chunks off b1 -> b3 and delete b1 with zero data loss
    const { migrateBucketChunks } = await import('../../../services/worker/dist/main.js');
    const bucketsBefore = await pcClient.listBuckets();
    const b1Before = bucketsBefore.find((b) => b.id === b1.id)!;
    expect(BigInt(b1Before.usedBytes)).toBe(2n * 1024n * 1024n);

    const migRes = await migrateBucketChunks(
      (await pcClient.me()).id,
      b1.id,
      b3.id,
    );
    expect(migRes.migratedCount).toBe(2);

    // Safe delete now succeeds because 0 chunks remain in b1
    await pcClient.deleteBucket(b1.id);

    // Re-download full file after deleting b1 -> zero data loss!
    const dlAfterMigrate = await pcClient.getDownloadSession(uploadedFile.id);
    const partsAfter: Buffer[] = [];
    for (const ch of dlAfterMigrate.chunks) {
      const r = await fetch(ch.downloadUrl);
      partsAfter.push(Buffer.from(await r.arrayBuffer()));
    }
    expect(sha256(Buffer.concat(partsAfter))).toBe(expectedHash);

    // 10. Proxy upload fallback path (used when browser direct-to-R2 PUT hits CORS)
    const proxyPayload = randomBytes(64 * 1024);
    const proxyHash = sha256(proxyPayload);
    const proxyInit = await pcClient.initUpload({
      name: 'proxy-fallback.bin',
      sizeBytes: String(proxyPayload.byteLength),
    });
    const proxyAlloc = await pcClient.allocateNextChunk(
      proxyInit.jobId,
      0,
      String(proxyPayload.byteLength),
    );
    const proxyPut = await fetch(
      `${apiBase}/uploads/${proxyInit.jobId}/proxy-chunk/0?reservationId=${encodeURIComponent(proxyAlloc.reservationId)}`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/octet-stream',
          Authorization: `Bearer ${pcClient.getAccessToken()}`,
        },
        body: proxyPayload,
      },
    );
    expect(proxyPut.ok).toBe(true);
    await pcClient.completeChunk(proxyInit.jobId, {
      chunkIndex: 0,
      reservationId: proxyAlloc.reservationId,
      checksumSha256: proxyHash,
      sizeBytes: String(proxyPayload.byteLength),
    });
    const proxyDone = await pcClient.completeUpload(proxyInit.jobId, proxyHash);
    expect(proxyDone.status).toBe('active');

    // 11. Permanent file deletion frees R2 object and decrements bucket usedBytes
    const bucketsPreDel = await pcClient.listBuckets();
    const totalUsedBeforeDel = bucketsPreDel.reduce((acc, b) => acc + BigInt(b.usedBytes), 0n);
    const proxyMeta = await pcClient.getFileMetadata(proxyDone.id);
    const proxyObjKey = proxyMeta.manifest.chunks[0].objectKey;
    const proxyBucketName = proxyMeta.manifest.chunks[0].bucketName;

    await pcClient.deleteFile(proxyDone.id);

    const bucketsPostDel = await pcClient.listBuckets();
    const totalUsedAfterDel = bucketsPostDel.reduce((acc, b) => acc + BigInt(b.usedBytes), 0n);
    expect(totalUsedBeforeDel - totalUsedAfterDel).toBe(BigInt(proxyPayload.byteLength));

    // Confirm object was physically removed from S3/R2
    const r2CheckA = await fetch(`${endpointA}/${proxyBucketName}/${proxyObjKey}`);
    const r2CheckB = await fetch(`${endpointB}/${proxyBucketName}/${proxyObjKey}`);
    expect(r2CheckA.status).toBe(404);
    expect(r2CheckB.status).toBe(404);
  });
});
