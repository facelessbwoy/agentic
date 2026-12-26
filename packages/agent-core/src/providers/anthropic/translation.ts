/**
 * Canonical <-> Anthropic Messages API wire-format translator.
 *
 * - Extracts `role: "system"` into top-level `system` blocks, attaching
 *   `cache_control: { type: "ephemeral" }` on stable cacheable sections.
 * - Groups consecutive canonical `role: "tool"` messages into a single
 *   `role: "user"` message containing `tool_result` blocks.
 * - Emits `thinking` / `output_config` only when `capabilities.reasoning === true`.
 */

import {
  formatImageUnsupportedModelReminder,
  formatMediaUnsupportedModelReminder,
} from '../../prompts/attachments.js';
import { SYSTEM_PROMPT_DYNAMIC_BOUNDARY } from '../../prompts/defaults.js';
import type { ContentBlock, Message } from '../../types/messages.js';
import type {
  LLMStreamParams,
  StopReason,
  StreamChunk,
  UsageMetrics,
} from '../../types/providers.js';
import type { ToolDefinition } from '../../types/tools.js';

export interface AnthropicSystemBlock {
  readonly type: 'text';
  readonly text: string;
  readonly cache_control?: { readonly type: 'ephemeral' };
}

export type AnthropicMediaBlock =
  | { readonly type: 'text'; readonly text: string }
  | {
      readonly type: 'image';
      readonly source: {
        readonly type: 'base64';
        readonly media_type: 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif';
        readonly data: string;
      };
    }
  | {
      readonly type: 'document';
      readonly source: {
        readonly type: 'base64';
        readonly media_type: 'application/pdf';
        readonly data: string;
      };
    };

export type AnthropicContentBlock =
  | AnthropicMediaBlock
  | { readonly type: 'thinking'; readonly thinking: string; readonly signature?: string }
  | {
      readonly type: 'tool_use';
      readonly id: string;
      readonly name: string;
      readonly input: Record<string, unknown>;
    }
  | {
      readonly type: 'tool_result';
      readonly tool_use_id: string;
      readonly content: string | readonly AnthropicMediaBlock[];
      readonly is_error?: boolean;
    };

export interface AnthropicTranslationOptions {
  readonly visionEnabled?: boolean;
  readonly pdfEnabled?: boolean;
}

export interface AnthropicMessage {
  readonly role: 'user' | 'assistant';
  readonly content: AnthropicContentBlock[];
}

export interface AnthropicToolSchema {
  readonly name: string;
  readonly description: string;
  readonly input_schema: ToolDefinition['inputSchema'];
}

export interface AnthropicRequestBody {
  model: string;
  max_tokens: number;
  stream: true;
  system?: AnthropicSystemBlock[];
  messages: AnthropicMessage[];
  tools?: AnthropicToolSchema[];
  temperature?: number;
  top_p?: number;
  stop_sequences?: string[];
  thinking?: { readonly type: 'enabled'; readonly budget_tokens: number } | { readonly type: 'disabled' };
  output_config?: { readonly effort: 'low' | 'medium' | 'high' };
  [key: string]: unknown;
}

const DEFAULT_ANTHROPIC_MAX_TOKENS = 4_096;
const EFFORT_TO_BUDGET: Readonly<Record<'low' | 'medium' | 'high', number>> = {
  low: 2_048,
  medium: 8_192,
  high: 16_384,
};

function buildSystemBlocks(params: LLMStreamParams, extraSystemMessages: readonly string[]): AnthropicSystemBlock[] {
  const blocks: AnthropicSystemBlock[] = [];

  if (params.cacheableSystemPrompt && params.cacheableSystemPrompt.trim().length > 0) {
    blocks.push({
      type: 'text',
      text: params.cacheableSystemPrompt.trim(),
      cache_control: { type: 'ephemeral' },
    });
  }

  if (params.systemPrompt && params.systemPrompt.trim().length > 0) {
    const boundaryIdx = params.systemPrompt.indexOf(SYSTEM_PROMPT_DYNAMIC_BOUNDARY);
    if (boundaryIdx !== -1 && !params.cacheableSystemPrompt) {
      const staticPart = params.systemPrompt.slice(0, boundaryIdx).trim();
      const dynamicPart = params.systemPrompt
        .slice(boundaryIdx + SYSTEM_PROMPT_DYNAMIC_BOUNDARY.length)
        .trim();
      if (staticPart) {
        blocks.push({
          type: 'text',
          text: staticPart,
          cache_control: { type: 'ephemeral' },
        });
      }
      if (dynamicPart) {
        blocks.push({ type: 'text', text: dynamicPart });
      }
    } else {
      const cleaned = params.systemPrompt.replace(SYSTEM_PROMPT_DYNAMIC_BOUNDARY, '').trim();
      if (cleaned) {
        blocks.push({ type: 'text', text: cleaned });
      }
    }
  }

  for (const extra of extraSystemMessages) {
    const trimmed = extra.trim();
    if (trimmed) {
      blocks.push({ type: 'text', text: trimmed });
    }
  }

  return blocks;
}

export function translateMessagesToAnthropic(
  messages: readonly Message[],
  options: AnthropicTranslationOptions = {},
): {
  systemTexts: string[];
  messages: AnthropicMessage[];
} {
  const visionEnabled = options.visionEnabled !== false;
  const pdfEnabled = options.pdfEnabled !== false;
  const systemTexts: string[] = [];
  const out: AnthropicMessage[] = [];

  const pushUserBlocks = (blocks: AnthropicContentBlock[]): void => {
    const prev = out[out.length - 1];
    if (prev && prev.role === 'user') {
      prev.content.push(...blocks);
    } else {
      out.push({ role: 'user', content: [...blocks] });
    }
  };

  for (const msg of messages) {
    if (msg.role === 'system') {
      const text = msg.content
        .filter((b): b is { type: 'text'; text: string } => b.type === 'text')
        .map((b) => b.text)
        .join('\n');
      if (text) systemTexts.push(text);
      continue;
    }

    if (msg.role === 'tool') {
      const resultBlocks: AnthropicContentBlock[] = [];
      for (const block of msg.content) {
        if (block.type !== 'tool_result') continue;
        const baseText =
          typeof block.content === 'string'
            ? block.content
            : block.content.map((b) => b.text).join('');
        const hasImages = Boolean(block.images && block.images.length > 0);
        const hasDocs = Boolean(block.documents && block.documents.length > 0);
        if (!hasImages && !hasDocs) {
          resultBlocks.push({
            type: 'tool_result',
            tool_use_id: block.toolUseId,
            content: baseText,
            ...(block.isError ? { is_error: true } : {}),
          });
          continue;
        }
        const parts: AnthropicMediaBlock[] = [];
        if (baseText.length > 0) {
          parts.push({ type: 'text', text: baseText });
        }
        for (const doc of block.documents ?? []) {
          if (pdfEnabled) {
            parts.push({
              type: 'document',
              source: { type: 'base64', media_type: 'application/pdf', data: doc.data },
            });
          } else {
            parts.push({
              type: 'text',
              text: `[PDF document omitted — native PDF input disabled: ${doc.filename ?? doc.path ?? 'document.pdf'}${doc.pageCount ? ` (${doc.pageCount} pages)` : ''}]`,
            });
          }
        }
        for (const img of block.images ?? []) {
          if (visionEnabled) {
            parts.push({
              type: 'image',
              source: { type: 'base64', media_type: img.mimeType, data: img.data },
            });
          } else {
            parts.push({
              type: 'text',
              text: formatImageUnsupportedModelReminder(img.label ?? img.path ?? img.mimeType),
            });
          }
        }
        resultBlocks.push({
          type: 'tool_result',
          tool_use_id: block.toolUseId,
          content: parts,
          ...(block.isError ? { is_error: true } : {}),
        });
      }
      if (resultBlocks.length > 0) {
        pushUserBlocks(resultBlocks);
      }
      continue;
    }

    if (msg.role === 'assistant') {
      const blocks: AnthropicContentBlock[] = [];
      for (const block of msg.content) {
        if (block.type === 'thinking') {
          blocks.push({
            type: 'thinking',
            thinking: block.thinking,
            ...(block.signature ? { signature: block.signature } : {}),
          });
        } else if (block.type === 'text') {
          blocks.push({ type: 'text', text: block.text });
        } else if (block.type === 'tool_use') {
          blocks.push({
            type: 'tool_use',
            id: block.id,
            name: block.name,
            input: block.input,
          });
        }
      }
      if (blocks.length > 0) {
        out.push({ role: 'assistant', content: blocks });
      }
      continue;
    }

    // role === 'user'
    const userBlocks: AnthropicContentBlock[] = [];
    for (const b of msg.content) {
      if (b.type === 'text') {
        userBlocks.push({ type: 'text', text: b.text });
      } else if (b.type === 'image') {
        if (visionEnabled) {
          userBlocks.push({
            type: 'image',
            source: { type: 'base64', media_type: b.mimeType, data: b.data },
          });
        } else {
          userBlocks.push({
            type: 'text',
            text: formatImageUnsupportedModelReminder(b.label ?? b.path ?? b.mimeType),
          });
        }
      } else if (b.type === 'document') {
        if (pdfEnabled) {
          userBlocks.push({
            type: 'document',
            source: { type: 'base64', media_type: 'application/pdf', data: b.data },
          });
        } else {
          userBlocks.push({
            type: 'text',
            text: `[PDF document omitted — native PDF input disabled: ${b.filename ?? b.path ?? 'document.pdf'}${b.pageCount ? ` (${b.pageCount} pages)` : ''}]`,
          });
        }
      } else if (b.type === 'media') {
        userBlocks.push({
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
    if (userBlocks.length > 0) {
      pushUserBlocks(userBlocks);
    }
  }

  return { systemTexts, messages: out };
}

export function buildAnthropicRequestBody(
  params: LLMStreamParams,
  reasoningEnabled: boolean,
  translationOptions?: AnthropicTranslationOptions,
): AnthropicRequestBody {
  const { systemTexts, messages } = translateMessagesToAnthropic(params.messages, translationOptions);
  const systemBlocks = buildSystemBlocks(params, systemTexts);

  const body: AnthropicRequestBody = {
    model: params.config.model,
    max_tokens: params.config.maxOutputTokens ?? DEFAULT_ANTHROPIC_MAX_TOKENS,
    stream: true,
    messages,
  };

  if (systemBlocks.length > 0) {
    body.system = systemBlocks;
  }

  if (params.tools && params.tools.length > 0) {
    body.tools = params.tools.map((t) => ({
      name: t.name,
      description: t.description,
      input_schema: t.inputSchema,
    }));
  }

  if (params.config.temperature !== undefined) {
    body.temperature = params.config.temperature;
  }
  if (params.config.topP !== undefined) {
    body.top_p = params.config.topP;
  }
  if (params.config.stopSequences && params.config.stopSequences.length > 0) {
    body.stop_sequences = [...params.config.stopSequences];
  }

  if (reasoningEnabled) {
    const effort = params.config.reasoningEffort;
    const thinkingCfg = params.config.thinking;
    if (effort === 'none' || thinkingCfg?.enabled === false) {
      body.thinking = { type: 'disabled' };
    } else if (thinkingCfg?.enabled) {
      const budget = Math.max(1_024, thinkingCfg.budgetTokens ?? EFFORT_TO_BUDGET.medium);
      body.thinking = { type: 'enabled', budget_tokens: budget };
      if (effort && effort !== 'auto') {
        body.output_config = { effort };
      }
    } else if (effort && effort !== 'auto') {
      body.thinking = { type: 'enabled', budget_tokens: EFFORT_TO_BUDGET[effort] };
      body.output_config = { effort };
    }
  }

  if (params.config.providerOptions) {
    Object.assign(body, params.config.providerOptions);
  }

  return body;
}

export function mapAnthropicStopReason(reason: string | null | undefined): StopReason {
  switch (reason) {
    case 'end_turn':
      return 'end_turn';
    case 'tool_use':
      return 'tool_use';
    case 'max_tokens':
      return 'max_tokens';
    case 'stop_sequence':
      return 'stop_sequence';
    default:
      return 'unknown';
  }
}

export class AnthropicStreamAccumulator {
  private model?: string;
  private stopReason: StopReason = 'end_turn';
  private usage: UsageMetrics = {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    totalTokens: 0,
  };
  private readonly blocks = new Map<
    number,
    {
      type: 'text' | 'thinking' | 'tool_use';
      text: string;
      signature?: string;
      id?: string;
      name?: string;
      args: string;
      ended?: boolean;
    }
  >();

  private parseToolInput(rawArgs: string): Record<string, unknown> {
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

  public ingest(eventName: string | undefined, data: Record<string, unknown>): StreamChunk[] {
    const type = typeof data.type === 'string' ? data.type : eventName;
    const emitted: StreamChunk[] = [];

    if (type === 'message_start') {
      const message = data.message as
        | { model?: string; usage?: Record<string, number> }
        | undefined;
      if (message?.model) this.model = message.model;
      if (message?.usage) {
        const input = message.usage.input_tokens ?? 0;
        const cacheRead = message.usage.cache_read_input_tokens ?? 0;
        const cacheWrite = message.usage.cache_creation_input_tokens ?? 0;
        this.usage = {
          ...this.usage,
          inputTokens: input,
          cacheReadTokens: cacheRead,
          cacheWriteTokens: cacheWrite,
          totalTokens: input + this.usage.outputTokens,
        };
      }
      return emitted;
    }

    if (type === 'content_block_start') {
      const index = typeof data.index === 'number' ? data.index : 0;
      const block = data.content_block as Record<string, unknown> | undefined;
      if (!block) return emitted;

      if (block.type === 'tool_use') {
        const id = String(block.id ?? `tool_${index}`);
        const name = String(block.name ?? '');
        this.blocks.set(index, { type: 'tool_use', text: '', id, name, args: '', ended: false });
        emitted.push({ type: 'tool_call_start', toolCallId: id, toolName: name, index });
      } else if (block.type === 'thinking') {
        this.blocks.set(index, { type: 'thinking', text: '', args: '' });
      } else {
        this.blocks.set(index, { type: 'text', text: '', args: '' });
      }
      return emitted;
    }

    if (type === 'content_block_delta') {
      const index = typeof data.index === 'number' ? data.index : 0;
      const delta = data.delta as Record<string, unknown> | undefined;
      const block = this.blocks.get(index);
      if (!delta || !block) return emitted;

      if (delta.type === 'text_delta' && typeof delta.text === 'string') {
        block.text += delta.text;
        emitted.push({ type: 'text_delta', delta: delta.text, index });
      } else if (delta.type === 'thinking_delta' && typeof delta.thinking === 'string') {
        block.text += delta.thinking;
        emitted.push({ type: 'thinking_delta', delta: delta.thinking, index });
      } else if (delta.type === 'signature_delta' && typeof delta.signature === 'string') {
        block.signature = (block.signature ?? '') + delta.signature;
      } else if (delta.type === 'input_json_delta' && typeof delta.partial_json === 'string') {
        block.args += delta.partial_json;
        emitted.push({
          type: 'tool_call_delta',
          toolCallId: block.id ?? `tool_${index}`,
          argumentsDelta: delta.partial_json,
          index,
        });
      }
      return emitted;
    }

    if (type === 'content_block_stop') {
      const index = typeof data.index === 'number' ? data.index : 0;
      const block = this.blocks.get(index);
      if (block && block.type === 'tool_use' && !block.ended) {
        block.ended = true;
        emitted.push({
          type: 'tool_call_end',
          toolCallId: block.id ?? `tool_${index}`,
          toolName: block.name ?? '',
          input: this.parseToolInput(block.args),
          index,
        });
      }
      return emitted;
    }

    if (type === 'message_delta') {
      const delta = data.delta as { stop_reason?: string } | undefined;
      if (delta?.stop_reason) {
        this.stopReason = mapAnthropicStopReason(delta.stop_reason);
      }
      const usage = data.usage as { output_tokens?: number } | undefined;
      if (typeof usage?.output_tokens === 'number') {
        this.usage = {
          ...this.usage,
          outputTokens: usage.output_tokens,
          totalTokens: this.usage.inputTokens + usage.output_tokens,
        };
      }
      return emitted;
    }

    return emitted;
  }

  public finalize(): StreamChunk {
    const ordered = Array.from(this.blocks.entries()).sort((a, b) => a[0] - b[0]);
    const content: ContentBlock[] = [];

    for (const [, block] of ordered) {
      if (block.type === 'thinking') {
        content.push({
          type: 'thinking',
          thinking: block.text,
          ...(block.signature ? { signature: block.signature } : {}),
        });
      } else if (block.type === 'text') {
        content.push({ type: 'text', text: block.text });
      } else {
        content.push({
          type: 'tool_use',
          id: block.id ?? 'tool_0',
          name: block.name ?? '',
          input: this.parseToolInput(block.args),
        });
      }
    }

    return {
      type: 'message_complete',
      stopReason: this.stopReason,
      usage: this.usage,
      content,
      model: this.model,
    };
  }
}
