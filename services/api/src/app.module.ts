import { Module } from '@nestjs/common';
import { JwtModule } from '@nestjs/jwt';
import { BullModule } from '@nestjs/bullmq';
import { PrismaService } from './infrastructure/database/prisma.service';
import { RedisService } from './infrastructure/redis/redis.service';
import { JwtAuthGuard } from './common/guards/jwt-auth.guard';
import { AuthController } from './modules/auth/auth.controller';
import { AuthService } from './modules/auth/auth.service';
import { StorageAccountsController } from './modules/storage-accounts/storage-accounts.controller';
import { StorageAccountsService } from './modules/storage-accounts/storage-accounts.service';
import { BucketsController } from './modules/buckets/buckets.controller';
import { BucketsService } from './modules/buckets/buckets.service';
import { StorageAllocatorService } from './modules/storage-allocator/storage-allocator.service';
import { UploadsController } from './modules/uploads/uploads.controller';
import { UploadsService } from './modules/uploads/uploads.service';
import { FilesController } from './modules/files/files.controller';
import { FilesService } from './modules/files/files.service';
import { SyncController } from './modules/synchronization/sync.controller';
import { SyncService } from './modules/synchronization/sync.service';
import { SyncGateway } from './modules/synchronization/sync.gateway';
import { DevicesController } from './modules/devices/devices.controller';
import { SharesController } from './modules/sharing/shares.controller';
import { AuditController } from './modules/audit/audit.controller';

@Module({
  imports: [
    JwtModule.register({}),
    BullModule.forRoot({
      connection: {
        host: process.env.REDIS_HOST ?? '127.0.0.1',
        port: Number(process.env.REDIS_PORT ?? 6379),
      },
    }),
    BullModule.registerQueue({ name: 'storage-jobs' }),
  ],
  controllers: [
    AuthController,
    StorageAccountsController,
    BucketsController,
    UploadsController,
    FilesController,
    SyncController,
    DevicesController,
    SharesController,
    AuditController,
  ],
  providers: [
    PrismaService,
    RedisService,
    JwtAuthGuard,
    AuthService,
    StorageAccountsService,
    BucketsService,
    StorageAllocatorService,
    UploadsService,
    FilesService,
    SyncService,
    SyncGateway,
  ],
})
export class AppModule {}
