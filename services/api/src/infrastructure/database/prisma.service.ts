import { Injectable, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';

@Injectable()
export class PrismaService extends PrismaClient implements OnModuleInit, OnModuleDestroy {
  async onModuleInit() {
    await this.$connect();
    // Ensure database-level CHECK constraints exist as specified in architecture Section 4.3
    await this.$executeRawUnsafe(`
      DO $$
      BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'buckets_capacity_positive') THEN
          ALTER TABLE buckets ADD CONSTRAINT buckets_capacity_positive CHECK (capacity_bytes > 0);
        END IF;
        IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'buckets_used_nonneg') THEN
          ALTER TABLE buckets ADD CONSTRAINT buckets_used_nonneg CHECK (used_bytes >= 0);
        END IF;
        IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'buckets_reserved_nonneg') THEN
          ALTER TABLE buckets ADD CONSTRAINT buckets_reserved_nonneg CHECK (reserved_bytes >= 0);
        END IF;
      END $$;
    `);
  }

  async onModuleDestroy() {
    await this.$disconnect();
  }
}
