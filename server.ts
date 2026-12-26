import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createStandaloneAgentApiService } from './packages/agent-core/src/api/service/index.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT ?? '3000') || 3000;
const HOST = process.env.HOST ?? '0.0.0.0';
const IS_PROD = process.env.NODE_ENV === 'production';

async function main(): Promise<void> {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', true);

  // Boot the real @harness/agent-core HTTP/SSE service in-process (no mocks).
  const apiService = await createStandaloneAgentApiService({
    workspaceDir: process.env.AGENT_WORKSPACE_DIR || __dirname,
    stateDir: process.env.AGENT_STATE_DIR || path.join(__dirname, '.agent-state'),
    docsDir: path.join(__dirname, 'packages/agent-core/api/frontend/content'),
  });

  // Forward /health and /v1/* BEFORE any Express body parser so the API service
  // owns raw streaming bodies, size limits, Bearer auth, CORS, and SSE frames.
  const isApiPath = (rawUrl?: string): boolean => {
    const pathname = (rawUrl || '/').split('?')[0]?.replace(/\/{2,}/g, '/') || '/';
    return pathname === '/health' || pathname === '/v1' || pathname.startsWith('/v1/');
  };

  app.use((req, res, next) => {
    if (isApiPath(req.originalUrl || req.url)) {
      void apiService.handleRequest(req, res);
      return;
    }
    next();
  });

  if (!IS_PROD) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      root: __dirname,
      appType: 'spa',
      server: {
        middlewareMode: true,
        allowedHosts: true,
        hmr: process.env.DISABLE_HMR !== 'true',
        watch: process.env.DISABLE_HMR === 'true' ? null : {},
      },
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(__dirname, 'dist');
    const indexHtml = path.join(distDir, 'index.html');
    app.use(express.static(distDir));
    app.get('*', (req, res, next) => {
      if (isApiPath(req.originalUrl || req.url)) {
        res.status(404).json({ error: { message: 'API route not found', type: 'not_found_error' } });
        return;
      }
      if (!fs.existsSync(indexHtml)) {
        next();
        return;
      }
      res.sendFile(indexHtml);
    });
  }

  const server = app.listen(PORT, HOST, () => {
    process.stdout.write(`Agent Workspace + @harness/agent-core API listening on http://${HOST}:${PORT}\n`);
  });

  const shutdown = (): void => {
    server.close(() => {
      void apiService.stop().finally(() => process.exit(0));
    });
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
}

main().catch((err) => {
  process.stderr.write(`Failed to start server: ${err instanceof Error ? err.stack ?? err.message : String(err)}\n`);
  process.exit(1);
});
