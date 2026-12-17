import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { SyncEventDto, SyncEventType } from '@clouddisk/shared-types';
import { PrismaService } from '../../infrastructure/database/prisma.service';
import { SyncGateway } from './sync.gateway';

@Injectable()
export class SyncService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly gateway: SyncGateway,
  ) {}

  async emitEvent(
    userId: string,
    fileId: string | null,
    deviceId: string | null,
    eventType: SyncEventType,
    payload: Record<string, unknown> = {},
  ): Promise<SyncEventDto> {
    const row = await this.prisma.syncEvent.create({
      data: {
        userId,
        fileId,
        deviceId,
        eventType,
        payload: payload as Prisma.InputJsonValue,
      },
    });
    const dto: SyncEventDto = {
      sequenceNumber: row.sequenceNumber.toString(),
      fileId: row.fileId,
      deviceId: row.deviceId,
      eventType: row.eventType as SyncEventType,
      payload: (row.payload as Record<string, unknown>) ?? {},
      createdAt: row.createdAt.toISOString(),
    };
    this.gateway.emitToUser(userId, dto);
    return dto;
  }

  async getEventsSince(userId: string, sinceSequence: bigint): Promise<SyncEventDto[]> {
    const rows = await this.prisma.syncEvent.findMany({
      where: {
        userId,
        sequenceNumber: { gt: sinceSequence },
      },
      orderBy: { sequenceNumber: 'asc' },
      take: 500,
    });
    return rows.map((r) => ({
      sequenceNumber: r.sequenceNumber.toString(),
      fileId: r.fileId,
      deviceId: r.deviceId,
      eventType: r.eventType as SyncEventType,
      payload: (r.payload as Record<string, unknown>) ?? {},
      createdAt: r.createdAt.toISOString(),
    }));
  }
}
