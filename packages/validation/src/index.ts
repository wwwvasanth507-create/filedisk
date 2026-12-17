import { z } from 'zod';
import { DEFAULT_BUCKET_CAPACITY_BYTES } from '@clouddisk/shared-types';

export const registerSchema = z.object({
  email: z.string().email(),
  password: z.string().min(8).max(128),
  deviceName: z.string().min(1).max(100).default('Web Browser'),
  platform: z.enum(['windows', 'web', 'android']).default('web'),
});

export const loginSchema = z.object({
  email: z.string().email(),
  password: z.string().min(1),
  deviceName: z.string().min(1).max(100).default('Web Browser'),
  platform: z.enum(['windows', 'web', 'android']).default('web'),
});

export const createR2AccountSchema = z.object({
  name: z.string().min(1).max(120),
  accountId: z.string().min(1).max(120),
  endpoint: z.string().url(),
  accessKeyId: z.string().min(1),
  secretAccessKey: z.string().min(1),
});

export const updateR2AccountSchema = createR2AccountSchema.partial();

export const createBucketSchema = z.object({
  r2AccountId: z.string().uuid(),
  bucketName: z.string().min(1).max(255),
  capacityBytes: z.coerce.bigint().positive().default(BigInt(DEFAULT_BUCKET_CAPACITY_BYTES)),
  priority: z.number().int().min(1).max(10000).default(100),
  enabled: z.boolean().default(true),
});

export const updateBucketSchema = z.object({
  capacityBytes: z.coerce.bigint().positive().optional(),
  priority: z.number().int().min(1).max(10000).optional(),
  enabled: z.boolean().optional(),
  status: z.enum(['active', 'read_only', 'disconnected']).optional(),
});

export const createFolderSchema = z.object({
  parentId: z.string().uuid().nullable().optional(),
  name: z.string().min(1).max(255).refine((n) => !n.includes('/') && !n.includes('\\'), 'Invalid folder name'),
});

export const updateFileSchema = z.object({
  name: z.string().min(1).max(255).optional(),
  parentId: z.string().uuid().nullable().optional(),
  expectedEtag: z.string().optional(),
});

export const initUploadSchema = z.object({
  parentId: z.string().uuid().nullable().optional(),
  name: z.string().min(1).max(1024),
  mimeType: z.string().max(255).nullable().optional(),
  sizeBytes: z.coerce.bigint().nonnegative(),
  chunkSizeBytes: z.coerce.bigint().positive().nullable().optional(),
  checksumSha256: z.string().length(64).nullable().optional(),
  isE2ee: z.boolean().nullable().optional().default(false),
  overwriteFileId: z.string().uuid().nullable().optional(),
  expectedEtag: z.string().nullable().optional(),
});

export const nextChunkSchema = z.object({
  chunkIndex: z.number().int().nonnegative(),
  sizeBytes: z.coerce.bigint().nonnegative(),
});

export const completeChunkSchema = z.object({
  chunkIndex: z.number().int().nonnegative(),
  reservationId: z.string().uuid(),
  checksumSha256: z.string().length(64),
  sizeBytes: z.coerce.bigint().nonnegative(),
});

export const updateSettingsSchema = z.object({
  defaultChunkSizeBytes: z.coerce.bigint().positive().optional(),
  allocationPolicy: z
    .enum(['fill_first', 'best_fit', 'round_robin', 'priority', 'balanced'])
    .optional(),
});
