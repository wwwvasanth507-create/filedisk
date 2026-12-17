import 'dotenv/config';
import { NestFactory } from '@nestjs/core';
import * as express from 'express';
import { AppModule } from './app.module';

// Ensure BigInt JSON serialization never crashes anywhere
(BigInt.prototype as unknown as { toJSON: () => string }).toJSON = function () {
  return this.toString();
};

async function bootstrap() {
  const app = await NestFactory.create(AppModule);
  app.use(express.raw({ type: 'application/octet-stream', limit: '300mb' }));
  const prefix = process.env.API_PREFIX ?? 'v1';
  app.setGlobalPrefix(prefix);
  app.enableCors({
    origin: true,
    credentials: true,
  });
  const port = Number(process.env.API_PORT ?? 3001);
  await app.listen(port);
  console.log(`CloudDisk API listening on http://localhost:${port}/${prefix}`);
}

bootstrap();
