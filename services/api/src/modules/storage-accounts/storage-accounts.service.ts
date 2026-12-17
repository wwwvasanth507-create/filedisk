import { Injectable, NotFoundException } from '@nestjs/common';
import { decryptSecret, encryptSecret } from '@clouddisk/crypto';
import { AccountStatus, R2AccountDto } from '@clouddisk/shared-types';
import { R2StorageAdapter } from '@clouddisk/storage-engine';
import { PrismaService } from '../../infrastructure/database/prisma.service';

@Injectable()
export class StorageAccountsService {
  constructor(private readonly prisma: PrismaService) {}

  private get masterKey(): string {
    return (
      process.env.CLOUDDISK_MASTER_KEY ??
      '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef'
    );
  }

  private toDto(account: {
    id: string;
    name: string;
    accountId: string;
    endpoint: string;
    status: string;
    createdAt: Date;
    _count?: { buckets: number };
  }): R2AccountDto {
    return {
      id: account.id,
      name: account.name,
      accountId: account.accountId,
      endpoint: account.endpoint,
      status: account.status as AccountStatus,
      createdAt: account.createdAt.toISOString(),
      bucketCount: account._count?.buckets,
    };
  }

  async create(
    userId: string,
    input: {
      name: string;
      accountId: string;
      endpoint: string;
      accessKeyId: string;
      secretAccessKey: string;
    },
  ): Promise<R2AccountDto> {
    const encAccess = encryptSecret(input.accessKeyId, this.masterKey);
    const encSecret = encryptSecret(input.secretAccessKey, this.masterKey);

    const created = await this.prisma.r2Account.create({
      data: {
        userId,
        name: input.name,
        accountId: input.accountId,
        endpoint: input.endpoint,
        encryptedAccessKey: encAccess.ciphertextBase64,
        accessKeyIv: encAccess.ivBase64,
        accessKeyTag: encAccess.tagBase64,
        encryptedSecretKey: encSecret.ciphertextBase64,
        secretKeyIv: encSecret.ivBase64,
        secretKeyTag: encSecret.tagBase64,
      },
      include: { _count: { select: { buckets: true } } },
    });

    await this.prisma.auditLog.create({
      data: {
        userId,
        action: 'storage.account.create',
        resourceType: 'r2_account',
        resourceId: created.id,
        metadata: { name: created.name, accountId: created.accountId },
      },
    });

    return this.toDto(created);
  }

  async list(userId: string): Promise<R2AccountDto[]> {
    const accounts = await this.prisma.r2Account.findMany({
      where: { userId },
      orderBy: { createdAt: 'asc' },
      include: { _count: { select: { buckets: true } } },
    });
    return accounts.map((a) => this.toDto(a));
  }

  async update(
    userId: string,
    id: string,
    input: Partial<{
      name: string;
      accountId: string;
      endpoint: string;
      accessKeyId: string;
      secretAccessKey: string;
      status: string;
    }>,
  ): Promise<R2AccountDto> {
    const existing = await this.prisma.r2Account.findFirst({ where: { id, userId } });
    if (!existing) throw new NotFoundException('R2 account not found');

    const data: Record<string, unknown> = {};
    if (input.name !== undefined) data.name = input.name;
    if (input.accountId !== undefined) data.accountId = input.accountId;
    if (input.endpoint !== undefined) data.endpoint = input.endpoint;
    if (input.status !== undefined) data.status = input.status;
    if (input.accessKeyId !== undefined) {
      const enc = encryptSecret(input.accessKeyId, this.masterKey);
      data.encryptedAccessKey = enc.ciphertextBase64;
      data.accessKeyIv = enc.ivBase64;
      data.accessKeyTag = enc.tagBase64;
    }
    if (input.secretAccessKey !== undefined) {
      const enc = encryptSecret(input.secretAccessKey, this.masterKey);
      data.encryptedSecretKey = enc.ciphertextBase64;
      data.secretKeyIv = enc.ivBase64;
      data.secretKeyTag = enc.tagBase64;
    }

    const updated = await this.prisma.r2Account.update({
      where: { id },
      data,
      include: { _count: { select: { buckets: true } } },
    });
    return this.toDto(updated);
  }

  async remove(userId: string, id: string): Promise<void> {
    const existing = await this.prisma.r2Account.findFirst({ where: { id, userId } });
    if (!existing) throw new NotFoundException('R2 account not found');
    await this.prisma.r2Account.update({
      where: { id },
      data: { status: 'disconnected' },
    });
    await this.prisma.bucket.updateMany({
      where: { r2AccountId: id },
      data: { status: 'disconnected', enabled: false },
    });
    await this.prisma.auditLog.create({
      data: {
        userId,
        action: 'storage.account.disconnect',
        resourceType: 'r2_account',
        resourceId: id,
      },
    });
  }

  async getAdapterForAccount(r2AccountId: string): Promise<R2StorageAdapter> {
    const account = await this.prisma.r2Account.findUnique({ where: { id: r2AccountId } });
    if (!account) throw new NotFoundException('R2 account not found');

    const accessKeyId = decryptSecret(
      {
        ciphertextBase64: account.encryptedAccessKey,
        ivBase64: account.accessKeyIv,
        tagBase64: account.accessKeyTag,
      },
      this.masterKey,
    );
    const secretAccessKey = decryptSecret(
      {
        ciphertextBase64: account.encryptedSecretKey,
        ivBase64: account.secretKeyIv,
        tagBase64: account.secretKeyTag,
      },
      this.masterKey,
    );

    return new R2StorageAdapter({
      endpoint: account.endpoint,
      accessKeyId,
      secretAccessKey,
      forcePathStyle: true,
    });
  }

  async testConnection(userId: string, id: string) {
    const account = await this.prisma.r2Account.findFirst({ where: { id, userId } });
    if (!account) throw new NotFoundException('R2 account not found');
    const adapter = await this.getAdapterForAccount(id);
    try {
      const result = await adapter.testConnection();
      await this.prisma.r2Account.update({ where: { id }, data: { status: 'active' } });
      return result;
    } catch (err) {
      await this.prisma.r2Account.update({ where: { id }, data: { status: 'error' } });
      throw err;
    }
  }
}
