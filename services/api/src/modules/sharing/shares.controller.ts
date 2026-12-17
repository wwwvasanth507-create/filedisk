import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  NotFoundException,
  Param,
  Post,
  UnauthorizedException,
  UseGuards,
} from '@nestjs/common';
import * as argon2 from 'argon2';
import { randomTokenHex } from '@clouddisk/crypto';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { JwtAuthGuard, RequestUser } from '../../common/guards/jwt-auth.guard';
import { PrismaService } from '../../infrastructure/database/prisma.service';
import { FilesService } from '../files/files.service';

@Controller('shares')
export class SharesController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly filesService: FilesService,
  ) {}

  @Get()
  @UseGuards(JwtAuthGuard)
  async list(@CurrentUser() user: RequestUser) {
    const shares = await this.prisma.shareLink.findMany({
      where: { file: { userId: user.userId } },
      include: { file: { select: { name: true } } },
      orderBy: { createdAt: 'desc' },
    });
    return shares.map((s) => ({
      id: s.id,
      fileId: s.fileId,
      fileName: s.file.name,
      token: s.token,
      expiresAt: s.expiresAt?.toISOString() ?? null,
      hasPassword: Boolean(s.passwordHash),
      maxDownloads: s.maxDownloads,
      downloadCount: s.downloadCount,
    }));
  }

  @Post(':fileId')
  @UseGuards(JwtAuthGuard)
  async create(
    @CurrentUser() user: RequestUser,
    @Param('fileId') fileId: string,
    @Body() body: { expiresInHours?: number; password?: string; maxDownloads?: number },
  ) {
    const file = await this.prisma.fileNode.findFirst({
      where: { id: fileId, userId: user.userId, status: 'active' },
    });
    if (!file) throw new NotFoundException('File not found');

    const token = randomTokenHex(16);
    const passwordHash = body.password
      ? await argon2.hash(body.password, { type: argon2.argon2id })
      : null;
    const expiresAt = body.expiresInHours
      ? new Date(Date.now() + body.expiresInHours * 3600 * 1000)
      : null;

    const share = await this.prisma.shareLink.create({
      data: {
        fileId,
        token,
        passwordHash,
        expiresAt,
        maxDownloads: body.maxDownloads ?? null,
      },
    });
    return {
      id: share.id,
      token: share.token,
      shareUrl: `/v1/shares/public/${share.token}`,
    };
  }

  @Delete(':id')
  @UseGuards(JwtAuthGuard)
  @HttpCode(204)
  async remove(@CurrentUser() user: RequestUser, @Param('id') id: string) {
    const share = await this.prisma.shareLink.findFirst({
      where: { id, file: { userId: user.userId } },
    });
    if (!share) throw new NotFoundException('Share link not found');
    await this.prisma.shareLink.delete({ where: { id } });
  }

  @Post('public/:token/access')
  @HttpCode(200)
  async accessPublic(
    @Param('token') token: string,
    @Body() body: { password?: string },
  ) {
    const share = await this.prisma.shareLink.findUnique({
      where: { token },
      include: { file: true },
    });
    if (!share) throw new NotFoundException('Share link not found');
    if (share.expiresAt && share.expiresAt < new Date()) {
      throw new BadRequestException('Share link expired');
    }
    if (share.maxDownloads !== null && share.downloadCount >= share.maxDownloads) {
      throw new BadRequestException('Share download limit reached');
    }
    if (share.passwordHash) {
      if (!body?.password || !(await argon2.verify(share.passwordHash, body.password))) {
        throw new UnauthorizedException('Invalid share password');
      }
    }
    await this.prisma.shareLink.update({
      where: { id: share.id },
      data: { downloadCount: { increment: 1 } },
    });
    return this.filesService.createDownloadSession(share.file.userId, share.fileId);
  }
}
