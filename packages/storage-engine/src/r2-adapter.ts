import {
  CopyObjectCommand,
  CreateBucketCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  HeadBucketCommand,
  HeadObjectCommand,
  ListBucketsCommand,
  PutBucketCorsCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';

export interface R2ClientConfig {
  endpoint: string;
  accessKeyId: string;
  secretAccessKey: string;
  region?: string;
  forcePathStyle?: boolean;
}

export class R2StorageAdapter {
  private readonly client: S3Client;

  constructor(config: R2ClientConfig) {
    this.client = new S3Client({
      region: config.region ?? 'auto',
      endpoint: config.endpoint,
      forcePathStyle: config.forcePathStyle ?? true,
      credentials: {
        accessKeyId: config.accessKeyId,
        secretAccessKey: config.secretAccessKey,
      },
    });
  }

  async testConnection(): Promise<{ ok: boolean; buckets: string[] }> {
    const res = await this.client.send(new ListBucketsCommand({}));
    return {
      ok: true,
      buckets: (res.Buckets ?? []).map((b) => b.Name).filter((n): n is string => Boolean(n)),
    };
  }

  async ensureBucketExists(bucketName: string): Promise<void> {
    try {
      await this.client.send(new HeadBucketCommand({ Bucket: bucketName }));
    } catch {
      await this.client.send(new CreateBucketCommand({ Bucket: bucketName }));
    }
  }

  async ensureBucketCors(bucketName: string, allowedOrigins: string[]): Promise<boolean> {
    try {
      await this.client.send(
        new PutBucketCorsCommand({
          Bucket: bucketName,
          CORSConfiguration: {
            CORSRules: [
              {
                AllowedOrigins: allowedOrigins,
                AllowedMethods: ['GET', 'PUT', 'HEAD'],
                AllowedHeaders: ['*'],
                ExposeHeaders: ['ETag'],
                MaxAgeSeconds: 3600,
              },
            ],
          },
        }),
      );
      return true;
    } catch {
      return false;
    }
  }

  async createPresignedUploadUrl(
    bucketName: string,
    objectKey: string,
    _contentLength: number,
    expiresInSeconds = 900,
  ): Promise<string> {
    const command = new PutObjectCommand({
      Bucket: bucketName,
      Key: objectKey,
    });
    return getSignedUrl(this.client, command, { expiresIn: expiresInSeconds });
  }

  async createPresignedDownloadUrl(
    bucketName: string,
    objectKey: string,
    expiresInSeconds = 900,
  ): Promise<string> {
    const command = new GetObjectCommand({
      Bucket: bucketName,
      Key: objectKey,
    });
    return getSignedUrl(this.client, command, { expiresIn: expiresInSeconds });
  }

  async putObject(bucketName: string, objectKey: string, body: Buffer | Uint8Array): Promise<void> {
    await this.client.send(
      new PutObjectCommand({
        Bucket: bucketName,
        Key: objectKey,
        Body: body,
        ContentLength: body.byteLength,
      }),
    );
  }

  async getObjectRange(
    bucketName: string,
    objectKey: string,
    startByte?: number,
    endByte?: number,
  ): Promise<Buffer> {
    const range =
      startByte !== undefined && endByte !== undefined
        ? `bytes=${startByte}-${endByte}`
        : undefined;
    const res = await this.client.send(
      new GetObjectCommand({
        Bucket: bucketName,
        Key: objectKey,
        Range: range,
      }),
    );
    const bytes = await res.Body?.transformToByteArray();
    return Buffer.from(bytes ?? []);
  }

  async headObject(
    bucketName: string,
    objectKey: string,
  ): Promise<{ exists: boolean; contentLength: number; etag?: string }> {
    try {
      const res = await this.client.send(
        new HeadObjectCommand({ Bucket: bucketName, Key: objectKey }),
      );
      return {
        exists: true,
        contentLength: Number(res.ContentLength ?? 0),
        etag: res.ETag,
      };
    } catch {
      return { exists: false, contentLength: 0 };
    }
  }

  async deleteObject(bucketName: string, objectKey: string): Promise<void> {
    await this.client.send(
      new DeleteObjectCommand({
        Bucket: bucketName,
        Key: objectKey,
      }),
    );
  }

  async copyObjectWithinAccount(
    sourceBucket: string,
    sourceKey: string,
    destBucket: string,
    destKey: string,
  ): Promise<void> {
    await this.client.send(
      new CopyObjectCommand({
        Bucket: destBucket,
        Key: destKey,
        CopySource: `${sourceBucket}/${encodeURIComponent(sourceKey)}`,
      }),
    );
  }
}
