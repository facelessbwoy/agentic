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
 * - `GET    /v1/extensions/marketplace`
 * - `POST   /v1/extensions/marketplace/install`
 * - `GET    /v1/docs/manifest`
 * - `GET    /v1/docs/page/:slug`
 * - `POST   /v1/files`
 * - `GET    /v1/files`
 * - `DELETE /v1/files/:filename`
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
  AnthropicProvider,
  DEFAULT_MODELS_DEV_URL,
  GeminiProvider,
  ModelCatalog,
  NvidiaNimProvider,
  OpenAIProvider,
  PollinationsProvider,
  ProviderRegistry,
  selectFallbackModel,
  selectPreferredModel,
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
  handleMarketplaceInstallRoute,
  handleMarketplaceSearchRoute,
} from './routes/extensions.js';
import {
  handleDeleteFileRoute,
  handleListFilesRoute,
  handleUploadFileRoute,
} from './routes/files.js';
import {
  handleChannelConnectRoute,
  handleChannelDisconnectRoute,
  handleConnectConnectorRoute,
  handleContinueBackgroundTaskRoute,
  handleDeleteConnectorRoute,
  handleDismissBackgroundTaskRoute,
  handleGatewayPairingApproveRoute,
  handleGatewayPairingListRoute,
  handleGatewayStatusRoute,
  handleGatewayWebhookRoute,
  handleGetBackgroundTaskRoute,
  handleListBackgroundTasksRoute,
  handleListConnectorsRoute,
  handleSendBackgroundTaskMessageRoute,
  handleStopBackgroundTaskRoute,
  handleStreamBackgroundTasksRoute,
  handleWhatsappPairRoute,
} from './routes/gateway.js';
import { createDefaultGateway } from '../../gateway/index.js';
import { handleHealthRoute, handleHeartbeatRoute } from './routes/heartbeat.js';
import {
  handleDeleteLocationRoute,
  handleGetLocationRoute,
  handleUpdateLocationRoute,
} from './routes/location.js';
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
export * from './files.js';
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

function parseOptionalNonNegInt(raw: string | undefined): number | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed) || parsed < 0) return undefined;
  return Math.floor(parsed);
}

function resolveGatewayTimeoutEnvConfig() {
  const rawMediaMaxMb = parseOptionalNonNegInt(process.env.AGENT_MEDIA_MAX_MB);
  return {
    idleTimeoutMs: parseOptionalNonNegInt(process.env.AGENT_IDLE_TIMEOUT_MS),
    toolTimeoutMs: parseOptionalNonNegInt(process.env.AGENT_TOOL_TIMEOUT_MS),
    maxTotalTimeoutMs: parseOptionalNonNegInt(process.env.AGENT_MAX_TOTAL_TIMEOUT_MS),
    foregroundPromoteAfterMs: parseOptionalNonNegInt(process.env.AGENT_FOREGROUND_PROMOTE_MS),
    maxTurnsPerTurn: parseOptionalNonNegInt(process.env.AGENT_FOREGROUND_MAX_TURNS),
    mediaMaxMb: rawMediaMaxMb && rawMediaMaxMb > 0 ? rawMediaMaxMb : undefined,
  };
}

export function createAgentApiService(options: AgentApiServiceOptions): AgentApiService {
  const allowPrivateExtensionUrls = options.allowPrivateExtensionUrls ?? false;
  const gateway =
    options.gateway ??
    createDefaultGateway({
      engine: options.engine,
      allowPrivateExtensionUrls,
      ...resolveGatewayTimeoutEnvConfig(),
    });

  const ctx: AgentApiServiceContext = {
    engine: options.engine,
    subagentRegistry: options.subagentRegistry,
    gateway,
    docsDir: options.docsDir ?? DEFAULT_DOCS_DIR,
    apiKeys: (options.apiKeys ?? []).filter((k) => k.trim().length > 0),
    allowedOrigins: options.allowedOrigins,
    maxBodyBytes: options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES,
    allowPrivateExtensionUrls,
    version: options.version ?? '0.1.0',
    startedAt: Date.now(),
  };

  async function dispatch(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const corsHeaders = buildCorsHeaders(req, ctx.allowedOrigins);
    const method = (req.method ?? 'GET').toUpperCase();
    const url = new URL(req.url ?? '/', 'http://localhost');
    const rawPathname = url.pathname.replace(/\/{2,}/g, '/');
    const pathname = rawPathname.length > 1 ? rawPathname.replace(/\/+$/, '') : rawPathname;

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

    // Inbound channel webhooks authenticate via cryptographic channel secrets / HMAC-SHA256.
    if (method === 'POST' && pathname.startsWith('/v1/gateway/webhooks/')) {
      const rawChannelId = pathname.slice('/v1/gateway/webhooks/'.length);
      const channelId = decodePathParam(rawChannelId, 'channelId');
      await handleGatewayWebhookRoute(req, res, ctx, channelId, corsHeaders);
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

    if (pathname === '/v1/location') {
      if (method === 'GET') {
        await handleGetLocationRoute(req, res, ctx, corsHeaders);
        return;
      }
      if (method === 'PUT') {
        await handleUpdateLocationRoute(req, res, ctx, corsHeaders);
        return;
      }
      if (method === 'DELETE') {
        await handleDeleteLocationRoute(req, res, ctx, corsHeaders);
        return;
      }
    }

    if (method === 'GET' && pathname === '/v1/docs/manifest') {
      await handleDocsManifestRoute(req, res, ctx, corsHeaders);
      return;
    }

    if (pathname === '/v1/files') {
      if (method === 'POST') {
        await handleUploadFileRoute(req, res, ctx, corsHeaders);
        return;
      }
      if (method === 'GET') {
        await handleListFilesRoute(req, res, ctx, corsHeaders);
        return;
      }
    }

    if (method === 'DELETE' && pathname.startsWith('/v1/files/')) {
      const rawName = pathname.slice('/v1/files/'.length);
      const filename = decodePathParam(rawName, 'filename');
      await handleDeleteFileRoute(req, res, ctx, filename, corsHeaders);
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

    if (method === 'GET' && pathname === '/v1/extensions/marketplace') {
      await handleMarketplaceSearchRoute(req, res, ctx, corsHeaders);
      return;
    }

    if (method === 'POST' && pathname === '/v1/extensions/marketplace/install') {
      await handleMarketplaceInstallRoute(req, res, ctx, corsHeaders);
      return;
    }

    if (method === 'GET' && pathname === '/v1/gateway/status') {
      await handleGatewayStatusRoute(req, res, ctx, corsHeaders);
      return;
    }

    if (method === 'POST' && pathname === '/v1/gateway/whatsapp/pair') {
      await handleWhatsappPairRoute(req, res, ctx, corsHeaders);
      return;
    }

    if (method === 'POST' && pathname.startsWith('/v1/gateway/channels/')) {
      const rest = pathname.slice('/v1/gateway/channels/'.length);
      if (rest.endsWith('/connect')) {
        const channelId = decodePathParam(rest.slice(0, -'/connect'.length), 'channelId');
        await handleChannelConnectRoute(req, res, ctx, channelId, corsHeaders);
        return;
      }
      if (rest.endsWith('/disconnect')) {
        const channelId = decodePathParam(rest.slice(0, -'/disconnect'.length), 'channelId');
        await handleChannelDisconnectRoute(req, res, ctx, channelId, corsHeaders);
        return;
      }
    }

    if (method === 'GET' && pathname === '/v1/gateway/pairing') {
      await handleGatewayPairingListRoute(req, res, ctx, corsHeaders);
      return;
    }

    if (method === 'POST' && pathname === '/v1/gateway/pairing/approve') {
      await handleGatewayPairingApproveRoute(req, res, ctx, corsHeaders);
      return;
    }

    if (method === 'GET' && pathname === '/v1/gateway/connectors') {
      await handleListConnectorsRoute(req, res, ctx, corsHeaders);
      return;
    }

    if (method === 'POST' && pathname === '/v1/gateway/connectors/connect') {
      await handleConnectConnectorRoute(req, res, ctx, corsHeaders);
      return;
    }

    if (method === 'DELETE' && pathname.startsWith('/v1/gateway/connectors/')) {
      const connectorId = decodePathParam(
        pathname.slice('/v1/gateway/connectors/'.length),
        'connectorId',
      );
      await handleDeleteConnectorRoute(req, res, ctx, connectorId, corsHeaders);
      return;
    }

    if (method === 'GET' && pathname === '/v1/gateway/tasks') {
      await handleListBackgroundTasksRoute(req, res, ctx, corsHeaders);
      return;
    }

    if (method === 'GET' && pathname === '/v1/gateway/tasks/stream') {
      await handleStreamBackgroundTasksRoute(req, res, ctx, corsHeaders);
      return;
    }

    if (pathname.startsWith('/v1/gateway/tasks/')) {
      const rest = pathname.slice('/v1/gateway/tasks/'.length);
      if (method === 'POST' && rest.endsWith('/stop')) {
        const taskId = decodePathParam(rest.slice(0, -'/stop'.length), 'taskId');
        await handleStopBackgroundTaskRoute(req, res, ctx, taskId, corsHeaders);
        return;
      }
      if (method === 'POST' && rest.endsWith('/message')) {
        const taskId = decodePathParam(rest.slice(0, -'/message'.length), 'taskId');
        await handleSendBackgroundTaskMessageRoute(req, res, ctx, taskId, corsHeaders);
        return;
      }
      if (method === 'POST' && rest.endsWith('/continue')) {
        const taskId = decodePathParam(rest.slice(0, -'/continue'.length), 'taskId');
        await handleContinueBackgroundTaskRoute(req, res, ctx, taskId, corsHeaders);
        return;
      }
      if (method === 'GET' && !rest.includes('/')) {
        const taskId = decodePathParam(rest, 'taskId');
        await handleGetBackgroundTaskRoute(req, res, ctx, taskId, corsHeaders);
        return;
      }
      if (method === 'DELETE' && !rest.includes('/')) {
        const taskId = decodePathParam(rest, 'taskId');
        await handleDismissBackgroundTaskRoute(req, res, ctx, taskId, corsHeaders);
        return;
      }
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
    async stop() {
      await gateway.gateway.stopAll().catch(() => undefined);
      return new Promise<void>((resolve, reject) => {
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

export interface StandaloneAgentApiOptions {
  readonly workspaceDir?: string;
  readonly stateDir?: string;
  readonly docsDir?: string;
  readonly apiKeys?: readonly string[];
  readonly allowPrivateExtensionUrls?: boolean;
  readonly allowedOrigins?: readonly string[];
  readonly version?: string;
  readonly coreModelTarget?: string;
  readonly workerModelTarget?: string;
}

export async function createStandaloneAgentApiService(
  options: StandaloneAgentApiOptions = {},
): Promise<AgentApiService> {
  loadLocalEnv(options.workspaceDir ?? process.cwd());
  const catalog = new ModelCatalog({
    metadataUrl: process.env.MODELS_DEV_URL?.trim() || DEFAULT_MODELS_DEV_URL,
  });
  const registry = new ProviderRegistry({ catalog });
  const resolveModelInfo = (provider: string, modelId: string) =>
    catalog.getModel(provider as never, modelId);

  if (process.env.GEMINI_API_KEY?.trim()) {
    registry.register(
      new GeminiProvider({ apiKey: process.env.GEMINI_API_KEY.trim(), resolveModelInfo }),
    );
  }
  if (process.env.NVIDIA_API_KEY?.trim()) {
    registry.register(
      new NvidiaNimProvider({ apiKey: process.env.NVIDIA_API_KEY.trim(), resolveModelInfo }),
    );
  }
  if (process.env.OPENAI_API_KEY?.trim()) {
    registry.register(
      new OpenAIProvider({ apiKey: process.env.OPENAI_API_KEY.trim(), resolveModelInfo }),
    );
  }
  if (process.env.ANTHROPIC_API_KEY?.trim()) {
    registry.register(
      new AnthropicProvider({ apiKey: process.env.ANTHROPIC_API_KEY.trim(), resolveModelInfo }),
    );
  }
  const pollinationsDisabled =
    process.env.POLLINATIONS_DISABLED?.trim().toLowerCase() === 'true';
  if (!pollinationsDisabled) {
    const pollinationsKey = process.env.POLLINATIONS_API_KEY?.trim();
    const pollinationsBaseUrl = process.env.POLLINATIONS_BASE_URL?.trim() || undefined;
    const includeCommunityModels =
      process.env.POLLINATIONS_INCLUDE_COMMUNITY?.trim().toLowerCase() === 'true';

    if (pollinationsKey) {
      registry.register(
        new PollinationsProvider({
          id: 'pollinations',
          displayName: 'Pollinations',
          mode: 'api',
          apiKey: pollinationsKey,
          ...(pollinationsBaseUrl ? { baseUrl: pollinationsBaseUrl } : {}),
          includeCommunityModels,
          resolveModelInfo,
        }),
      );
      if (process.env.POLLINATIONS_KEYLESS?.trim().toLowerCase() !== 'false') {
        registry.register(
          new PollinationsProvider({
            id: 'pollinations-free',
            displayName: 'Pollinations (Free Keyless)',
            mode: 'keyless',
            resolveModelInfo,
          }),
        );
      }
    } else {
      registry.register(
        new PollinationsProvider({
          id: 'pollinations',
          displayName: 'Pollinations (Free Keyless)',
          mode: 'keyless',
          ...(pollinationsBaseUrl ? { baseUrl: pollinationsBaseUrl } : {}),
          includeCommunityModels,
          resolveModelInfo,
        }),
      );
    }
  }

  const workspaceDir = options.workspaceDir ?? process.env.AGENT_WORKSPACE_DIR ?? process.cwd();
  const stateDir =
    options.stateDir ?? process.env.AGENT_STATE_DIR ?? path.join(workspaceDir, '.agent-state');
  const env = new LocalExecutionEnvironment({ cwd: workspaceDir });
  const stateEnv = new LocalExecutionEnvironment({ cwd: stateDir });
  const toolRegistry = createDefaultToolRegistry();
  const subagentRegistry = new SubagentRegistry();
  const discoveredModels = await registry.catalog.listAllModels().catch(() => []);
  const envDefaultModel = process.env.AGENT_DEFAULT_MODEL?.trim();
  const preferredModel = selectPreferredModel(discoveredModels);
  const defaultModelTarget = envDefaultModel
    ? envDefaultModel
    : preferredModel
      ? `${preferredModel.provider}/${preferredModel.id}`
      : undefined;
  const discoveredFallback = defaultModelTarget
    ? selectFallbackModel(discoveredModels, defaultModelTarget)
    : undefined;
  const defaultFallbackModelTarget =
    process.env.AGENT_FALLBACK_MODEL?.trim() ||
    (discoveredFallback ? `${discoveredFallback.provider}/${discoveredFallback.id}` : undefined);

  const engine = new AgentEngine({
    providerRegistry: registry,
    toolRegistry,
    env,
    stateEnv,
    defaultModelTarget,
    defaultFallbackModelTarget,
  });

  toolRegistry.register(
    createSpawnAgentTool({
      subagentRegistry,
      providerRegistry: registry,
      catalog: registry.catalog,
      parentToolRegistry: toolRegistry,
      defaultParentModelTarget: defaultModelTarget ?? 'gemini/gemini-3.5-flash',
      env,
      stateEnv,
      extensions: engine.extensions,
      hookRunner: engine.hookRunner,
      memoryManager: engine.memoryManager,
    }),
  );

  const apiKeys =
    options.apiKeys ??
    (process.env.AGENT_API_KEY
      ? process.env.AGENT_API_KEY.split(',').map((k) => k.trim()).filter(Boolean)
      : []);

  const allowPrivateExtensionUrls =
    options.allowPrivateExtensionUrls ?? process.env.AGENT_ALLOW_PRIVATE_MCP === 'true';
  const coreModelTarget =
    options.coreModelTarget ?? (process.env.AGENT_CORE_MODEL?.trim() || undefined);
  const workerModelTarget =
    options.workerModelTarget ?? (process.env.AGENT_WORKER_MODEL?.trim() || undefined);
  const gateway = createDefaultGateway({
    engine,
    defaultModelTarget,
    coreModelTarget,
    workerModelTarget,
    allowPrivateExtensionUrls,
    ...resolveGatewayTimeoutEnvConfig(),
  });
  await gateway.restoreAll().catch(() => undefined);

  return createAgentApiService({
    engine,
    subagentRegistry,
    gateway,
    docsDir: options.docsDir,
    apiKeys,
    allowedOrigins: options.allowedOrigins,
    allowPrivateExtensionUrls,
    version: options.version,
  });
}

async function startStandalone(): Promise<void> {
  const port = Number(process.env.AGENT_API_PORT ?? '8787') || 8787;
  const host = process.env.AGENT_API_HOST ?? '127.0.0.1';

  const service = await createStandaloneAgentApiService();
  const info = await service.start(port, host);
  process.stdout.write(`@harness/agent-core API listening on ${info.url}\n`);
}

if (isDirectEntry()) {
  startStandalone().catch((err) => {
    process.stderr.write(`Failed to start API server: ${String(err)}\n`);
    process.exit(1);
  });
}
