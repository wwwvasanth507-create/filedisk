import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  Patch,
  Post,
  UseGuards,
} from '@nestjs/common';
import { createBucketSchema, updateBucketSchema } from '@clouddisk/validation';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { JwtAuthGuard, RequestUser } from '../../common/guards/jwt-auth.guard';
import { BucketsService } from './buckets.service';

@Controller('storage')
@UseGuards(JwtAuthGuard)
export class BucketsController {
  constructor(private readonly bucketsService: BucketsService) {}

  @Get('summary')
  async summary(@CurrentUser() user: RequestUser) {
    return this.bucketsService.getSummary(user.userId);
  }

  @Post('buckets')
  async register(@CurrentUser() user: RequestUser, @Body() body: unknown) {
    const parsed = createBucketSchema.safeParse(body);
    if (!parsed.success) throw new BadRequestException(parsed.error.flatten());
    return this.bucketsService.register(user.userId, parsed.data);
  }

  @Get('buckets')
  async list(@CurrentUser() user: RequestUser) {
    return this.bucketsService.list(user.userId);
  }

  @Patch('buckets/:id')
  async update(
    @CurrentUser() user: RequestUser,
    @Param('id') id: string,
    @Body() body: unknown,
  ) {
    const parsed = updateBucketSchema.safeParse(body);
    if (!parsed.success) throw new BadRequestException(parsed.error.flatten());
    return this.bucketsService.update(user.userId, id, parsed.data);
  }

  @Delete('buckets/:id')
  @HttpCode(204)
  async remove(@CurrentUser() user: RequestUser, @Param('id') id: string) {
    await this.bucketsService.removeSafely(user.userId, id);
  }

  @Post('buckets/:id/migrate')
  async migrate(
    @CurrentUser() user: RequestUser,
    @Param('id') id: string,
    @Body() body: { targetBucketId?: string },
  ) {
    return this.bucketsService.triggerMigration(user.userId, id, body?.targetBucketId);
  }
}
