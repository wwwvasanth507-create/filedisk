import { Controller, Delete, Get, HttpCode, NotFoundException, Param, UseGuards } from '@nestjs/common';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { JwtAuthGuard, RequestUser } from '../../common/guards/jwt-auth.guard';
import { PrismaService } from '../../infrastructure/database/prisma.service';

@Controller('devices')
@UseGuards(JwtAuthGuard)
export class DevicesController {
  constructor(private readonly prisma: PrismaService) {}

  @Get()
  async list(@CurrentUser() user: RequestUser) {
    const devices = await this.prisma.device.findMany({
      where: { userId: user.userId },
      orderBy: { lastSeen: 'desc' },
    });
    return devices.map((d) => ({
      id: d.id,
      deviceName: d.deviceName,
      platform: d.platform,
      lastSeen: d.lastSeen.toISOString(),
      revokedAt: d.revokedAt?.toISOString() ?? null,
    }));
  }

  @Delete(':id')
  @HttpCode(204)
  async revoke(@CurrentUser() user: RequestUser, @Param('id') id: string) {
    const device = await this.prisma.device.findFirst({ where: { id, userId: user.userId } });
    if (!device) throw new NotFoundException('Device not found');
    await this.prisma.device.update({
      where: { id },
      data: { revokedAt: new Date(), refreshTokenHash: null },
    });
  }
}
