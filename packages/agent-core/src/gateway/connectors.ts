/**
 * App & Plugin Connectors for the Phase 9B Gateway (zero localhost CLI OAuth redirects):
 * - OpenAPI 3.x Auto-Connector (spec URL + Bearer/API-key -> dynamic AgentTools)
 * - GitHub REST Connector (search_repos, get_file, create_issue, list_prs)
 * - Notion REST Connector (search, get_page, append_block)
 * - Custom Remote MCP Connector (URL + Bearer -> HttpMcpClient tools)
 */

import { validateExtensionUrl } from '../api/service/middleware.js';
import { buildNamespacedToolName, normalizeMcpSegment } from '../extensions/plugins/mcpHttp.js';
import type { ExtensionRegistry } from '../extensions/index.js';
import type { ToolRegistry } from '../tools/registry.js';
import type {
  AgentTool,
  ExecutionEnvironment,
  JsonSchemaObject,
  JsonSchemaProperty,
  ToolExecutionResult,
} from '../types/tools.js';
import type {
  AppConnectorSummary,
  AppConnectorType,
  ConnectConnectorInput,
} from './types.js';

const CONNECTORS_STATE_PATH = 'gateway/connectors.json';
const MAX_OPENAPI_TOOLS = 40;
const REQUEST_TIMEOUT_MS = 20_000;

interface StoredConnectorConfig {
  readonly id: string;
  readonly type: AppConnectorType;
  readonly name: string;
  readonly url?: string;
  readonly token?: string;
  readonly headerName?: string;
  readonly headerPrefix?: string;
  readonly allowPrivateUrls?: boolean;
  readonly connectedAt: number;
}

interface ActiveConnectorState {
  readonly config: StoredConnectorConfig;
  readonly toolNames: string[];
  readonly lastError?: string;
}

export interface BuiltInConnectorMeta {
  readonly id: string;
  readonly type: AppConnectorType;
  readonly name: string;
  readonly description: string;
}

export const BUILTIN_CONNECTOR_CATALOG: readonly BuiltInConnectorMeta[] = [
  {
    id: 'openapi',
    type: 'openapi',
    name: 'OpenAPI Auto-Connector',
    description:
      'Fetch any OpenAPI 3.x JSON specification and register its endpoints as live agent tools.',
  },
  {
    id: 'github',
    type: 'github',
    name: 'GitHub',
    description:
      'Search repositories, read repository files, inspect pull requests, and file issues via a GitHub PAT.',
  },
  {
    id: 'notion',
    type: 'notion',
    name: 'Notion',
    description:
      'Search Notion workspaces, read pages, and append blocks using an internal Notion integration token.',
  },
  {
    id: 'mcp',
    type: 'mcp',
    name: 'Custom Remote MCP Server',
    description:
      'Attach any remote Streamable-HTTP or SSE MCP server URL with optional Bearer authentication.',
  },
];

export function maskSecretToken(secret?: string): string {
  if (!secret) return '';
  const trimmed = secret.trim();
  if (trimmed.length <= 6) return '***';
  return `${trimmed.slice(0, 3)}***${trimmed.slice(-4)}`;
}

function buildAuthHeaders(config: {
  readonly token?: string;
  readonly headerName?: string;
  readonly headerPrefix?: string;
}): Record<string, string> {
  if (!config.token) return {};
  const headerName = (config.headerName?.trim() || 'Authorization').toLowerCase();
  const prefix = config.headerPrefix !== undefined ? config.headerPrefix : 'Bearer';
  const value = prefix ? `${prefix} ${config.token.trim()}` : config.token.trim();
  return { [headerName]: value };
}

function truncateResult(text: string, limit = 16_000): string {
  if (text.length <= limit) return text;
  return `${text.slice(0, limit)}\n... [truncated ${text.length - limit} chars]`;
}

async function fetchJsonWithTimeout(
  url: string,
  init: RequestInit,
  fetchImpl: typeof fetch,
  timeoutMs = REQUEST_TIMEOUT_MS,
): Promise<{ readonly status: number; readonly ok: boolean; readonly text: string; readonly json: unknown }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error(`Request timed out after ${timeoutMs} ms`)), timeoutMs);
  try {
    const resp = await fetchImpl(url, { ...init, signal: controller.signal });
    const text = await resp.text();
    let json: unknown = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = null;
    }
    return { status: resp.status, ok: resp.ok, text, json };
  } finally {
    clearTimeout(timer);
  }
}

interface OpenApiSpecLike {
  readonly info?: { readonly title?: string; readonly description?: string };
  readonly servers?: readonly { readonly url?: string }[];
  readonly paths?: Readonly<Record<string, Readonly<Record<string, OpenApiOperationLike>>>>;
}

interface OpenApiParameterLike {
  readonly name?: string;
  readonly in?: string;
  readonly required?: boolean;
  readonly description?: string;
  readonly schema?: JsonSchemaProperty;
}

interface OpenApiOperationLike {
  readonly operationId?: string;
  readonly summary?: string;
  readonly description?: string;
  readonly parameters?: readonly OpenApiParameterLike[];
  readonly requestBody?: {
    readonly required?: boolean;
    readonly content?: Readonly<Record<string, { readonly schema?: Record<string, unknown> }>>;
  };
}

function buildOpenApiTools(params: {
  readonly namespace: string;
  readonly specUrl: string;
  readonly spec: OpenApiSpecLike;
  readonly authHeaders: Readonly<Record<string, string>>;
  readonly allowPrivateUrls: boolean;
  readonly fetchImpl: typeof fetch;
}): AgentTool[] {
  const paths = params.spec.paths;
  if (!paths || typeof paths !== 'object') {
    throw new Error('OpenAPI specification has no "paths" object.');
  }

  let baseUrl = params.spec.servers?.[0]?.url?.trim();
  if (!baseUrl) {
    baseUrl = new URL(params.specUrl).origin;
  } else if (baseUrl.startsWith('/')) {
    baseUrl = `${new URL(params.specUrl).origin}${baseUrl}`;
  }
  const normalizedBaseUrl = validateExtensionUrl(baseUrl, params.allowPrivateUrls).replace(/\/+$/, '');

  const tools: AgentTool[] = [];
  const usedNames = new Set<string>();
  const methods = ['get', 'post', 'put', 'patch', 'delete'] as const;

  for (const [pathTemplate, pathItem] of Object.entries(paths)) {
    if (!pathItem || typeof pathItem !== 'object') continue;
    for (const method of methods) {
      if (tools.length >= MAX_OPENAPI_TOOLS) break;
      const op = pathItem[method];
      if (!op || typeof op !== 'object') continue;

      const rawOpName =
        op.operationId?.trim() || `${method}_${pathTemplate.replace(/[^a-zA-Z0-9]+/g, '_')}`;
      let toolName = buildNamespacedToolName(params.namespace, rawOpName);
      if (usedNames.has(toolName)) {
        toolName = `${toolName}_${tools.length + 1}`;
      }
      usedNames.add(toolName);

      const properties: Record<string, JsonSchemaProperty> = {};
      const required: string[] = [];
      const pathParams: OpenApiParameterLike[] = [];
      const queryParams: OpenApiParameterLike[] = [];

      for (const p of op.parameters ?? []) {
        if (!p || typeof p !== 'object' || !p.name) continue;
        if (p.in === 'path') {
          pathParams.push(p);
          properties[p.name] = {
            type: p.schema?.type ?? 'string',
            description: p.description ?? `Path parameter "${p.name}"`,
          };
          if (p.required !== false) required.push(p.name);
        } else if (p.in === 'query') {
          queryParams.push(p);
          properties[p.name] = {
            type: p.schema?.type ?? 'string',
            description: p.description ?? `Query parameter "${p.name}"`,
          };
          if (p.required) required.push(p.name);
        }
      }

      const jsonBodySchema = op.requestBody?.content?.['application/json']?.schema;
      const hasBody = method !== 'get' && Boolean(op.requestBody);
      if (hasBody) {
        properties.body = jsonBodySchema && typeof jsonBodySchema === 'object'
          ? {
              type: 'object',
              description: 'JSON request body payload',
              properties:
                typeof jsonBodySchema.properties === 'object' && jsonBodySchema.properties
                  ? (jsonBodySchema.properties as Readonly<Record<string, JsonSchemaProperty>>)
                  : undefined,
              additionalProperties: true,
            }
          : {
              type: 'object',
              description: 'JSON request body payload',
              additionalProperties: true,
            };
        if (op.requestBody?.required) required.push('body');
      }

      const inputSchema: JsonSchemaObject = {
        type: 'object',
        properties,
        ...(required.length > 0 ? { required } : {}),
        additionalProperties: true,
      };

      const summary = op.summary || op.description || `${method.toUpperCase()} ${pathTemplate}`;
      tools.push({
        name: toolName,
        description: `[OpenAPI ${params.namespace}] ${method.toUpperCase()} ${pathTemplate} — ${summary}`,
        inputSchema,
        isReadOnly: method === 'get',
        async execute(input): Promise<ToolExecutionResult> {
          let resolvedPath = pathTemplate;
          for (const pp of pathParams) {
            if (!pp.name) continue;
            const rawVal = input[pp.name];
            if (rawVal === undefined || rawVal === null || rawVal === '') {
              return {
                content: `Missing required path parameter "${pp.name}".`,
                isError: true,
              };
            }
            resolvedPath = resolvedPath.replace(
              `{${pp.name}}`,
              encodeURIComponent(String(rawVal)),
            );
          }

          const urlObj = new URL(`${normalizedBaseUrl}${resolvedPath.startsWith('/') ? '' : '/'}${resolvedPath}`);
          for (const qp of queryParams) {
            if (!qp.name) continue;
            const val = input[qp.name];
            if (val !== undefined && val !== null) {
              urlObj.searchParams.set(qp.name, String(val));
            }
          }

          const targetUrl = validateExtensionUrl(urlObj.toString(), params.allowPrivateUrls);
          const headers: Record<string, string> = {
            accept: 'application/json',
            ...params.authHeaders,
          };
          let body: string | undefined;
          if (hasBody && input.body !== undefined) {
            headers['content-type'] = 'application/json';
            body = typeof input.body === 'string' ? input.body : JSON.stringify(input.body);
          }

          const resp = await fetchJsonWithTimeout(
            targetUrl,
            { method: method.toUpperCase(), headers, body },
            params.fetchImpl,
          );
          return {
            content: truncateResult(
              resp.json ? JSON.stringify({ status: resp.status, data: resp.json }, null, 2) : resp.text || `HTTP ${resp.status}`,
            ),
            isError: !resp.ok,
          };
        },
      });
    }
  }

  return tools;
}

function buildGithubTools(params: {
  readonly token: string;
  readonly apiBaseUrl: string;
  readonly fetchImpl: typeof fetch;
}): AgentTool[] {
  const base = params.apiBaseUrl.replace(/\/+$/, '');
  const headers = {
    accept: 'application/vnd.github+json',
    authorization: `Bearer ${params.token}`,
    'user-agent': 'AgentCore-Gateway/1.0',
    'x-github-api-version': '2022-11-28',
  };

  return [
    {
      name: 'github__search_repos',
      description: 'Search GitHub repositories via the connected GitHub account.',
      inputSchema: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'GitHub search query (e.g. "org:openai skills").' },
          limit: { type: 'integer', description: 'Max repositories to return (default 10).', minimum: 1, maximum: 30 },
        },
        required: ['query'],
      },
      isReadOnly: true,
      async execute(input) {
        const q = encodeURIComponent(String(input.query ?? '').trim());
        const limit = Math.min(30, Math.max(1, Number(input.limit ?? 10) || 10));
        const resp = await fetchJsonWithTimeout(
          `${base}/search/repositories?q=${q}&per_page=${limit}`,
          { headers },
          params.fetchImpl,
        );
        return {
          content: truncateResult(
            resp.json ? JSON.stringify(resp.json, null, 2) : resp.text,
          ),
          isError: !resp.ok,
        };
      },
    },
    {
      name: 'github__get_file',
      description: 'Read a file or directory listing from a GitHub repository.',
      inputSchema: {
        type: 'object',
        properties: {
          owner: { type: 'string', description: 'Repository owner/org.' },
          repo: { type: 'string', description: 'Repository name.' },
          path: { type: 'string', description: 'File or directory path inside the repository.' },
          ref: { type: 'string', description: 'Optional branch, tag, or commit SHA.' },
        },
        required: ['owner', 'repo', 'path'],
      },
      isReadOnly: true,
      async execute(input) {
        const owner = encodeURIComponent(String(input.owner ?? '').trim());
        const repo = encodeURIComponent(String(input.repo ?? '').trim());
        const filePath = String(input.path ?? '').replace(/^\/+/, '');
        const ref = input.ref ? `?ref=${encodeURIComponent(String(input.ref))}` : '';
        const resp = await fetchJsonWithTimeout(
          `${base}/repos/${owner}/${repo}/contents/${filePath}${ref}`,
          { headers },
          params.fetchImpl,
        );
        if (!resp.ok) {
          return { content: resp.text || `HTTP ${resp.status}`, isError: true };
        }
        const data = resp.json as { content?: string; encoding?: string } | null;
        if (data && data.encoding === 'base64' && typeof data.content === 'string') {
          const decoded = Buffer.from(data.content, 'base64').toString('utf8');
          return { content: truncateResult(decoded) };
        }
        return {
          content: truncateResult(resp.json ? JSON.stringify(resp.json, null, 2) : resp.text),
        };
      },
    },
    {
      name: 'github__list_prs',
      description: 'List pull requests in a GitHub repository.',
      inputSchema: {
        type: 'object',
        properties: {
          owner: { type: 'string', description: 'Repository owner/org.' },
          repo: { type: 'string', description: 'Repository name.' },
          state: { type: 'string', enum: ['open', 'closed', 'all'], description: 'PR state filter (default open).' },
        },
        required: ['owner', 'repo'],
      },
      isReadOnly: true,
      async execute(input) {
        const owner = encodeURIComponent(String(input.owner ?? '').trim());
        const repo = encodeURIComponent(String(input.repo ?? '').trim());
        const state = typeof input.state === 'string' ? input.state : 'open';
        const resp = await fetchJsonWithTimeout(
          `${base}/repos/${owner}/${repo}/pulls?state=${encodeURIComponent(state)}&per_page=20`,
          { headers },
          params.fetchImpl,
        );
        return {
          content: truncateResult(resp.json ? JSON.stringify(resp.json, null, 2) : resp.text),
          isError: !resp.ok,
        };
      },
    },
    {
      name: 'github__create_issue',
      description: 'Create a new issue in a GitHub repository.',
      inputSchema: {
        type: 'object',
        properties: {
          owner: { type: 'string', description: 'Repository owner/org.' },
          repo: { type: 'string', description: 'Repository name.' },
          title: { type: 'string', description: 'Issue title.' },
          body: { type: 'string', description: 'Optional issue markdown body.' },
        },
        required: ['owner', 'repo', 'title'],
      },
      isReadOnly: false,
      async execute(input) {
        const owner = encodeURIComponent(String(input.owner ?? '').trim());
        const repo = encodeURIComponent(String(input.repo ?? '').trim());
        const resp = await fetchJsonWithTimeout(
          `${base}/repos/${owner}/${repo}/issues`,
          {
            method: 'POST',
            headers: { ...headers, 'content-type': 'application/json' },
            body: JSON.stringify({
              title: String(input.title ?? ''),
              ...(typeof input.body === 'string' ? { body: input.body } : {}),
            }),
          },
          params.fetchImpl,
        );
        return {
          content: truncateResult(resp.json ? JSON.stringify(resp.json, null, 2) : resp.text),
          isError: !resp.ok,
        };
      },
    },
  ];
}

function buildNotionTools(params: {
  readonly token: string;
  readonly apiBaseUrl: string;
  readonly fetchImpl: typeof fetch;
}): AgentTool[] {
  const base = params.apiBaseUrl.replace(/\/+$/, '');
  const headers = {
    authorization: `Bearer ${params.token}`,
    'notion-version': '2022-06-28',
    'content-type': 'application/json',
  };

  return [
    {
      name: 'notion__search',
      description: 'Search pages and databases shared with the Notion integration.',
      inputSchema: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Search text.' },
          pageSize: { type: 'integer', description: 'Max results (default 10).', minimum: 1, maximum: 50 },
        },
      },
      isReadOnly: true,
      async execute(input) {
        const resp = await fetchJsonWithTimeout(
          `${base}/search`,
          {
            method: 'POST',
            headers,
            body: JSON.stringify({
              query: typeof input.query === 'string' ? input.query : '',
              page_size: Number(input.pageSize ?? 10) || 10,
            }),
          },
          params.fetchImpl,
        );
        return {
          content: truncateResult(resp.json ? JSON.stringify(resp.json, null, 2) : resp.text),
          isError: !resp.ok,
        };
      },
    },
    {
      name: 'notion__get_page',
      description: 'Fetch a Notion page metadata and block children by page ID.',
      inputSchema: {
        type: 'object',
        properties: {
          pageId: { type: 'string', description: 'Notion page UUID.' },
        },
        required: ['pageId'],
      },
      isReadOnly: true,
      async execute(input) {
        const pageId = encodeURIComponent(String(input.pageId ?? '').trim());
        const [pageResp, blocksResp] = await Promise.all([
          fetchJsonWithTimeout(`${base}/pages/${pageId}`, { headers }, params.fetchImpl),
          fetchJsonWithTimeout(`${base}/blocks/${pageId}/children`, { headers }, params.fetchImpl),
        ]);
        if (!pageResp.ok) {
          return { content: pageResp.text || `HTTP ${pageResp.status}`, isError: true };
        }
        return {
          content: truncateResult(
            JSON.stringify({ page: pageResp.json, blocks: blocksResp.json }, null, 2),
          ),
        };
      },
    },
    {
      name: 'notion__append_block',
      description: 'Append a paragraph text block to a Notion page or block container.',
      inputSchema: {
        type: 'object',
        properties: {
          blockId: { type: 'string', description: 'Target Notion page or parent block UUID.' },
          text: { type: 'string', description: 'Paragraph content to append.' },
        },
        required: ['blockId', 'text'],
      },
      isReadOnly: false,
      async execute(input) {
        const blockId = encodeURIComponent(String(input.blockId ?? '').trim());
        const text = String(input.text ?? '');
        const resp = await fetchJsonWithTimeout(
          `${base}/blocks/${blockId}/children`,
          {
            method: 'PATCH',
            headers,
            body: JSON.stringify({
              children: [
                {
                  object: 'block',
                  type: 'paragraph',
                  paragraph: {
                    rich_text: [{ type: 'text', text: { content: text } }],
                  },
                },
              ],
            }),
          },
          params.fetchImpl,
        );
        return {
          content: truncateResult(resp.json ? JSON.stringify(resp.json, null, 2) : resp.text),
          isError: !resp.ok,
        };
      },
    },
  ];
}

export class ConnectorManager {
  private readonly toolRegistry: ToolRegistry;
  private readonly extensions: ExtensionRegistry;
  private readonly stateEnv: ExecutionEnvironment;
  private readonly fetchImpl: typeof fetch;
  private readonly allowPrivateUrlsDefault: boolean;
  private readonly active = new Map<string, ActiveConnectorState>();
  private loaded = false;

  public constructor(options: {
    readonly toolRegistry: ToolRegistry;
    readonly extensions: ExtensionRegistry;
    readonly stateEnv: ExecutionEnvironment;
    readonly fetchImpl?: typeof fetch;
    readonly allowPrivateUrls?: boolean;
  }) {
    this.toolRegistry = options.toolRegistry;
    this.extensions = options.extensions;
    this.stateEnv = options.stateEnv;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.allowPrivateUrlsDefault = options.allowPrivateUrls ?? false;
  }

  public async restoreFromState(): Promise<void> {
    if (this.loaded) return;
    this.loaded = true;
    try {
      const raw = await this.stateEnv.readFile(CONNECTORS_STATE_PATH, 'utf8');
      const parsed = JSON.parse(raw) as unknown;
      if (!Array.isArray(parsed)) return;
      for (const item of parsed) {
        if (!item || typeof item !== 'object') continue;
        const cfg = item as StoredConnectorConfig;
        try {
          await this.activateConnector(cfg, { persist: false });
        } catch (err) {
          this.active.set(cfg.id, {
            config: cfg,
            toolNames: [],
            lastError: err instanceof Error ? err.message : String(err),
          });
        }
      }
    } catch {
      // No stored connectors yet.
    }
  }

  private async persist(): Promise<void> {
    const configs = Array.from(this.active.values()).map((a) => a.config);
    await this.stateEnv.writeFile(CONNECTORS_STATE_PATH, JSON.stringify(configs, null, 2));
  }

  public async connect(input: ConnectConnectorInput): Promise<AppConnectorSummary> {
    await this.restoreFromState();
    const type = input.type;
    const id =
      input.id?.trim() ||
      (type === 'github' || type === 'notion'
        ? type
        : `${type}_${normalizeMcpSegment(input.name || input.url || String(Date.now()))}`);
    const defaultMeta = BUILTIN_CONNECTOR_CATALOG.find((c) => c.type === type);
    const config: StoredConnectorConfig = {
      id,
      type,
      name: input.name?.trim() || defaultMeta?.name || id,
      url: input.url?.trim() || undefined,
      token: input.token?.trim() || undefined,
      headerName: input.headerName?.trim() || undefined,
      headerPrefix: input.headerPrefix,
      allowPrivateUrls: input.allowPrivateUrls ?? this.allowPrivateUrlsDefault,
      connectedAt: Date.now(),
    };

    const summary = await this.activateConnector(config, { persist: true });
    return summary;
  }

  private async activateConnector(
    config: StoredConnectorConfig,
    options: { readonly persist: boolean },
  ): Promise<AppConnectorSummary> {
    // Unregister any previous tools for this connector ID cleanly.
    const existing = this.active.get(config.id);
    if (existing) {
      for (const toolName of existing.toolNames) {
        this.toolRegistry.unregister(toolName);
      }
    }

    const allowPrivate = config.allowPrivateUrls ?? this.allowPrivateUrlsDefault;
    let tools: AgentTool[] = [];

    if (config.type === 'openapi') {
      if (!config.url) {
        throw new Error('OpenAPI connector requires a specification URL.');
      }
      const safeSpecUrl = validateExtensionUrl(config.url, allowPrivate);
      const authHeaders = buildAuthHeaders(config);
      const resp = await fetchJsonWithTimeout(
        safeSpecUrl,
        { headers: { accept: 'application/json', ...authHeaders } },
        this.fetchImpl,
      );
      if (!resp.ok || !resp.json || typeof resp.json !== 'object') {
        throw new Error(
          `Failed to load OpenAPI spec from "${safeSpecUrl}" (HTTP ${resp.status}).`,
        );
      }
      const namespace = normalizeMcpSegment(config.name || config.id);
      tools = buildOpenApiTools({
        namespace,
        specUrl: safeSpecUrl,
        spec: resp.json as OpenApiSpecLike,
        authHeaders,
        allowPrivateUrls: allowPrivate,
        fetchImpl: this.fetchImpl,
      });
      for (const t of tools) {
        this.toolRegistry.register(t);
      }
    } else if (config.type === 'github') {
      if (!config.token) {
        throw new Error('GitHub connector requires a Personal Access Token.');
      }
      const apiBase = config.url
        ? validateExtensionUrl(config.url, allowPrivate)
        : 'https://api.github.com';
      tools = buildGithubTools({
        token: config.token,
        apiBaseUrl: apiBase,
        fetchImpl: this.fetchImpl,
      });
      for (const t of tools) {
        this.toolRegistry.register(t);
      }
    } else if (config.type === 'notion') {
      if (!config.token) {
        throw new Error('Notion connector requires an Internal Integration Token.');
      }
      const apiBase = config.url
        ? validateExtensionUrl(config.url, allowPrivate)
        : 'https://api.notion.com/v1';
      tools = buildNotionTools({
        token: config.token,
        apiBaseUrl: apiBase,
        fetchImpl: this.fetchImpl,
      });
      for (const t of tools) {
        this.toolRegistry.register(t);
      }
    } else if (config.type === 'mcp') {
      if (!config.url) {
        throw new Error('Remote MCP connector requires a server URL.');
      }
      const safeUrl = validateExtensionUrl(config.url, allowPrivate);
      const authHeaders = buildAuthHeaders(config);
      tools = await this.extensions.connectMcpServer(
        {
          name: normalizeMcpSegment(config.name || config.id),
          transport: 'streamable-http',
          url: safeUrl,
          headers: Object.keys(authHeaders).length > 0 ? authHeaders : undefined,
        },
        { toolRegistry: this.toolRegistry },
      );
    }

    const toolNames = tools.map((t) => t.name);
    this.active.set(config.id, { config, toolNames });
    if (options.persist) {
      await this.persist();
    }
    return this.toSummary(this.active.get(config.id)!);
  }

  public async disconnect(connectorId: string): Promise<boolean> {
    await this.restoreFromState();
    const existing = this.active.get(connectorId);
    if (!existing) return false;
    for (const toolName of existing.toolNames) {
      this.toolRegistry.unregister(toolName);
    }
    this.active.delete(connectorId);
    await this.persist();
    return true;
  }

  private toSummary(state: ActiveConnectorState): AppConnectorSummary {
    const meta = BUILTIN_CONNECTOR_CATALOG.find((c) => c.type === state.config.type);
    const maskedConfig: Record<string, string> = {};
    if (state.config.url) maskedConfig.url = state.config.url;
    if (state.config.token) maskedConfig.token = maskSecretToken(state.config.token);
    if (state.config.headerName) maskedConfig.headerName = state.config.headerName;

    return {
      id: state.config.id,
      type: state.config.type,
      name: state.config.name,
      description: meta?.description ?? `${state.config.type} connector`,
      connected: !state.lastError,
      tools: [...state.toolNames],
      maskedConfig: Object.keys(maskedConfig).length > 0 ? maskedConfig : undefined,
      connectedAt: state.config.connectedAt,
      lastError: state.lastError,
    };
  }

  public async listConnectors(): Promise<AppConnectorSummary[]> {
    await this.restoreFromState();
    const summaries: AppConnectorSummary[] = [];
    const seen = new Set<string>();

    // Always list built-in templates (with live state overlay if connected)
    for (const builtin of BUILTIN_CONNECTOR_CATALOG) {
      const state = this.active.get(builtin.id);
      if (state) {
        summaries.push(this.toSummary(state));
        seen.add(builtin.id);
      } else {
        summaries.push({
          id: builtin.id,
          type: builtin.type,
          name: builtin.name,
          description: builtin.description,
          connected: false,
          tools: [],
        });
      }
    }

    // Plus any multi-instance custom OpenAPI / MCP connectors
    for (const [id, state] of this.active.entries()) {
      if (!seen.has(id)) {
        summaries.push(this.toSummary(state));
      }
    }

    return summaries;
  }
}
