/**
 * Zero-dependency HTTP/JSON-RPC 2.0 MCP client and `AgentTool` normalizer.
 *
 * Uses standard `fetch` so remote MCP servers work in Node, edge workers, and
 * web runtimes without spawning stdio CLI subprocesses.
 */

import type { McpServerConfig } from '../../types/skills.js';
import type { AgentTool, JsonSchemaObject, ToolExecutionResult } from '../../types/tools.js';

export interface McpRemoteToolDescriptor {
  readonly name: string;
  readonly description?: string;
  readonly inputSchema?: Record<string, unknown>;
  readonly annotations?: {
    readonly readOnlyHint?: boolean;
  };
}

export interface McpCallContentItem {
  readonly type: string;
  readonly text?: string;
  readonly [key: string]: unknown;
}

export interface McpCallToolResult {
  readonly content?: readonly McpCallContentItem[];
  readonly isError?: boolean;
  readonly structuredContent?: unknown;
}

export interface HttpMcpClientOptions {
  readonly url: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly bearerToken?: string;
  readonly timeoutMs?: number;
  /** Optional custom fetch implementation (useful for unit tests or proxies). */
  readonly fetchImpl?: typeof fetch;
}

interface JsonRpcSuccess<T> {
  readonly jsonrpc: '2.0';
  readonly id: number | string;
  readonly result: T;
}

interface JsonRpcError {
  readonly jsonrpc: '2.0';
  readonly id: number | string | null;
  readonly error: {
    readonly code: number;
    readonly message: string;
    readonly data?: unknown;
  };
}

type JsonRpcResponse<T> = JsonRpcSuccess<T> | JsonRpcError;

function validateHttpUrl(rawUrl: string): string {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`Invalid MCP server URL: "${rawUrl}".`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(
      `Unsupported MCP server protocol "${parsed.protocol}". Only http: and https: are allowed.`,
    );
  }
  return parsed.toString();
}

export function normalizeMcpSegment(name: string): string {
  return name
    .trim()
    .replace(/[^a-zA-Z0-9_-]+/g, '_')
    .replace(/^_+|_+$/g, '') || 'unnamed';
}

export function buildNamespacedToolName(namespace: string, toolName: string): string {
  return `${normalizeMcpSegment(namespace)}__${normalizeMcpSegment(toolName)}`;
}

function normalizeSchema(raw?: Record<string, unknown>): JsonSchemaObject {
  if (!raw || raw.type !== 'object') {
    return {
      type: 'object',
      properties: {},
      additionalProperties: true,
    };
  }
  const properties =
    typeof raw.properties === 'object' && raw.properties !== null && !Array.isArray(raw.properties)
      ? (raw.properties as JsonSchemaObject['properties'])
      : {};
  const required = Array.isArray(raw.required)
    ? raw.required.filter((r): r is string => typeof r === 'string')
    : undefined;
  return {
    type: 'object',
    properties,
    required,
    additionalProperties:
      typeof raw.additionalProperties === 'boolean' ||
      (typeof raw.additionalProperties === 'object' && raw.additionalProperties !== null)
        ? (raw.additionalProperties as JsonSchemaObject['additionalProperties'])
        : undefined,
    description: typeof raw.description === 'string' ? raw.description : undefined,
  };
}

function formatMcpResultContent(result: McpCallToolResult): string {
  if (Array.isArray(result.content) && result.content.length > 0) {
    return result.content
      .map((item) => {
        if (item.type === 'text' && typeof item.text === 'string') {
          return item.text;
        }
        return JSON.stringify(item);
      })
      .join('\n');
  }
  if (result.structuredContent !== undefined) {
    return JSON.stringify(result.structuredContent, null, 2);
  }
  return '';
}

export class HttpMcpClient {
  public readonly url: string;
  private readonly headers: Record<string, string>;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;
  private nextId = 1;

  public constructor(options: HttpMcpClientOptions) {
    this.url = validateHttpUrl(options.url);
    this.timeoutMs = options.timeoutMs ?? 30_000;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.headers = {
      'content-type': 'application/json',
      accept: 'application/json',
      ...options.headers,
    };
    if (options.bearerToken) {
      this.headers.authorization = `Bearer ${options.bearerToken}`;
    }
  }

  public static fromConfig(
    config: McpServerConfig,
    overrides?: { readonly fetchImpl?: typeof fetch; readonly timeoutMs?: number },
  ): HttpMcpClient {
    if (!config.url) {
      throw new Error(`MCP server "${config.name}" is missing a remote "url".`);
    }
    if (config.transport !== 'streamable-http' && config.transport !== 'sse') {
      throw new Error(
        `MCP server "${config.name}" uses transport "${config.transport}". HttpMcpClient supports "streamable-http" and "sse".`,
      );
    }
    return new HttpMcpClient({
      url: config.url,
      headers: config.headers,
      timeoutMs: overrides?.timeoutMs,
      fetchImpl: overrides?.fetchImpl,
    });
  }

  private async rpc<T>(
    method: string,
    params?: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<T> {
    const id = this.nextId++;
    const controller = new AbortController();
    const timer =
      this.timeoutMs > 0
        ? setTimeout(() => controller.abort(new Error(`MCP request "${method}" timed out after ${this.timeoutMs} ms`)), this.timeoutMs)
        : undefined;
    timer?.unref?.();

    const onExternalAbort = (): void => {
      controller.abort(signal?.reason);
    };
    signal?.addEventListener('abort', onExternalAbort, { once: true });

    try {
      const response = await this.fetchImpl(this.url, {
        method: 'POST',
        headers: this.headers,
        body: JSON.stringify({
          jsonrpc: '2.0',
          id,
          method,
          ...(params ? { params } : {}),
        }),
        signal: controller.signal,
      });

      if (!response.ok) {
        throw new Error(`MCP HTTP ${response.status} ${response.statusText} for "${method}".`);
      }

      const payload = (await response.json()) as JsonRpcResponse<T>;
      if ('error' in payload) {
        throw new Error(`MCP RPC error ${payload.error.code}: ${payload.error.message}`);
      }
      return payload.result;
    } finally {
      if (timer) clearTimeout(timer);
      signal?.removeEventListener('abort', onExternalAbort);
    }
  }

  public async listTools(signal?: AbortSignal): Promise<McpRemoteToolDescriptor[]> {
    const result = await this.rpc<{ tools?: McpRemoteToolDescriptor[] }>(
      'tools/list',
      {},
      signal,
    );
    return Array.isArray(result?.tools) ? result.tools : [];
  }

  public async callTool(
    toolName: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<McpCallToolResult> {
    return this.rpc<McpCallToolResult>(
      'tools/call',
      { name: toolName, arguments: args },
      signal,
    );
  }
}

export function adaptMcpToolToAgentTool(
  client: HttpMcpClient,
  namespace: string,
  descriptor: McpRemoteToolDescriptor,
): AgentTool<Record<string, unknown>, McpCallToolResult> {
  const fullName = buildNamespacedToolName(namespace, descriptor.name);
  const isReadOnly = descriptor.annotations?.readOnlyHint === true;

  return {
    name: fullName,
    description:
      descriptor.description ?? `Remote MCP tool "${descriptor.name}" from "${namespace}".`,
    inputSchema: normalizeSchema(descriptor.inputSchema),
    isReadOnly,
    isConcurrencySafe: () => isReadOnly,

    async execute(input, context): Promise<ToolExecutionResult<McpCallToolResult>> {
      const result = await client.callTool(descriptor.name, input, context.signal);
      return {
        content: formatMcpResultContent(result),
        isError: result.isError === true,
        data: result,
        metadata: {
          mcpNamespace: namespace,
          mcpToolName: descriptor.name,
          mcpUrl: client.url,
        },
      };
    },
  };
}

export async function loadRemoteMcpTools(
  client: HttpMcpClient,
  namespace: string,
  signal?: AbortSignal,
): Promise<AgentTool<Record<string, unknown>, McpCallToolResult>[]> {
  const descriptors = await client.listTools(signal);
  return descriptors.map((desc) => adaptMcpToolToAgentTool(client, namespace, desc));
}
