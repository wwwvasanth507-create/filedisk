import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  Headers,
  HttpCode,
  Param,
  Patch,
  Post,
  Query,
  Res,
  UseGuards,
} from '@nestjs/common';
import { Response } from 'express';
import { createFolderSchema, updateFileSchema } from '@clouddisk/validation';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { JwtAuthGuard, RequestUser } from '../../common/guards/jwt-auth.guard';
import { FilesService } from './files.service';

@Controller('files')
@UseGuards(JwtAuthGuard)
export class FilesController {
  constructor(private readonly filesService: FilesService) {}

  @Get()
  async list(
    @CurrentUser() user: RequestUser,
    @Query('parentId') parentId?: string,
    @Query('includeDeleted') includeDeleted?: string,
    @Query('search') search?: string,
  ) {
    return this.filesService.list(
      user.userId,
      parentId === undefined ? null : parentId || null,
      includeDeleted === 'true',
      search,
    );
  }

  @Post('folders')
  async createFolder(@CurrentUser() user: RequestUser, @Body() body: unknown) {
    const parsed = createFolderSchema.safeParse(body);
    if (!parsed.success) throw new BadRequestException(parsed.error.flatten());
    return this.filesService.createFolder(
      user.userId,
      user.deviceId,
      parsed.data.name,
      parsed.data.parentId ?? null,
    );
  }

  @Patch(':id')
  async update(
    @CurrentUser() user: RequestUser,
    @Param('id') id: string,
    @Body() body: unknown,
  ) {
    const parsed = updateFileSchema.safeParse(body);
    if (!parsed.success) throw new BadRequestException(parsed.error.flatten());
    return this.filesService.update(user.userId, user.deviceId, id, parsed.data);
  }

  @Delete(':id')
  @HttpCode(204)
  async remove(
    @CurrentUser() user: RequestUser,
    @Param('id') id: string,
    @Query('soft') soft?: string,
  ) {
    await this.filesService.softDelete(user.userId, user.deviceId, id, soft === 'true');
  }

  @Post(':id/restore')
  async restore(@CurrentUser() user: RequestUser, @Param('id') id: string) {
    return this.filesService.restore(user.userId, user.deviceId, id);
  }

  @Get(':id/metadata')
  async metadata(@CurrentUser() user: RequestUser, @Param('id') id: string) {
    return this.filesService.getMetadata(user.userId, id);
  }

  @Get(':id/download')
  async download(@CurrentUser() user: RequestUser, @Param('id') id: string) {
    return this.filesService.createDownloadSession(user.userId, id);
  }

  @Get(':id/stream')
  async stream(
    @CurrentUser() user: RequestUser,
    @Param('id') id: string,
    @Headers('range') rangeHeader: string | undefined,
    @Res() res: Response,
  ) {
    const { file } = await this.filesService.getMetadata(user.userId, id);
    const total = BigInt(file.sizeBytes);

    if (total === 0n) {
      res.status(200).setHeader('Content-Length', '0').send(Buffer.alloc(0));
      return;
    }

    let start = 0n;
    let end = total - 1n;
    let statusCode = 200;

    if (rangeHeader && rangeHeader.startsWith('bytes=')) {
      const [rawStart, rawEnd] = rangeHeader.replace('bytes=', '').split('-');
      start = rawStart ? BigInt(rawStart) : 0n;
      end = rawEnd ? BigInt(rawEnd) : total - 1n;
      if (end >= total) end = total - 1n;
      statusCode = 206;
    }

    const result = await this.filesService.readByteRange(user.userId, id, start, end);
    res.status(statusCode);
    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('Content-Type', result.mimeType);
    res.setHeader('Content-Length', String(result.buffer.byteLength));
    if (statusCode === 206) {
      res.setHeader('Content-Range', `bytes ${start}-${end}/${total}`);
    }
    res.send(result.buffer);
  }

  @Post(':id/lock')
  async acquireLock(
    @CurrentUser() user: RequestUser,
    @Param('id') id: string,
    @Body() body: { ttlSeconds?: number },
  ) {
    return this.filesService.acquireLock(user.userId, user.deviceId, id, body?.ttlSeconds ?? 120);
  }

  @Delete(':id/lock')
  @HttpCode(204)
  async releaseLock(@CurrentUser() user: RequestUser, @Param('id') id: string) {
    await this.filesService.releaseLock(user.userId, user.deviceId, id);
  }

  @Get(':id/versions')
  async versions(@CurrentUser() user: RequestUser, @Param('id') id: string) {
    return this.filesService.listVersions(user.userId, id);
  }
}
