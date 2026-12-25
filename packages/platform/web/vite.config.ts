import react from '@vitejs/plugin-react';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const target = process.env.VITE_API_TARGET || 'http://127.0.0.1:8787';
const apiProxy = {
  '/v1': { target, changeOrigin: true },
  '/health': { target, changeOrigin: true },
};

export default defineConfig({
  plugins: [react()],
  resolve: {
    // The docs portal lives in agent-core; resolve its imports from this package.
    dedupe: ['react', 'react-dom', 'lucide-react'],
    alias: {
      '@docs': path.resolve(__dirname, '../../agent-core/api/frontend/src'),
    },
  },
  server: { proxy: apiProxy },
  preview: { proxy: apiProxy },
});
