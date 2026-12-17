import {
  OnGatewayConnection,
  WebSocketGateway,
  WebSocketServer,
} from '@nestjs/websockets';
import { JwtService } from '@nestjs/jwt';
import { Server, Socket } from 'socket.io';
import { SyncEventDto } from '@clouddisk/shared-types';

@WebSocketGateway({
  cors: { origin: '*' },
  namespace: '/sync',
})
export class SyncGateway implements OnGatewayConnection {
  @WebSocketServer()
  server!: Server;

  constructor(private readonly jwtService: JwtService) {}

  async handleConnection(client: Socket) {
    try {
      const token =
        (client.handshake.auth?.token as string | undefined) ??
        (client.handshake.headers.authorization?.replace(/^Bearer\s+/i, '') ?? undefined);
      if (!token) {
        client.disconnect(true);
        return;
      }
      const payload = await this.jwtService.verifyAsync<{ sub: string }>(token, {
        secret: process.env.JWT_ACCESS_SECRET ?? 'change-me-dev-access-secret-min-32-chars',
      });
      await client.join(`user:${payload.sub}`);
    } catch {
      client.disconnect(true);
    }
  }

  emitToUser(userId: string, event: SyncEventDto) {
    this.server?.to(`user:${userId}`).emit('sync:event', event);
  }

  emitUploadProgress(
    userId: string,
    progress: { jobId: string; fileId: string; completedBytes: string; totalBytes: string; status: string },
  ) {
    this.server?.to(`user:${userId}`).emit('upload:progress', progress);
  }
}
