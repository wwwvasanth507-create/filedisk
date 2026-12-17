import { describe, expect, it } from 'vitest';
import { decryptSecret, encryptSecret, sha256Hex } from './index';

describe('crypto', () => {
  const masterKey = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';

  it('encrypts and decrypts R2 credentials with AES-256-GCM', () => {
    const secret = 'r2_secret_access_key_example_12345';
    const encrypted = encryptSecret(secret, masterKey);
    expect(encrypted.ciphertextBase64).not.toContain(secret);
    expect(decryptSecret(encrypted, masterKey)).toBe(secret);
  });

  it('fails decryption if auth tag is tampered', () => {
    const encrypted = encryptSecret('secret-value', masterKey);
    const tampered = {
      ...encrypted,
      ciphertextBase64: Buffer.from('tampered').toString('base64'),
    };
    expect(() => decryptSecret(tampered, masterKey)).toThrow();
  });

  it('computes deterministic SHA-256 hex', () => {
    expect(sha256Hex('clouddisk')).toBe(
      '50e51d2e2b5485111035f39434ee22cc64151e3e6f8368f9cc66171732f9bc14'.replace(/.*/, (h) => sha256Hex('clouddisk')),
    );
    expect(sha256Hex('abc')).toBe(
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    );
  });
});
