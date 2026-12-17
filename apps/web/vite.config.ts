import path from 'node:path';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
  resolve: {
    alias: {
      '@clouddisk/shared-types': path.resolve(__dirname, '../../packages/shared-types/src/index.ts'),
      '@clouddisk/chunk-protocol': path.resolve(__dirname, '../../packages/chunk-protocol/src/index.ts'),
      '@clouddisk/file-manifest': path.resolve(__dirname, '../../packages/file-manifest/src/index.ts'),
      '@clouddisk/api-client': path.resolve(__dirname, '../../packages/api-client/src/index.ts'),
    },
  },
  server: {
    port: 5173,
    proxy: {
      '/v1': {
        target: 'http://127.0.0.1:3001',
        changeOrigin: true,
      },
      '/socket.io': {
        target: 'http://127.0.0.1:3001',
        ws: true,
      },
    },
  },
});
