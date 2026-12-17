import {
  BadRequestException,
  Body,
  Controller,
  Get,
  HttpCode,
  Patch,
  Post,
  UseGuards,
} from '@nestjs/common';
import { loginSchema, registerSchema, updateSettingsSchema } from '@clouddisk/validation';
import { AuthService } from './auth.service';
import { JwtAuthGuard, RequestUser } from '../../common/guards/jwt-auth.guard';
import { CurrentUser } from '../../common/decorators/current-user.decorator';

@Controller('auth')
export class AuthController {
  constructor(private readonly authService: AuthService) {}

  @Post('register')
  async register(@Body() body: unknown) {
    const parsed = registerSchema.safeParse(body);
    if (!parsed.success) throw new BadRequestException(parsed.error.flatten());
    return this.authService.register(
      parsed.data.email,
      parsed.data.password,
      parsed.data.deviceName,
      parsed.data.platform,
    );
  }

  @Post('login')
  @HttpCode(200)
  async login(@Body() body: unknown) {
    const parsed = loginSchema.safeParse(body);
    if (!parsed.success) throw new BadRequestException(parsed.error.flatten());
    return this.authService.login(
      parsed.data.email,
      parsed.data.password,
      parsed.data.deviceName,
      parsed.data.platform,
    );
  }

  @Post('refresh')
  @HttpCode(200)
  async refresh(@Body() body: { refreshToken?: string }) {
    if (!body?.refreshToken) throw new BadRequestException('refreshToken is required');
    return this.authService.refresh(body.refreshToken);
  }

  @Post('logout')
  @HttpCode(204)
  @UseGuards(JwtAuthGuard)
  async logout(@CurrentUser() user: RequestUser) {
    await this.authService.logout(user.userId, user.deviceId);
  }

  @Get('me')
  @UseGuards(JwtAuthGuard)
  async me(@CurrentUser() user: RequestUser) {
    return this.authService.getProfile(user.userId);
  }

  @Patch('settings')
  @UseGuards(JwtAuthGuard)
  async updateSettings(@CurrentUser() user: RequestUser, @Body() body: unknown) {
    const parsed = updateSettingsSchema.safeParse(body);
    if (!parsed.success) throw new BadRequestException(parsed.error.flatten());
    return this.authService.updateSettings(user.userId, {
      defaultChunkSizeBytes: parsed.data.defaultChunkSizeBytes?.toString(),
      allocationPolicy: parsed.data.allocationPolicy,
    });
  }
}
