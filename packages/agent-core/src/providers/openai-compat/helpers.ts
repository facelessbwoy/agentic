/**
 * Shared OpenAI Chat Completions wire-format translation and streaming delta
 * assembly helpers used by `OpenAICompatBase`, `OpenAIProvider`, and
 * `NvidiaNimProvider`.
 */

import {
  formatImageUnsupportedModelReminder,
  formatMediaUnsupportedModelReminder,
} from '../../prompts/attachments.js';
import type { ContentBlock, Message } from '../../types/messages.js';
import type {
  LLMStreamParams,
  StopReason,
  StreamChunk,
  UsageMetrics,
} from '../../types/providers.js';
import type { ToolDefinition } from '../../types/tools.js';

export type OpenAIWireContentPart =
  | { readonly type: 'text'; readonly text: string }
  | { readonly type: 'image_url'; readonly image_url: { readonly url: string } };

export interface OpenAIMessage {
  readonly role: 'system' | 'user' | 'assistant' | 'tool';
  readonly content: string | readonly OpenAIWireContentPart[] | null;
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

export interface OpenAITranslationOptions {
  readonly visionEnabled?: boolean;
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
  options: OpenAITranslationOptions = {},
): OpenAIMessage[] {
  const visionEnabled = options.visionEnabled !== false;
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
      const followUpParts: OpenAIWireContentPart[] = [];
      for (const block of msg.content) {
        if (block.type !== 'tool_result') continue;
        let text =
          typeof block.content === 'string'
            ? block.content
            : block.content.map((b) => b.text).join('');
        const notices: string[] = [];
        for (const doc of block.documents ?? []) {
          notices.push(
            `[PDF document "${doc.filename ?? doc.path ?? 'document.pdf'}"${doc.pageCount ? ` (${doc.pageCount} pages)` : ''}: this OpenAI-compatible provider does not accept raw application/pdf blocks; use read({ path, pages }) to inspect rasterized pages or extracted text.]`,
          );
        }
        if (block.images && block.images.length > 0) {
          if (visionEnabled) {
            followUpParts.push({
              type: 'text',
              text: `Rendered image(s) returned by tool "${block.name ?? block.toolUseId}":`,
            });
            for (const img of block.images) {
              followUpParts.push({
                type: 'image_url',
                image_url: { url: `data:${img.mimeType};base64,${img.data}` },
              });
            }
          } else {
            for (const img of block.images) {
              notices.push(
                formatImageUnsupportedModelReminder(img.label ?? img.path ?? img.mimeType),
              );
            }
          }
        }
        if (notices.length > 0) {
          text = text ? `${text}\n\n${notices.join('\n')}` : notices.join('\n');
        }
        out.push({
          role: 'tool',
          tool_call_id: block.toolUseId,
          ...(block.name ? { name: block.name } : {}),
          content: text,
        });
      }
      if (followUpParts.length > 0) {
        out.push({ role: 'user', content: followUpParts });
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
    const hasVisionImage = visionEnabled && msg.content.some((b) => b.type === 'image');
    if (!hasVisionImage) {
      const textParts: string[] = [];
      for (const b of msg.content) {
        if (b.type === 'text') {
          textParts.push(b.text);
        } else if (b.type === 'image') {
          textParts.push(
            formatImageUnsupportedModelReminder(b.label ?? b.path ?? b.mimeType),
          );
        } else if (b.type === 'document') {
          textParts.push(
            `[PDF document "${b.filename ?? b.path ?? 'document.pdf'}"${b.pageCount ? ` (${b.pageCount} pages)` : ''} — use read({ path, pages }) to inspect contents on OpenAI-compatible providers.]`,
          );
        } else if (b.type === 'media') {
          textParts.push(
            formatMediaUnsupportedModelReminder({
              mediaKind: b.mediaKind,
              label: b.label ?? b.filename ?? b.path ?? b.mediaKind,
              path: b.path,
              mimeType: b.mimeType,
              ptt: b.ptt,
              ephemeral: b.ephemeral,
            }),
          );
        }
      }
      out.push({
        role: 'user',
        content: textParts.join('\n'),
        ...(msg.name ? { name: msg.name } : {}),
      });
      continue;
    }

    const parts: OpenAIWireContentPart[] = [];
    for (const b of msg.content) {
      if (b.type === 'text') {
        parts.push({ type: 'text', text: b.text });
      } else if (b.type === 'image') {
        parts.push({
          type: 'image_url',
          image_url: { url: `data:${b.mimeType};base64,${b.data}` },
        });
      } else if (b.type === 'document') {
        parts.push({
          type: 'text',
          text: `[PDF document "${b.filename ?? b.path ?? 'document.pdf'}"${b.pageCount ? ` (${b.pageCount} pages)` : ''} — use read({ path, pages }) to inspect contents on OpenAI-compatible providers.]`,
        });
      } else if (b.type === 'media') {
        parts.push({
          type: 'text',
          text: formatMediaUnsupportedModelReminder({
            mediaKind: b.mediaKind,
            label: b.label ?? b.filename ?? b.path ?? b.mediaKind,
            path: b.path,
            mimeType: b.mimeType,
            ptt: b.ptt,
            ephemeral: b.ephemeral,
          }),
        });
      }
    }
    out.push({
      role: 'user',
      content: parts,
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

export function buildBaseOpenAIRequestBody(
  params: LLMStreamParams,
  translationOptions?: OpenAITranslationOptions,
): OpenAIChatRequestBody {
  const combinedSystem = [params.cacheableSystemPrompt, params.systemPrompt]
    .filter((s): s is string => typeof s === 'string' && s.trim().length > 0)
    .join('\n\n');

  const body: OpenAIChatRequestBody = {
    model: params.config.model,
    messages: translateMessagesToOpenAI(params.messages, combinedSystem || undefined, translationOptions),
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
    { id: string; name: string; args: string; started: boolean; ended: boolean }
  >();

  private tryParseCompleteObject(rawArgs: string): Record<string, unknown> | undefined {
    const trimmed = rawArgs.trim();
    if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) {
      return undefined;
    }
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      // Partial JSON object not yet complete.
    }
    return undefined;
  }

  private parseFinalizeInput(rawArgs: string): Record<string, unknown> {
    if (rawArgs.trim().length === 0) {
      return {};
    }
    try {
      const raw = JSON.parse(rawArgs) as unknown;
      if (typeof raw === 'object' && raw !== null && !Array.isArray(raw)) {
        return raw as Record<string, unknown>;
      }
      return {};
    } catch {
      return { _rawArguments: rawArgs };
    }
  }

  private emitEndForIndex(
    idx: number,
    state: { id: string; name: string; args: string; started: boolean; ended: boolean },
    emitted: StreamChunk[],
  ): void {
    if (!state.started || state.ended) return;
    state.ended = true;
    emitted.push({
      type: 'tool_call_end',
      toolCallId: state.id,
      toolName: state.name,
      input: this.parseFinalizeInput(state.args),
      index: idx,
    });
  }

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
    if (delta) {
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

          // Flush any earlier un-ended tool call once a subsequent index begins.
          for (const [prevIdx, prevState] of this.toolCalls.entries()) {
            if (prevIdx < idx && prevState.started && !prevState.ended) {
              this.emitEndForIndex(prevIdx, prevState, emitted);
            }
          }

          let state = this.toolCalls.get(idx);
          if (!state) {
            state = {
              id: tc.id ?? `call_${idx}`,
              name: tc.function?.name ?? '',
              args: '',
              started: false,
              ended: false,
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

          if (state.started && !state.ended) {
            const completeInput = this.tryParseCompleteObject(state.args);
            if (completeInput !== undefined) {
              state.ended = true;
              emitted.push({
                type: 'tool_call_end',
                toolCallId: state.id,
                toolName: state.name,
                input: completeInput,
                index: idx,
              });
            }
          }
        }
      }
    }

    if (choice.finish_reason) {
      const sorted = Array.from(this.toolCalls.entries()).sort((a, b) => a[0] - b[0]);
      for (const [idx, state] of sorted) {
        if (state.started && !state.ended) {
          this.emitEndForIndex(idx, state, emitted);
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
      content.push({
        type: 'tool_use',
        id: tc.id,
        name: tc.name,
        input: this.parseFinalizeInput(tc.args),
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
