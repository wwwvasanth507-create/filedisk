import { Injectable, OnModuleDestroy } from '@nestjs/common';
import Redis from 'ioredis';

@Injectable()
export class RedisService implements OnModuleDestroy {
  public readonly client: Redis;

  constructor() {
    this.client = new Redis({
      host: process.env.REDIS_HOST ?? '127.0.0.1',
      port: Number(process.env.REDIS_PORT ?? 6379),
      maxRetriesPerRequest: null,
      lazyConnect: true,
    });
    this.client.on('error', (err) => {
      console.error('Redis client error:', err.message);
    });
    this.client.connect().catch(() => {
      // Allow graceful startup if Redis starts right after or in unit tests
    });
  }

  async onModuleDestroy() {
    await this.client.quit().catch(() => undefined);
  }
}
