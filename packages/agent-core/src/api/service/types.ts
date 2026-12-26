/**
 * OpenAI-compatible HTTP/SSE schema contracts and `@harness/agent-core`
 * extension types for the standalone API service layer.
 */

import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { AgentDefinition, SubagentRegistry } from '../../coordinator/index.js';
import type { DefaultGatewayBundle } from '../../gateway/index.js';
import type { AgentEngine } from '../../loop/engine.js';
import type { ReasoningEffort, UsageMetrics } from '../../types/providers.js';

export type OpenAIChatRole = 'system' | 'developer' | 'user' | 'assistant' | 'tool';

export interface OpenAIToolCallFunction {
  readonly name: string;
  readonly arguments: string;
}

export interface OpenAIChatMessageToolCall {
  readonly id: string;
  readonly type: 'function';
  readonly function: OpenAIToolCallFunction;
}

export interface OpenAIContentPart {
  readonly type: string;
  readonly text?: string;
}

export interface OpenAIChatMessage {
  readonly role: OpenAIChatRole;
  readonly content: string | null | readonly OpenAIContentPart[];
  readonly name?: string;
  readonly tool_call_id?: string;
  readonly tool_calls?: readonly OpenAIChatMessageToolCall[];
  readonly reasoning_content?: string;
}

export interface OpenAICustomAgentInput {
  readonly agentType: string;
  readonly whenToUse: string;
  readonly systemPrompt: string;
  readonly tools?: readonly string[];
  readonly disallowedTools?: readonly string[];
  readonly model?: string;
  readonly reasoningEffort?: ReasoningEffort;
  readonly maxTurns?: number;
  readonly skills?: readonly string[];
}

export type UploadedFileCategory = 'image' | 'pdf' | 'text' | 'zip' | 'audio' | 'video' | 'office';

export interface UploadedFileRef {
  readonly id: string;
  readonly filename: string;
  readonly originalName: string;
  readonly path: string;
  readonly mimeType: string;
  readonly category: UploadedFileCategory;
  readonly formatLabel: string;
  readonly sizeBytes: number;
  readonly uploadedAt: number;
  readonly pageCount?: number;
  readonly isScanned?: boolean;
  readonly extractedDir?: string;
  readonly extractedFiles?: readonly string[];
  readonly ptt?: boolean;
  readonly ptv?: boolean;
  readonly animated?: boolean;
}

export interface OpenAIChatCompletionRequest {
  readonly model: string;
  readonly messages: readonly OpenAIChatMessage[];
  readonly stream?: boolean;
  readonly stream_options?: {
    readonly include_usage?: boolean;
  };
  readonly reasoning_effort?: ReasoningEffort;
  readonly max_tokens?: number;
  readonly max_completion_tokens?: number;
  readonly temperature?: number;
  readonly user?: string;
  // Backwards-compatible @harness/agent-core extensions
  readonly session_id?: string;
  readonly include_agent_events?: boolean;
  readonly custom_agents?: readonly OpenAICustomAgentInput[];
  readonly max_turns?: number;
  readonly fallback_model?: string;
  readonly attachments?: readonly UploadedFileRef[];
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export interface OpenAIUsage {
  readonly prompt_tokens: number;
  readonly completion_tokens: number;
  readonly total_tokens: number;
}

export type OpenAIFinishReason = 'stop' | 'length' | 'tool_calls' | 'content_filter' | null;

export interface OpenAIChatCompletionChoice {
  readonly index: number;
  readonly message: {
    readonly role: 'assistant';
    readonly content: string | null;
    readonly reasoning_content?: string;
    readonly tool_calls?: readonly OpenAIChatMessageToolCall[];
  };
  readonly finish_reason: Exclude<OpenAIFinishReason, null>;
}

export interface OpenAIChatCompletionResponse {
  readonly id: string;
  readonly object: 'chat.completion';
  readonly created: number;
  readonly model: string;
  readonly choices: readonly OpenAIChatCompletionChoice[];
  readonly usage: OpenAIUsage;
  readonly session_id?: string;
}

export interface OpenAIChunkToolCallDelta {
  readonly index: number;
  readonly id?: string;
  readonly type?: 'function';
  readonly function?: {
    readonly name?: string;
    readonly arguments?: string;
  };
}

export interface OpenAIChatCompletionChunk {
  readonly id: string;
  readonly object: 'chat.completion.chunk';
  readonly created: number;
  readonly model: string;
  readonly choices: readonly {
    readonly index: number;
    readonly delta: {
      readonly role?: 'assistant';
      readonly content?: string;
      readonly reasoning_content?: string;
      readonly tool_calls?: readonly OpenAIChunkToolCallDelta[];
    };
    readonly finish_reason: OpenAIFinishReason;
  }[];
  readonly usage?: OpenAIUsage | null;
}

export interface OpenAIModelObject {
  readonly id: string;
  readonly object: 'model';
  readonly created: number;
  readonly owned_by: string;
  readonly provider: string;
  readonly display_name: string;
  readonly description?: string;
  readonly context_window?: number;
  readonly max_output_tokens?: number;
  readonly capabilities: {
    readonly streaming: boolean;
    readonly tools: boolean;
    readonly vision: boolean;
    readonly reasoning: boolean;
  };
}

export interface OpenAIModelsListResponse {
  readonly object: 'list';
  readonly data: readonly OpenAIModelObject[];
}

export interface OpenAIErrorEnvelope {
  readonly error: {
    readonly message: string;
    readonly type: string;
    readonly param: string | null;
    readonly code: string | null;
  };
}

export type AgentSseEventName =
  | 'agent.tool_progress'
  | 'agent.tool_result'
  | 'agent.subagent_start'
  | 'agent.subagent_event'
  | 'agent.subagent_complete'
  | 'agent.compaction'
  | 'agent.checkpoint_saved'
  | 'agent.turn_start'
  | 'agent.recovery'
  | 'agent.run_complete';

export interface DocsManifestItem {
  readonly slug: string;
  readonly title: string;
  readonly section: string;
  readonly order: number;
  readonly description?: string;
}

export interface DocsManifestResponse {
  readonly items: readonly DocsManifestItem[];
  readonly sections: readonly string[];
}

export interface DocsPageResponse {
  readonly slug: string;
  readonly content: string;
}

export interface AgentApiServiceOptions {
  readonly engine: AgentEngine;
  readonly subagentRegistry?: SubagentRegistry;
  /** Directory containing `.md` documentation files (defaults to `packages/agent-core/api/frontend/content`). */
  readonly docsDir?: string;
  /** Accepted Bearer API keys for `/v1/*` routes. If omitted/empty, requests run without auth (dev mode). */
  readonly apiKeys?: readonly string[];
  /** Explicit CORS origin allowlist (default: `*` without credentials). */
  readonly allowedOrigins?: readonly string[];
  /** Max JSON body size in bytes (default: 2 MiB). */
  readonly maxBodyBytes?: number;
  /** Allow private/loopback remote URLs on dynamic plugin/MCP/webhook registration (default: false; enable only for trusted local tests). */
  readonly allowPrivateExtensionUrls?: boolean;
  /** Service version reported on `/health`. */
  readonly version?: string;
  /** Optional hook to materialize API-supplied custom agents into runtime definitions. */
  readonly mapCustomAgent?: (input: OpenAICustomAgentInput) => AgentDefinition;
  /** Optional pre-created gateway bundle (channels, pairing store, connectors). */
  readonly gateway?: DefaultGatewayBundle;
}

export interface AgentApiServiceContext {
  readonly engine: AgentEngine;
  readonly subagentRegistry?: SubagentRegistry;
  gateway?: DefaultGatewayBundle;
  readonly docsDir: string;
  readonly apiKeys: readonly string[];
  readonly allowedOrigins?: readonly string[];
  readonly maxBodyBytes: number;
  readonly allowPrivateExtensionUrls: boolean;
  readonly version: string;
  readonly startedAt: number;
}

export interface AgentApiService {
  readonly server: Server;
  handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void>;
  start(port?: number, host?: string): Promise<{ readonly port: number; readonly host: string; readonly url: string }>;
  stop(): Promise<void>;
}

export interface UsageLike {
  readonly usage: UsageMetrics;
}
