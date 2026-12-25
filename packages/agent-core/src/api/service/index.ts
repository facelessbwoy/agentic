/**
 * Zero-framework-bloat OpenAI-compatible HTTP/SSE API Service for `@harness/agent-core`.
 *
 * Endpoints:
 * - `POST   /v1/chat/completions`
 * - `GET    /v1/models`
 * - `GET    /v1/sessions/:sessionId`
 * - `POST   /v1/sessions/:sessionId/resume`
 * - `GET    /v1/extensions/plugins`
 * - `POST   /v1/extensions/plugins`
 * - `DELETE /v1/extensions/plugins/:pluginId`
 * - `GET    /v1/extensions/skills`
 * - `POST   /v1/extensions/skills`
 * - `DELETE /v1/extensions/skills/:skillId`
 * - `GET    /v1/docs/manifest`
 * - `GET    /v1/docs/page/:slug`
 * - `POST   /v1/heartbeat`
 * - `GET    /health`
 */

import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  SubagentRegistry,
  createSpawnAgentTool,
} from '../../coordinator/index.js';
import { loadLocalEnv } from '../../loop/envLoader.js';
import { AgentEngine } from '../../loop/index.js';
import {
  NvidiaNimProvider,
  OpenAIProvider,
  ProviderRegistry,
} from '../../providers/index.js';
import {
  LocalExecutionEnvironment,
  createDefaultToolRegistry,
} from '../../tools/index.js';
import {
  ApiHttpError,
  DEFAULT_MAX_BODY_BYTES,
  applyHeaders,
  authenticateBearerRequest,
  buildCorsHeaders,
  sendErrorEnvelope,
} from './middleware.js';
import { handleChatCompletionsRoute } from './routes/chat.js';
import { handleDocsManifestRoute, handleDocsPageRoute } from './routes/docs.js';
import {
  handleCreatePluginRoute,
  handleCreateSkillRoute,
  handleDeletePluginRoute,
  handleDeleteSkillRoute,
  handleListPluginsRoute,
  handleListSkillsRoute,
} from './routes/extensions.js';
import { handleHealthRoute, handleHeartbeatRoute } from './routes/heartbeat.js';
import { handleModelsListRoute } from './routes/models.js';
import {
  handleGetSessionRoute,
  handleResumeSessionRoute,
} from './routes/sessions.js';
import type {
  AgentApiService,
  AgentApiServiceContext,
  AgentApiServiceOptions,
} from './types.js';

export * from './types.js';
export * from './middleware.js';
export * from './openaiMapper.js';
export { parseDocsFrontmatterMeta } from './routes/docs.js';

const DEFAULT_DOCS_DIR = fileURLToPath(
  new URL('../../../api/frontend/content', import.meta.url),
);

function decodePathParam(raw: string, paramName: string): string {
  try {
    const decoded = decodeURIComponent(raw).trim();
    if (!decoded) {
      throw new ApiHttpError(400, `Missing "${paramName}" path parameter.`, {
        param: paramName,
      });
    }
    return decoded;
  } catch (err) {
    if (err instanceof ApiHttpError) throw err;
    throw new ApiHttpError(400, `Malformed URL parameter "${paramName}".`, {
      param: paramName,
    });
  }
}

export function createAgentApiService(options: AgentApiServiceOptions): AgentApiService {
  const ctx: AgentApiServiceContext = {
    engine: options.engine,
    subagentRegistry: options.subagentRegistry,
    docsDir: options.docsDir ?? DEFAULT_DOCS_DIR,
    apiKeys: (options.apiKeys ?? []).filter((k) => k.trim().length > 0),
    allowedOrigins: options.allowedOrigins,
    maxBodyBytes: options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES,
    allowPrivateExtensionUrls: options.allowPrivateExtensionUrls ?? false,
    version: options.version ?? '0.1.0',
    startedAt: Date.now(),
  };

  async function dispatch(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const corsHeaders = buildCorsHeaders(req, ctx.allowedOrigins);
    const method = (req.method ?? 'GET').toUpperCase();
    const url = new URL(req.url ?? '/', 'http://localhost');
    const pathname = url.pathname;

    if (method === 'OPTIONS') {
      applyHeaders(res, corsHeaders);
      res.statusCode = 204;
      res.end();
      return;
    }

    if (method === 'GET' && pathname === '/health') {
      await handleHealthRoute(req, res, ctx, corsHeaders);
      return;
    }

    // All /v1/* routes enforce Bearer token auth when apiKeys are configured.
    if (pathname.startsWith('/v1/')) {
      authenticateBearerRequest(req, ctx.apiKeys);
    }

    if (method === 'POST' && pathname === '/v1/chat/completions') {
      await handleChatCompletionsRoute(req, res, ctx, corsHeaders);
      return;
    }

    if (method === 'GET' && pathname === '/v1/models') {
      await handleModelsListRoute(req, res, ctx, corsHeaders);
      return;
    }

    if (method === 'POST' && pathname === '/v1/heartbeat') {
      await handleHeartbeatRoute(req, res, ctx, corsHeaders);
      return;
    }

    if (method === 'GET' && pathname === '/v1/docs/manifest') {
      await handleDocsManifestRoute(req, res, ctx, corsHeaders);
      return;
    }

    if (method === 'GET' && pathname.startsWith('/v1/docs/page/')) {
      const slug = pathname.slice('/v1/docs/page/'.length);
      await handleDocsPageRoute(req, res, ctx, slug, corsHeaders);
      return;
    }

    if (pathname === '/v1/extensions/plugins') {
      if (method === 'GET') {
        await handleListPluginsRoute(req, res, ctx, corsHeaders);
        return;
      }
      if (method === 'POST') {
        await handleCreatePluginRoute(req, res, ctx, corsHeaders);
        return;
      }
    }

    if (method === 'DELETE' && pathname.startsWith('/v1/extensions/plugins/')) {
      const rawId = pathname.slice('/v1/extensions/plugins/'.length);
      const pluginId = decodePathParam(rawId, 'pluginId');
      await handleDeletePluginRoute(req, res, ctx, pluginId, corsHeaders);
      return;
    }

    if (pathname === '/v1/extensions/skills') {
      if (method === 'GET') {
        await handleListSkillsRoute(req, res, ctx, corsHeaders);
        return;
      }
      if (method === 'POST') {
        await handleCreateSkillRoute(req, res, ctx, corsHeaders);
        return;
      }
    }

    if (method === 'DELETE' && pathname.startsWith('/v1/extensions/skills/')) {
      const rawId = pathname.slice('/v1/extensions/skills/'.length);
      const skillId = decodePathParam(rawId, 'skillId');
      await handleDeleteSkillRoute(req, res, ctx, skillId, corsHeaders);
      return;
    }

    if (pathname.startsWith('/v1/sessions/')) {
      const rest = pathname.slice('/v1/sessions/'.length);
      if (method === 'POST' && rest.endsWith('/resume')) {
        const rawSessionId = rest.slice(0, -'/resume'.length);
        const sessionId = decodePathParam(rawSessionId, 'sessionId');
        await handleResumeSessionRoute(req, res, ctx, sessionId, corsHeaders);
        return;
      }
      if (method === 'GET' && !rest.includes('/')) {
        const sessionId = decodePathParam(rest, 'sessionId');
        await handleGetSessionRoute(req, res, ctx, sessionId, corsHeaders);
        return;
      }
    }

    throw new ApiHttpError(404, `No route matching ${method} ${pathname}.`, {
      code: 'route_not_found',
    });
  }

  async function handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const corsHeaders = buildCorsHeaders(req, ctx.allowedOrigins);
    try {
      await dispatch(req, res);
    } catch (err) {
      sendErrorEnvelope(res, err, corsHeaders);
    }
  }

  const server = createServer((req, res) => {
    void handleRequest(req, res);
  });

  return {
    server,
    handleRequest,
    start(port = 8787, host = '127.0.0.1') {
      return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, host, () => {
          server.off('error', reject);
          const addr = server.address() as AddressInfo | null;
          const boundPort = addr?.port ?? port;
          const boundHost = addr?.address ?? host;
          resolve({
            port: boundPort,
            host: boundHost,
            url: `http://${boundHost}:${boundPort}`,
          });
        });
      });
    },
    stop() {
      return new Promise((resolve, reject) => {
        if (!server.listening) {
          resolve();
          return;
        }
        server.close((err) => {
          if (err) reject(err);
          else resolve();
        });
      });
    },
  };
}

function isDirectEntry(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  return path.resolve(entry) === fileURLToPath(import.meta.url);
}

async function startStandalone(): Promise<void> {
  loadLocalEnv(process.cwd());
  const registry = new ProviderRegistry();

  if (process.env.NVIDIA_API_KEY) {
    registry.register(new NvidiaNimProvider({ apiKey: process.env.NVIDIA_API_KEY }));
  }
  if (process.env.OPENAI_API_KEY) {
    registry.register(new OpenAIProvider({ apiKey: process.env.OPENAI_API_KEY }));
  }
  if (registry.list().length === 0) {
    const offlineProvider = new OpenAIProvider({
      apiKey: 'offline-dev-key',
      baseUrl: 'https://api.openai.com/v1',
    });
    registry.register(offlineProvider);
    registry.catalog.seedModels('openai', [
      {
        id: 'gpt-4o-mini',
        provider: 'openai',
        displayName: 'GPT-4o Mini',
        contextWindow: 128_000,
        capabilities: { reasoning: false, toolCall: true },
      },
    ]);
  }

  const workspaceDir = process.env.AGENT_WORKSPACE_DIR || process.cwd();
  const stateDir = process.env.AGENT_STATE_DIR || path.join(workspaceDir, '.agent-state');
  const env = new LocalExecutionEnvironment({ cwd: workspaceDir });
  const stateEnv = new LocalExecutionEnvironment({ cwd: stateDir });
  const toolRegistry = createDefaultToolRegistry();
  const subagentRegistry = new SubagentRegistry();
  const discoveredModels = await registry.catalog.listAllModels();
  const firstModel = discoveredModels[0];
  const defaultModelTarget = firstModel
    ? `${firstModel.provider}/${firstModel.id}`
    : 'openai/gpt-4o-mini';

  const engine = new AgentEngine({
    providerRegistry: registry,
    toolRegistry,
    env,
    stateEnv,
    defaultModelTarget,
  });

  toolRegistry.register(
    createSpawnAgentTool({
      subagentRegistry,
      providerRegistry: registry,
      catalog: registry.catalog,
      parentToolRegistry: toolRegistry,
      defaultParentModelTarget: defaultModelTarget,
      env,
      stateEnv,
      extensions: engine.extensions,
      hookRunner: engine.hookRunner,
      memoryManager: engine.memoryManager,
    }),
  );

  const apiKeys = process.env.AGENT_API_KEY
    ? process.env.AGENT_API_KEY.split(',').map((k) => k.trim()).filter(Boolean)
    : [];
  const port = Number(process.env.AGENT_API_PORT ?? '8787') || 8787;
  const host = process.env.AGENT_API_HOST ?? '127.0.0.1';

  const service = createAgentApiService({
    engine,
    subagentRegistry,
    apiKeys,
  });

  const info = await service.start(port, host);
  process.stdout.write(`@harness/agent-core API listening on ${info.url}\n`);
}

if (isDirectEntry()) {
  startStandalone().catch((err) => {
    process.stderr.write(`Failed to start API server: ${String(err)}\n`);
    process.exit(1);
  });
}
