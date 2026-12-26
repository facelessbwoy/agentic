/**
 * Multi-provider LLM streaming contracts and normalized error/usage types.
 */

import type { ContentBlock, Message } from './messages.js';
import type { ToolDefinition } from './tools.js';

export type ProviderId =
  | 'anthropic'
  | 'gemini'
  | 'nvidia'
  | 'openai'
  | 'openai-compat'
  | 'pollinations'
  | 'pollinations-free'
  | (string & {});

export type StopReason =
  | 'end_turn'
  | 'tool_use'
  | 'max_tokens'
  | 'stop_sequence'
  | 'content_filter'
  | 'error'
  | 'unknown';

export type ProviderErrorCode =
  | 'authentication'
  | 'rate_limit'
  | 'context_length_exceeded'
  | 'invalid_request'
  | 'model_not_found'
  | 'timeout'
  | 'network'
  | 'aborted'
  | 'server_error'
  | 'not_implemented'
  | 'unknown';

export interface NormalizedProviderError {
  readonly code: ProviderErrorCode;
  readonly message: string;
  readonly provider: ProviderId;
  readonly statusCode?: number;
  readonly retryable: boolean;
  readonly cause?: unknown;
}

export interface UsageMetrics {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens?: number;
  readonly cacheWriteTokens?: number;
  readonly thinkingTokens?: number;
  readonly totalTokens?: number;
}

export type ReasoningEffort = 'none' | 'low' | 'medium' | 'high' | 'auto';

export interface ThinkingConfig {
  readonly enabled: boolean;
  readonly budgetTokens?: number;
}

export interface ModelConfig {
  readonly provider: ProviderId;
  readonly model: string;
  readonly maxOutputTokens?: number;
  readonly temperature?: number;
  readonly topP?: number;
  readonly stopSequences?: readonly string[];
  readonly thinking?: ThinkingConfig;
  readonly reasoningEffort?: ReasoningEffort;
  /** Optional explicit reasoning/tool capability override when ModelCatalog has no entry. */
  readonly capabilities?: {
    readonly reasoning?: boolean;
    readonly toolCall?: boolean;
    readonly vision?: boolean;
    readonly promptCaching?: boolean;
  };
  /** Optional base URL override (e.g., NVIDIA NIM, OpenRouter, vLLM). */
  readonly baseUrl?: string;
  /** Optional extra provider-specific parameters kept out of the core contract. */
  readonly providerOptions?: Readonly<Record<string, unknown>>;
}

export interface TextDeltaChunk {
  readonly type: 'text_delta';
  readonly delta: string;
  readonly index?: number;
}

export interface ThinkingDeltaChunk {
  readonly type: 'thinking_delta';
  readonly delta: string;
  readonly signature?: string;
  readonly index?: number;
}

export interface ToolCallStartChunk {
  readonly type: 'tool_call_start';
  readonly toolCallId: string;
  readonly toolName: string;
  readonly index?: number;
}

export interface ToolCallDeltaChunk {
  readonly type: 'tool_call_delta';
  readonly toolCallId: string;
  /** Partial JSON argument fragment emitted during streaming. */
  readonly argumentsDelta: string;
  readonly index?: number;
}

export interface ToolCallEndChunk {
  readonly type: 'tool_call_end';
  readonly toolCallId: string;
  readonly toolName: string;
  readonly input: Record<string, unknown>;
  readonly index?: number;
  readonly signature?: string;
}

export interface MessageCompleteChunk {
  readonly type: 'message_complete';
  readonly stopReason: StopReason;
  readonly usage: UsageMetrics;
  readonly content: readonly ContentBlock[];
  readonly model?: string;
}

export interface ErrorChunk {
  readonly type: 'error';
  readonly error: NormalizedProviderError;
}

export type StreamChunk =
  | TextDeltaChunk
  | ThinkingDeltaChunk
  | ToolCallStartChunk
  | ToolCallDeltaChunk
  | ToolCallEndChunk
  | MessageCompleteChunk
  | ErrorChunk;

export interface LLMStreamParams {
  readonly messages: readonly Message[];
  readonly config: ModelConfig;
  readonly systemPrompt?: string;
  /** Optional pre-split stable cacheable system prompt prefix for cache-aware providers. */
  readonly cacheableSystemPrompt?: string;
  readonly tools?: readonly ToolDefinition[];
  readonly signal?: AbortSignal;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export interface LLMProvider {
  readonly id: ProviderId;
  readonly displayName: string;
  stream(params: LLMStreamParams): AsyncIterable<StreamChunk>;
}
