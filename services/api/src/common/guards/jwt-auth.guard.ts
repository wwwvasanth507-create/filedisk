import {
  CanActivate,
  ExecutionContext,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { PrismaService } from '../../infrastructure/database/prisma.service';

export interface RequestUser {
  userId: string;
  email: string;
  deviceId: string;
}

@Injectable()
export class JwtAuthGuard implements CanActivate {
  constructor(
    private readonly jwtService: JwtService,
    private readonly prisma: PrismaService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest();
    const authHeader: string | undefined = req.headers['authorization'];
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      throw new UnauthorizedException('Missing bearer token');
    }
    const token = authHeader.slice(7);
    try {
      const payload = await this.jwtService.verifyAsync<{
        sub: string;
        email: string;
        deviceId: string;
      }>(token, {
        secret: process.env.JWT_ACCESS_SECRET ?? 'change-me-dev-access-secret-min-32-chars',
      });
      if (payload.deviceId) {
        const device = await this.prisma.device.findUnique({
          where: { id: payload.deviceId },
          select: { revokedAt: true },
        });
        if (!device || device.revokedAt) {
          throw new UnauthorizedException('Device session revoked');
        }
      }
      req.user = {
        userId: payload.sub,
        email: payload.email,
        deviceId: payload.deviceId,
      } satisfies RequestUser;
      return true;
    } catch {
      throw new UnauthorizedException('Invalid or expired access token');
    }
  }
}
