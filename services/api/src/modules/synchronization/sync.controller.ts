import { Controller, Get, Query, UseGuards } from '@nestjs/common';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { JwtAuthGuard, RequestUser } from '../../common/guards/jwt-auth.guard';
import { SyncService } from './sync.service';

@Controller('sync')
@UseGuards(JwtAuthGuard)
export class SyncController {
  constructor(private readonly syncService: SyncService) {}

  @Get('events')
  async events(@CurrentUser() user: RequestUser, @Query('since') since = '0') {
    const seq = BigInt(since || '0');
    return this.syncService.getEventsSince(user.userId, seq);
  }
}
