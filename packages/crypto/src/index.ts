import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';

export interface EncryptedPayload {
  ciphertextBase64: string;
  ivBase64: string;
  tagBase64: string;
}

export function parseMasterKey(hexOrUtf8: string): Buffer {
  if (/^[0-9a-fA-F]{64}$/.test(hexOrUtf8)) {
    return Buffer.from(hexOrUtf8, 'hex');
  }
  return createHash('sha256').update(hexOrUtf8, 'utf8').digest();
}

export function encryptSecret(plaintext: string, masterKeyInput: string): EncryptedPayload {
  const key = parseMasterKey(masterKeyInput);
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return {
    ciphertextBase64: encrypted.toString('base64'),
    ivBase64: iv.toString('base64'),
    tagBase64: tag.toString('base64'),
  };
}

export function decryptSecret(payload: EncryptedPayload, masterKeyInput: string): string {
  const key = parseMasterKey(masterKeyInput);
  const decipher = createDecipheriv(
    'aes-256-gcm',
    key,
    Buffer.from(payload.ivBase64, 'base64'),
  );
  decipher.setAuthTag(Buffer.from(payload.tagBase64, 'base64'));
  const decrypted = Buffer.concat([
    decipher.update(Buffer.from(payload.ciphertextBase64, 'base64')),
    decipher.final(),
  ]);
  return decrypted.toString('utf8');
}

export function sha256Hex(data: Buffer | Uint8Array | string): string {
  return createHash('sha256').update(data).digest('hex');
}

export function randomTokenHex(bytes = 24): string {
  return randomBytes(bytes).toString('hex');
}
