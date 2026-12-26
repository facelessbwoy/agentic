/**
 * Canonical <-> Google Gemini `generateContent` wire-format translator.
 *
 * - Maps `system` -> `systemInstruction`
 * - Maps `assistant` -> `model`, `tool_use` -> `functionCall`, and `role: "tool"` -> `functionResponse`
 * - Emits `generationConfig.thinkingConfig` only when `capabilities.reasoning === true`.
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

let nextGeminiCallSeq = 0;

/**
 * Gemini's `generativelanguage.googleapis.com` Schema protobuf rejects standard
 * JSON Schema keywords outside its OpenAPI 3.0 subset (e.g., `additionalProperties`,
 * `$schema`, `minimum`, `maximum`, `minLength`, `maxLength`, `default`, union `type` arrays).
 * Strip unsupported keywords recursively while preserving type/shape metadata.
 */
export function sanitizeGeminiSchema(rawSchema: unknown): Record<string, unknown> {
  if (!rawSchema || typeof rawSchema !== 'object' || Array.isArray(rawSchema)) {
    return { type: 'object' };
  }

  const record = rawSchema as Record<string, unknown>;
  const out: Record<string, unknown> = {};

  if (Array.isArray(record.type)) {
    const types = record.type.filter((t): t is string => typeof t === 'string');
    const nonNull = types.filter((t) => t !== 'null');
    if (nonNull[0]) {
      out.type = nonNull[0];
    }
    if (types.includes('null')) {
      out.nullable = true;
    }
  } else if (typeof record.type === 'string') {
    out.type = record.type;
  }

  if (typeof record.format === 'string') {
    out.format = record.format;
  }
  if (typeof record.description === 'string') {
    out.description = record.description;
  }
  if (typeof record.nullable === 'boolean') {
    out.nullable = record.nullable;
  }
  if (Array.isArray(record.enum) && record.enum.length > 0) {
    out.enum = record.enum.map((v) => String(v));
    if (!out.type) {
      out.type = 'string';
    }
  }

  if (record.items !== undefined) {
    const itemSchema = Array.isArray(record.items) ? record.items[0] : record.items;
    if (itemSchema && typeof itemSchema === 'object') {
      out.items = sanitizeGeminiSchema(itemSchema);
    }
  }

  if (record.properties && typeof record.properties === 'object' && !Array.isArray(record.properties)) {
    const sanitizedProps: Record<string, unknown> = {};
    for (const [key, propVal] of Object.entries(record.properties as Record<string, unknown>)) {
      if (propVal && typeof propVal === 'object') {
        sanitizedProps[key] = sanitizeGeminiSchema(propVal);
      }
    }
    if (Object.keys(sanitizedProps).length > 0) {
      out.properties = sanitizedProps;
    }
    if (Array.isArray(record.required)) {
      const validRequired = record.required.filter(
        (r): r is string => typeof r === 'string' && r in sanitizedProps,
      );
      if (validRequired.length > 0) {
        out.required = validRequired;
      }
    }
  }

  if (!out.type && out.properties) {
    out.type = 'object';
  }

  return out;
}

export type GeminiPart =
  | { readonly text: string; readonly thought?: boolean; readonly thoughtSignature?: string }
  | { readonly inlineData: { readonly mimeType: string; readonly data: string } }
  | {
      readonly functionCall: { readonly name: string; readonly args: Record<string, unknown> };
      readonly thoughtSignature?: string;
    }
  | {
      readonly functionResponse: {
        readonly name: string;
        readonly response: Record<string, unknown>;
      };
    };

export interface GeminiTranslationOptions {
  readonly visionEnabled?: boolean;
  readonly pdfEnabled?: boolean;
  readonly mediaEnabled?: boolean;
}

export interface GeminiContent {
  readonly role: 'user' | 'model';
  readonly parts: GeminiPart[];
}

export interface GeminiRequestBody {
  systemInstruction?: { readonly parts: { readonly text: string }[] };
  contents: GeminiContent[];
  tools?: readonly {
    readonly functionDeclarations: readonly {
      readonly name: string;
      readonly description: string;
      readonly parameters: Record<string, unknown>;
    }[];
  }[];
  generationConfig?: {
    temperature?: number;
    topP?: number;
    maxOutputTokens?: number;
    stopSequences?: string[];
    thinkingConfig?: {
      thinkingBudget?: number;
      includeThoughts?: boolean;
    };
  };
  [key: string]: unknown;
}

const EFFORT_TO_THINKING_BUDGET: Readonly<Record<'low' | 'medium' | 'high', number>> = {
  low: 1_024,
  medium: 4_096,
  high: 16_384,
};

export function translateMessagesToGemini(
  messages: readonly Message[],
  options: GeminiTranslationOptions = {},
): {
  systemTexts: string[];
  contents: GeminiContent[];
} {
  const visionEnabled = options.visionEnabled !== false;
  const pdfEnabled = options.pdfEnabled !== false;
  const mediaEnabled = options.mediaEnabled !== false;
  const systemTexts: string[] = [];
  const contents: GeminiContent[] = [];

  const pushContent = (role: 'user' | 'model', parts: GeminiPart[]): void => {
    if (parts.length === 0) return;
    const prev = contents[contents.length - 1];
    if (prev && prev.role === role) {
      prev.parts.push(...parts);
    } else {
      contents.push({ role, parts: [...parts] });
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
      const parts: GeminiPart[] = [];
      for (const block of msg.content) {
        if (block.type !== 'tool_result') continue;
        const text =
          typeof block.content === 'string'
            ? block.content
            : block.content.map((b) => b.text).join('');
        parts.push({
          functionResponse: {
            name: block.name ?? msg.name ?? block.toolUseId,
            response: {
              toolUseId: block.toolUseId,
              isError: block.isError === true,
              content: text,
            },
          },
        });
        for (const doc of block.documents ?? []) {
          if (pdfEnabled) {
            parts.push({ inlineData: { mimeType: doc.mimeType, data: doc.data } });
          } else {
            parts.push({
              text: `[PDF document omitted — native PDF input disabled: ${doc.filename ?? doc.path ?? 'document.pdf'}${doc.pageCount ? ` (${doc.pageCount} pages)` : ''}]`,
            });
          }
        }
        for (const img of block.images ?? []) {
          if (visionEnabled) {
            parts.push({ inlineData: { mimeType: img.mimeType, data: img.data } });
          } else {
            parts.push({
              text: formatImageUnsupportedModelReminder(img.label ?? img.path ?? img.mimeType),
            });
          }
        }
      }
      pushContent('user', parts);
      continue;
    }

    if (msg.role === 'assistant') {
      const parts: GeminiPart[] = [];
      for (const block of msg.content) {
        if (block.type === 'thinking') {
          parts.push({
            text: block.thinking,
            thought: true,
            ...(block.signature ? { thoughtSignature: block.signature } : {}),
          });
        } else if (block.type === 'text') {
          parts.push({
            text: block.text,
            ...(block.signature ? { thoughtSignature: block.signature } : {}),
          });
        } else if (block.type === 'tool_use') {
          parts.push({
            functionCall: {
              name: block.name,
              args: block.input,
            },
            ...(block.signature ? { thoughtSignature: block.signature } : {}),
          });
        }
      }
      pushContent('model', parts);
      continue;
    }

    // role === 'user'
    const userParts: GeminiPart[] = [];
    for (const b of msg.content) {
      if (b.type === 'text') {
        userParts.push({ text: b.text });
      } else if (b.type === 'image') {
        if (visionEnabled) {
          userParts.push({ inlineData: { mimeType: b.mimeType, data: b.data } });
        } else {
          userParts.push({
            text: formatImageUnsupportedModelReminder(b.label ?? b.path ?? b.mimeType),
          });
        }
      } else if (b.type === 'document') {
        if (pdfEnabled) {
          userParts.push({ inlineData: { mimeType: b.mimeType, data: b.data } });
        } else {
          userParts.push({
            text: `[PDF document omitted — native PDF input disabled: ${b.filename ?? b.path ?? 'document.pdf'}${b.pageCount ? ` (${b.pageCount} pages)` : ''}]`,
          });
        }
      } else if (b.type === 'media') {
        if (mediaEnabled && b.data) {
          const cleanMime = b.mimeType.split(';')[0]?.trim().toLowerCase() || b.mimeType;
          userParts.push({ inlineData: { mimeType: cleanMime, data: b.data } });
        } else {
          userParts.push({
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
    }
    pushContent('user', userParts);
  }

  return { systemTexts, contents };
}

export function buildGeminiRequestBody(
  params: LLMStreamParams,
  reasoningEnabled: boolean,
  translationOptions?: GeminiTranslationOptions,
): GeminiRequestBody {
  const { systemTexts, contents } = translateMessagesToGemini(params.messages, translationOptions);

  const combinedSystemParts: string[] = [];
  if (params.cacheableSystemPrompt && params.cacheableSystemPrompt.trim().length > 0) {
    combinedSystemParts.push(params.cacheableSystemPrompt.trim());
  }
  if (params.systemPrompt && params.systemPrompt.trim().length > 0) {
    combinedSystemParts.push(params.systemPrompt.trim());
  }
  for (const s of systemTexts) {
    if (s.trim().length > 0) combinedSystemParts.push(s.trim());
  }

  const body: GeminiRequestBody = { contents };

  if (combinedSystemParts.length > 0) {
    body.systemInstruction = {
      parts: combinedSystemParts.map((text) => ({ text })),
    };
  }

  if (params.tools && params.tools.length > 0) {
    body.tools = [
      {
        functionDeclarations: params.tools.map((t) => ({
          name: t.name,
          description: t.description,
          parameters: sanitizeGeminiSchema(t.inputSchema),
        })),
      },
    ];
  }

  const genConfig: NonNullable<GeminiRequestBody['generationConfig']> = {};
  if (params.config.temperature !== undefined) genConfig.temperature = params.config.temperature;
  if (params.config.topP !== undefined) genConfig.topP = params.config.topP;
  if (params.config.maxOutputTokens !== undefined) {
    genConfig.maxOutputTokens = params.config.maxOutputTokens;
  }
  if (params.config.stopSequences && params.config.stopSequences.length > 0) {
    genConfig.stopSequences = [...params.config.stopSequences];
  }

  if (reasoningEnabled) {
    const effort = params.config.reasoningEffort;
    const thinkingCfg = params.config.thinking;
    if (effort === 'none' || thinkingCfg?.enabled === false) {
      genConfig.thinkingConfig = { thinkingBudget: 0, includeThoughts: false };
    } else if (thinkingCfg?.enabled) {
      genConfig.thinkingConfig = {
        thinkingBudget: thinkingCfg.budgetTokens ?? EFFORT_TO_THINKING_BUDGET.medium,
        includeThoughts: true,
      };
    } else if (effort && effort !== 'auto') {
      genConfig.thinkingConfig = {
        thinkingBudget: EFFORT_TO_THINKING_BUDGET[effort],
        includeThoughts: true,
      };
    }
  }

  if (Object.keys(genConfig).length > 0) {
    body.generationConfig = genConfig;
  }

  if (params.config.providerOptions) {
    Object.assign(body, params.config.providerOptions);
  }

  return body;
}

export function mapGeminiFinishReason(reason: string | undefined): StopReason {
  switch (reason) {
    case 'STOP':
      return 'end_turn';
    case 'MAX_TOKENS':
      return 'max_tokens';
    case 'SAFETY':
    case 'RECITATION':
    case 'BLOCKLIST':
    case 'PROHIBITED_CONTENT':
      return 'content_filter';
    default:
      return 'unknown';
  }
}

export class GeminiStreamAccumulator {
  private thinking = '';
  private thinkingSignature?: string;
  private text = '';
  private textSignature?: string;
  private stopReason: StopReason = 'end_turn';
  private model?: string;
  private usage: UsageMetrics = {
    inputTokens: 0,
    outputTokens: 0,
    thinkingTokens: 0,
    cacheReadTokens: 0,
    totalTokens: 0,
  };
  private readonly toolCalls: {
    id: string;
    name: string;
    args: Record<string, unknown>;
    signature?: string;
  }[] = [];

  public ingest(payload: Record<string, unknown>): StreamChunk[] {
    const emitted: StreamChunk[] = [];
    if (typeof payload.modelVersion === 'string') {
      this.model = payload.modelVersion;
    }

    const usageMeta = payload.usageMetadata as Record<string, number> | undefined;
    if (usageMeta) {
      const inputTokens = usageMeta.promptTokenCount ?? this.usage.inputTokens;
      const outputTokens = usageMeta.candidatesTokenCount ?? this.usage.outputTokens;
      const thinkingTokens = usageMeta.thoughtsTokenCount ?? this.usage.thinkingTokens ?? 0;
      const cacheReadTokens = usageMeta.cachedContentTokenCount ?? this.usage.cacheReadTokens ?? 0;
      this.usage = {
        inputTokens,
        outputTokens,
        thinkingTokens,
        cacheReadTokens,
        totalTokens: usageMeta.totalTokenCount ?? inputTokens + outputTokens,
      };
    }

    const candidates = payload.candidates as
      | readonly {
          finishReason?: string;
          content?: { parts?: readonly Record<string, unknown>[] };
        }[]
      | undefined;
    const candidate = candidates?.[0];
    if (!candidate) return emitted;

    if (candidate.finishReason) {
      this.stopReason = mapGeminiFinishReason(candidate.finishReason);
    }

    const parts = candidate.content?.parts ?? [];
    for (const part of parts) {
      const partSig = typeof part.thoughtSignature === 'string' ? part.thoughtSignature : undefined;

      if (typeof part.text === 'string') {
        if (part.thought === true) {
          if (partSig) this.thinkingSignature = partSig;
          if (part.text.length > 0) {
            this.thinking += part.text;
            emitted.push({ type: 'thinking_delta', delta: part.text });
          }
        } else {
          if (partSig) this.textSignature = partSig;
          if (part.text.length > 0) {
            this.text += part.text;
            emitted.push({ type: 'text_delta', delta: part.text });
          }
        }
      } else if (typeof part.functionCall === 'object' && part.functionCall !== null) {
        const fc = part.functionCall as { name?: string; args?: Record<string, unknown> };
        const name = fc.name ?? '';
        const args = fc.args ?? {};
        const idx = this.toolCalls.length;
        const id = `gemini_call_${++nextGeminiCallSeq}_${idx}`;
        this.toolCalls.push({ id, name, args, ...(partSig ? { signature: partSig } : {}) });
        emitted.push({ type: 'tool_call_start', toolCallId: id, toolName: name, index: idx });
        emitted.push({
          type: 'tool_call_delta',
          toolCallId: id,
          argumentsDelta: JSON.stringify(args),
          index: idx,
        });
        emitted.push({
          type: 'tool_call_end',
          toolCallId: id,
          toolName: name,
          input: args,
          index: idx,
          ...(partSig ? { signature: partSig } : {}),
        });
      }
    }

    return emitted;
  }

  public finalize(): StreamChunk {
    const content: ContentBlock[] = [];
    if (this.thinking.length > 0) {
      content.push({
        type: 'thinking',
        thinking: this.thinking,
        ...(this.thinkingSignature ? { signature: this.thinkingSignature } : {}),
      });
    }
    if (this.text.length > 0) {
      content.push({
        type: 'text',
        text: this.text,
        ...(this.textSignature ? { signature: this.textSignature } : {}),
      });
    }
    for (const call of this.toolCalls) {
      content.push({
        type: 'tool_use',
        id: call.id,
        name: call.name,
        input: call.args,
        ...(call.signature ? { signature: call.signature } : {}),
      });
    }

    return {
      type: 'message_complete',
      stopReason:
        this.toolCalls.length > 0 && this.stopReason === 'end_turn'
          ? 'tool_use'
          : this.stopReason,
      usage: this.usage,
      content,
      model: this.model,
    };
  }
}
