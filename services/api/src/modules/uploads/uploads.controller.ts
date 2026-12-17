import {
  BadRequestException,
  Body,
  Controller,
  Get,
  HttpCode,
  Param,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { Request } from 'express';
import { completeChunkSchema, initUploadSchema, nextChunkSchema } from '@clouddisk/validation';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { JwtAuthGuard, RequestUser } from '../../common/guards/jwt-auth.guard';
import { UploadsService } from './uploads.service';

@Controller('uploads')
@UseGuards(JwtAuthGuard)
export class UploadsController {
  constructor(private readonly uploadsService: UploadsService) {}

  @Get()
  async list(@CurrentUser() user: RequestUser) {
    return this.uploadsService.listJobs(user.userId);
  }

  @Post('init')
  async init(@CurrentUser() user: RequestUser, @Body() body: unknown) {
    const parsed = initUploadSchema.safeParse(body);
    if (!parsed.success) throw new BadRequestException(parsed.error.flatten());
    return this.uploadsService.initUpload(user.userId, user.deviceId, parsed.data);
  }

  @Post(':id/next-chunk')
  async nextChunk(
    @CurrentUser() user: RequestUser,
    @Param('id') id: string,
    @Body() body: unknown,
  ) {
    const parsed = nextChunkSchema.safeParse(body);
    if (!parsed.success) throw new BadRequestException(parsed.error.flatten());
    return this.uploadsService.nextChunk(
      user.userId,
      id,
      parsed.data.chunkIndex,
      parsed.data.sizeBytes,
    );
  }

  @Post(':id/proxy-chunk/:chunkIndex')
  async proxyChunk(
    @CurrentUser() user: RequestUser,
    @Param('id') id: string,
    @Param('chunkIndex') chunkIndex: string,
    @Query('reservationId') reservationId: string,
    @Req() req: Request,
  ) {
    if (!reservationId) throw new BadRequestException('reservationId query param required');
    const body = req.body;
    const buf = Buffer.isBuffer(body) ? body : Buffer.from(body ?? '');
    return this.uploadsService.proxyUploadChunk(
      user.userId,
      id,
      Number(chunkIndex),
      reservationId,
      buf,
    );
  }

  @Post(':id/complete-chunk')
  async completeChunk(
    @CurrentUser() user: RequestUser,
    @Param('id') id: string,
    @Body() body: unknown,
  ) {
    const parsed = completeChunkSchema.safeParse(body);
    if (!parsed.success) throw new BadRequestException(parsed.error.flatten());
    return this.uploadsService.completeChunk(user.userId, id, parsed.data);
  }

  @Get(':id/status')
  async status(@CurrentUser() user: RequestUser, @Param('id') id: string) {
    return this.uploadsService.getStatus(user.userId, id);
  }

  @Post(':id/pause')
  async pause(@CurrentUser() user: RequestUser, @Param('id') id: string) {
    return this.uploadsService.pause(user.userId, id);
  }

  @Post(':id/resume')
  async resume(@CurrentUser() user: RequestUser, @Param('id') id: string) {
    return this.uploadsService.resume(user.userId, id);
  }

  @Post(':id/cancel')
  @HttpCode(204)
  async cancel(@CurrentUser() user: RequestUser, @Param('id') id: string) {
    await this.uploadsService.cancel(user.userId, id);
  }

  @Post(':id/complete')
  async complete(
    @CurrentUser() user: RequestUser,
    @Param('id') id: string,
    @Body() body: { checksumSha256?: string },
  ) {
    return this.uploadsService.complete(
      user.userId,
      user.deviceId,
      id,
      body?.checksumSha256,
    );
  }
}
