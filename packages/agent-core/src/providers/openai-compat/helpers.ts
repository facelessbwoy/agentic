/**
 * Shared OpenAI Chat Completions wire-format translation and streaming delta
 * assembly helpers used by `OpenAICompatBase`, `OpenAIProvider`, and
 * `NvidiaNimProvider`.
 */

import type { ContentBlock, Message } from '../../types/messages.js';
import type {
  LLMStreamParams,
  StopReason,
  StreamChunk,
  UsageMetrics,
} from '../../types/providers.js';
import type { ToolDefinition } from '../../types/tools.js';

export interface OpenAIMessage {
  readonly role: 'system' | 'user' | 'assistant' | 'tool';
  readonly content: string | null;
  readonly name?: string;
  readonly tool_calls?: readonly {
    readonly id: string;
    readonly type: 'function';
    readonly function: {
      readonly name: string;
      readonly arguments: string;
    };
  }[];
  readonly tool_call_id?: string;
}

export interface OpenAIToolSchema {
  readonly type: 'function';
  readonly function: {
    readonly name: string;
    readonly description: string;
    readonly parameters: ToolDefinition['inputSchema'];
  };
}

export interface OpenAIChatRequestBody {
  model: string;
  messages: OpenAIMessage[];
  stream: true;
  stream_options?: { include_usage: boolean };
  tools?: OpenAIToolSchema[];
  max_tokens?: number;
  max_completion_tokens?: number;
  temperature?: number;
  top_p?: number;
  stop?: string[];
  [key: string]: unknown;
}

export interface OpenAIStreamChunkPayload {
  readonly model?: string;
  readonly choices?: readonly {
    readonly delta?: {
      readonly content?: string | null;
      readonly reasoning_content?: string | null;
      readonly reasoning?: string | null;
      readonly tool_calls?: readonly {
        readonly index?: number;
        readonly id?: string;
        readonly function?: {
          readonly name?: string;
          readonly arguments?: string;
        };
      }[];
    };
    readonly finish_reason?: string | null;
  }[];
  readonly usage?: {
    readonly prompt_tokens?: number;
    readonly completion_tokens?: number;
    readonly total_tokens?: number;
    readonly prompt_tokens_details?: {
      readonly cached_tokens?: number;
    };
    readonly completion_tokens_details?: {
      readonly reasoning_tokens?: number;
    };
  };
}

export function translateMessagesToOpenAI(
  messages: readonly Message[],
  systemPrompt?: string,
): OpenAIMessage[] {
  const out: OpenAIMessage[] = [];

  if (systemPrompt && systemPrompt.trim().length > 0) {
    out.push({ role: 'system', content: systemPrompt });
  }

  for (const msg of messages) {
    if (msg.role === 'system') {
      const text = msg.content
        .filter((b): b is { type: 'text'; text: string } => b.type === 'text')
        .map((b) => b.text)
        .join('\n');
      if (text) {
        out.push({ role: 'system', content: text });
      }
      continue;
    }

    if (msg.role === 'tool') {
      for (const block of msg.content) {
        if (block.type !== 'tool_result') continue;
        const text =
          typeof block.content === 'string'
            ? block.content
            : block.content.map((b) => b.text).join('');
        out.push({
          role: 'tool',
          tool_call_id: block.toolUseId,
          ...(block.name ? { name: block.name } : {}),
          content: text,
        });
      }
      continue;
    }

    if (msg.role === 'assistant') {
      const textParts: string[] = [];
      const toolCalls: NonNullable<OpenAIMessage['tool_calls']>[number][] = [];

      for (const block of msg.content) {
        if (block.type === 'text') {
          textParts.push(block.text);
        } else if (block.type === 'tool_use') {
          toolCalls.push({
            id: block.id,
            type: 'function',
            function: {
              name: block.name,
              arguments: JSON.stringify(block.input),
            },
          });
        }
      }

      out.push({
        role: 'assistant',
        content: textParts.length > 0 ? textParts.join('') : toolCalls.length > 0 ? null : '',
        ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
      });
      continue;
    }

    // role === 'user'
    const text = msg.content
      .filter((b): b is { type: 'text'; text: string } => b.type === 'text')
      .map((b) => b.text)
      .join('');
    out.push({
      role: 'user',
      content: text,
      ...(msg.name ? { name: msg.name } : {}),
    });
  }

  return out;
}

export function translateToolsToOpenAI(
  tools?: readonly ToolDefinition[],
): OpenAIToolSchema[] | undefined {
  if (!tools || tools.length === 0) return undefined;
  return tools.map((tool) => ({
    type: 'function',
    function: {
      name: tool.name,
      description: tool.description,
      parameters: tool.inputSchema,
    },
  }));
}

export function buildBaseOpenAIRequestBody(params: LLMStreamParams): OpenAIChatRequestBody {
  const combinedSystem = [params.cacheableSystemPrompt, params.systemPrompt]
    .filter((s): s is string => typeof s === 'string' && s.trim().length > 0)
    .join('\n\n');

  const body: OpenAIChatRequestBody = {
    model: params.config.model,
    messages: translateMessagesToOpenAI(params.messages, combinedSystem || undefined),
    stream: true,
    stream_options: { include_usage: true },
  };

  const tools = translateToolsToOpenAI(params.tools);
  if (tools) {
    body.tools = tools;
  }
  if (params.config.maxOutputTokens !== undefined) {
    body.max_tokens = params.config.maxOutputTokens;
  }
  if (params.config.temperature !== undefined) {
    body.temperature = params.config.temperature;
  }
  if (params.config.topP !== undefined) {
    body.top_p = params.config.topP;
  }
  if (params.config.stopSequences && params.config.stopSequences.length > 0) {
    body.stop = [...params.config.stopSequences];
  }
  if (params.config.providerOptions) {
    Object.assign(body, params.config.providerOptions);
  }

  return body;
}

export function mapOpenAIFinishReason(reason: string | null | undefined): StopReason {
  switch (reason) {
    case 'stop':
      return 'end_turn';
    case 'tool_calls':
    case 'function_call':
      return 'tool_use';
    case 'length':
      return 'max_tokens';
    case 'content_filter':
      return 'content_filter';
    default:
      return 'unknown';
  }
}

export function mapOpenAIUsage(
  raw?: OpenAIStreamChunkPayload['usage'],
): UsageMetrics {
  const inputTokens = raw?.prompt_tokens ?? 0;
  const outputTokens = raw?.completion_tokens ?? 0;
  return {
    inputTokens,
    outputTokens,
    cacheReadTokens: raw?.prompt_tokens_details?.cached_tokens ?? 0,
    thinkingTokens: raw?.completion_tokens_details?.reasoning_tokens ?? 0,
    totalTokens: raw?.total_tokens ?? inputTokens + outputTokens,
  };
}

export class OpenAIStreamAccumulator {
  private text = '';
  private thinking = '';
  private stopReason: StopReason = 'end_turn';
  private model?: string;
  private usage: UsageMetrics = { inputTokens: 0, outputTokens: 0, totalTokens: 0 };
  private readonly toolCalls = new Map<
    number,
    { id: string; name: string; args: string; started: boolean }
  >();

  public ingest(payload: OpenAIStreamChunkPayload): StreamChunk[] {
    const emitted: StreamChunk[] = [];
    if (payload.model) {
      this.model = payload.model;
    }
    if (payload.usage) {
      this.usage = mapOpenAIUsage(payload.usage);
    }

    const choice = payload.choices?.[0];
    if (!choice) return emitted;

    if (choice.finish_reason) {
      this.stopReason = mapOpenAIFinishReason(choice.finish_reason);
    }

    const delta = choice.delta;
    if (!delta) return emitted;

    const reasoningDelta = delta.reasoning_content ?? delta.reasoning;
    if (typeof reasoningDelta === 'string' && reasoningDelta.length > 0) {
      this.thinking += reasoningDelta;
      emitted.push({
        type: 'thinking_delta',
        delta: reasoningDelta,
      });
    }

    if (typeof delta.content === 'string' && delta.content.length > 0) {
      this.text += delta.content;
      emitted.push({
        type: 'text_delta',
        delta: delta.content,
      });
    }

    if (Array.isArray(delta.tool_calls)) {
      for (const tc of delta.tool_calls) {
        const idx = tc.index ?? 0;
        let state = this.toolCalls.get(idx);
        if (!state) {
          state = {
            id: tc.id ?? `call_${idx}`,
            name: tc.function?.name ?? '',
            args: '',
            started: false,
          };
          this.toolCalls.set(idx, state);
        } else {
          if (tc.id && !state.started) state.id = tc.id;
          if (tc.function?.name) state.name += tc.function.name;
        }

        if (!state.started && state.name.length > 0) {
          state.started = true;
          emitted.push({
            type: 'tool_call_start',
            toolCallId: state.id,
            toolName: state.name,
            index: idx,
          });
        }

        if (tc.function?.arguments && tc.function.arguments.length > 0) {
          state.args += tc.function.arguments;
          emitted.push({
            type: 'tool_call_delta',
            toolCallId: state.id,
            argumentsDelta: tc.function.arguments,
            index: idx,
          });
        }
      }
    }

    return emitted;
  }

  public finalize(): StreamChunk {
    const content: ContentBlock[] = [];
    if (this.thinking.length > 0) {
      content.push({ type: 'thinking', thinking: this.thinking });
    }
    if (this.text.length > 0) {
      content.push({ type: 'text', text: this.text });
    }

    const sortedCalls = Array.from(this.toolCalls.entries()).sort((a, b) => a[0] - b[0]);
    for (const [, tc] of sortedCalls) {
      let parsedInput: Record<string, unknown> = {};
      if (tc.args.trim().length > 0) {
        try {
          const raw = JSON.parse(tc.args) as unknown;
          if (typeof raw === 'object' && raw !== null && !Array.isArray(raw)) {
            parsedInput = raw as Record<string, unknown>;
          }
        } catch {
          parsedInput = { _rawArguments: tc.args };
        }
      }
      content.push({
        type: 'tool_use',
        id: tc.id,
        name: tc.name,
        input: parsedInput,
      });
    }

    return {
      type: 'message_complete',
      stopReason:
        sortedCalls.length > 0 && this.stopReason === 'end_turn'
          ? 'tool_use'
          : this.stopReason,
      usage: this.usage,
      content,
      model: this.model,
    };
  }
}
