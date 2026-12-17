import {
  BadRequestException,
  ConflictException,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import * as argon2 from 'argon2';
import { createHash, randomBytes } from 'node:crypto';
import { AllocationPolicy, AuthTokens, UserProfile } from '@clouddisk/shared-types';
import { PrismaService } from '../../infrastructure/database/prisma.service';

@Injectable()
export class AuthService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly jwtService: JwtService,
  ) {}

  private hashRefreshToken(token: string): string {
    return createHash('sha256').update(token).digest('hex');
  }

  private toUserProfile(user: {
    id: string;
    email: string;
    status: string;
    defaultChunkSizeBytes: bigint;
    allocationPolicy: string;
    createdAt: Date;
  }): UserProfile {
    return {
      id: user.id,
      email: user.email,
      status: user.status,
      defaultChunkSizeBytes: user.defaultChunkSizeBytes.toString(),
      allocationPolicy: user.allocationPolicy as AllocationPolicy,
      createdAt: user.createdAt.toISOString(),
    };
  }

  private async issueTokensForDevice(
    user: {
      id: string;
      email: string;
      status: string;
      defaultChunkSizeBytes: bigint;
      allocationPolicy: string;
      createdAt: Date;
    },
    deviceId: string,
  ): Promise<AuthTokens> {
    const accessToken = await this.jwtService.signAsync(
      { sub: user.id, email: user.email, deviceId },
      {
        secret: process.env.JWT_ACCESS_SECRET ?? 'change-me-dev-access-secret-min-32-chars',
        expiresIn: '15m',
      },
    );
    const refreshRaw = `${deviceId}.${randomBytes(32).toString('hex')}`;
    await this.prisma.device.update({
      where: { id: deviceId },
      data: {
        refreshTokenHash: this.hashRefreshToken(refreshRaw),
        lastSeen: new Date(),
      },
    });
    return {
      accessToken,
      refreshToken: refreshRaw,
      deviceId,
      user: this.toUserProfile(user),
    };
  }

  async register(email: string, password: string, deviceName: string, platform: string) {
    const normalized = email.trim().toLowerCase();
    const existing = await this.prisma.user.findUnique({ where: { email: normalized } });
    if (existing) {
      throw new ConflictException('Email is already registered');
    }
    const passwordHash = await argon2.hash(password, { type: argon2.argon2id });
    const user = await this.prisma.user.create({
      data: {
        email: normalized,
        passwordHash,
      },
    });
    const device = await this.prisma.device.create({
      data: {
        userId: user.id,
        deviceName,
        platform,
      },
    });
    await this.prisma.auditLog.create({
      data: {
        userId: user.id,
        deviceId: device.id,
        action: 'auth.register',
        resourceType: 'user',
        resourceId: user.id,
      },
    });
    return this.issueTokensForDevice(user, device.id);
  }

  async login(email: string, password: string, deviceName: string, platform: string) {
    const normalized = email.trim().toLowerCase();
    const user = await this.prisma.user.findUnique({ where: { email: normalized } });
    if (!user) {
      throw new UnauthorizedException('Invalid email or password');
    }
    const ok = await argon2.verify(user.passwordHash, password);
    if (!ok) {
      throw new UnauthorizedException('Invalid email or password');
    }
    const device = await this.prisma.device.create({
      data: {
        userId: user.id,
        deviceName,
        platform,
      },
    });
    await this.prisma.auditLog.create({
      data: {
        userId: user.id,
        deviceId: device.id,
        action: 'auth.login',
        resourceType: 'device',
        resourceId: device.id,
        metadata: { deviceName, platform },
      },
    });
    return this.issueTokensForDevice(user, device.id);
  }

  async refresh(refreshToken: string): Promise<AuthTokens> {
    const dotIdx = refreshToken.indexOf('.');
    if (dotIdx <= 0) throw new UnauthorizedException('Invalid refresh token');
    const deviceId = refreshToken.slice(0, dotIdx);
    const device = await this.prisma.device.findUnique({
      where: { id: deviceId },
      include: { user: true },
    });
    if (!device || device.revokedAt || !device.refreshTokenHash) {
      throw new UnauthorizedException('Session invalid or revoked');
    }
    if (device.refreshTokenHash !== this.hashRefreshToken(refreshToken)) {
      throw new UnauthorizedException('Refresh token mismatch');
    }
    return this.issueTokensForDevice(device.user, device.id);
  }

  async logout(userId: string, deviceId: string) {
    await this.prisma.device.updateMany({
      where: { id: deviceId, userId },
      data: { revokedAt: new Date(), refreshTokenHash: null },
    });
    await this.prisma.auditLog.create({
      data: {
        userId,
        deviceId,
        action: 'auth.logout',
        resourceType: 'device',
        resourceId: deviceId,
      },
    });
  }

  async getProfile(userId: string): Promise<UserProfile> {
    const user = await this.prisma.user.findUnique({ where: { id: userId } });
    if (!user) throw new UnauthorizedException('User not found');
    return this.toUserProfile(user);
  }

  async updateSettings(
    userId: string,
    body: { defaultChunkSizeBytes?: string; allocationPolicy?: AllocationPolicy },
  ): Promise<UserProfile> {
    const data: Record<string, unknown> = {};
    if (body.defaultChunkSizeBytes !== undefined) {
      const val = BigInt(body.defaultChunkSizeBytes);
      if (val < 1024n * 1024n) {
        throw new BadRequestException('Chunk size must be at least 1 MiB');
      }
      data.defaultChunkSizeBytes = val;
    }
    if (body.allocationPolicy !== undefined) {
      data.allocationPolicy = body.allocationPolicy;
    }
    const updated = await this.prisma.user.update({
      where: { id: userId },
      data,
    });
    await this.prisma.auditLog.create({
      data: {
        userId,
        action: 'settings.update',
        resourceType: 'user',
        resourceId: userId,
        metadata: {
          defaultChunkSizeBytes: updated.defaultChunkSizeBytes.toString(),
          allocationPolicy: updated.allocationPolicy,
        },
      },
    });
    return this.toUserProfile(updated);
  }
}
