import { CloudDiskApiClient } from '@clouddisk/api-client';

const API_BASE = '/v1';
const TOKEN_KEY = 'clouddisk_tokens_v1';

export const api = new CloudDiskApiClient(API_BASE);

export function loadSavedSession(): { accessToken: string; refreshToken: string; deviceId: string } | null {
  try {
    const raw = localStorage.getItem(TOKEN_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (parsed?.accessToken && parsed?.refreshToken) {
      api.setTokens(parsed.accessToken, parsed.refreshToken);
      return parsed;
    }
  } catch {
    // ignore corrupt storage
  }
  return null;
}

export function saveSession(accessToken: string, refreshToken: string, deviceId: string) {
  api.setTokens(accessToken, refreshToken);
  localStorage.setItem(TOKEN_KEY, JSON.stringify({ accessToken, refreshToken, deviceId }));
}

export function clearSession() {
  api.setTokens(null, null);
  localStorage.removeItem(TOKEN_KEY);
}

export function formatBytes(bytesInput: string | number | bigint): string {
  const bytes = typeof bytesInput === 'bigint' ? Number(bytesInput) : Number(bytesInput || 0);
  if (bytes === 0) return '0 B';
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB'];
  const i = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
  const val = bytes / Math.pow(1024, i);
  return `${val.toFixed(i === 0 ? 0 : 2)} ${units[i]}`;
}
