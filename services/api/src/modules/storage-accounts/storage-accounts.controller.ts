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
import { createR2AccountSchema, updateR2AccountSchema } from '@clouddisk/validation';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { JwtAuthGuard, RequestUser } from '../../common/guards/jwt-auth.guard';
import { StorageAccountsService } from './storage-accounts.service';

@Controller('storage/accounts')
@UseGuards(JwtAuthGuard)
export class StorageAccountsController {
  constructor(private readonly accountsService: StorageAccountsService) {}

  @Post()
  async create(@CurrentUser() user: RequestUser, @Body() body: unknown) {
    const parsed = createR2AccountSchema.safeParse(body);
    if (!parsed.success) throw new BadRequestException(parsed.error.flatten());
    return this.accountsService.create(user.userId, parsed.data);
  }

  @Get()
  async list(@CurrentUser() user: RequestUser) {
    return this.accountsService.list(user.userId);
  }

  @Patch(':id')
  async update(
    @CurrentUser() user: RequestUser,
    @Param('id') id: string,
    @Body() body: unknown,
  ) {
    const parsed = updateR2AccountSchema.safeParse(body);
    if (!parsed.success) throw new BadRequestException(parsed.error.flatten());
    return this.accountsService.update(user.userId, id, parsed.data);
  }

  @Delete(':id')
  @HttpCode(204)
  async remove(@CurrentUser() user: RequestUser, @Param('id') id: string) {
    await this.accountsService.remove(user.userId, id);
  }

  @Post(':id/test')
  async test(@CurrentUser() user: RequestUser, @Param('id') id: string) {
    return this.accountsService.testConnection(user.userId, id);
  }
}
