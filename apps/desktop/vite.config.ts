import path from 'node:path';
import { defineConfig } from 'vite';

export default defineConfig({
  resolve: {
    alias: {
      '@clouddisk/shared-types': path.resolve(__dirname, '../../packages/shared-types/src/index.ts'),
      '@clouddisk/api-client': path.resolve(__dirname, '../../packages/api-client/src/index.ts'),
    },
  },
  server: { port: 1420, strictPort: true },
});
