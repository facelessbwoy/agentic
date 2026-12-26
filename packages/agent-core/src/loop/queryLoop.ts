/**
 * Core async-generator TAOR (Think, Act, Observe, Repeat) execution loop.
 *
 * Completely provider-blind: routes every call through `ProviderRegistry` /
 * `LoopDeps.providerCall`, reads context limits from `ModelCatalog`, enforces
 * canonical three-role history (`user`, `assistant`, `tool`), and implements
 * bounded recovery for `max_tokens`, `context_length_exceeded`, transient
 * retryable errors, and fallback model switching.
 */

import type { HookRunner } from '../extensions/hooks/runner.js';
import type { AutoCompactResult } from '../memory/compaction/autoCompact.js';
import type { MicroCompactOptions } from '../memory/compaction/microCompact.js';
import type { MemoryManager } from '../memory/index.js';
import {
  formatImageUnavailableReminder,
  formatMediaUnavailableReminder,
} from '../prompts/attachments.js';
import { ocrImageBuffer } from '../utils/pdfAndOcr.js';
import {
  DEFAULT_MAX_RETRIES,
  accumulateUsage,
  normalizeProviderError,
  type ModelCatalog,
  type ProviderRegistry,
} from '../providers/index.js';
import {
  createTextMessage,
  extractToolCalls,
  type ContentBlock,
  type Message,
  type ToolCall,
} from '../types/messages.js';
import type {
  NormalizedProviderError,
  ReasoningEffort,
  StreamChunk,
  UsageMetrics,
} from '../types/providers.js';
import type { CheckpointStore, LoopState } from '../types/state.js';
import type { ExecutionEnvironment, ReadFileStateMap } from '../types/tools.js';
import { StreamingToolExecutor, partitionToolCalls } from '../tools/index.js';
import type { SteeringGateDrainSource } from '../gateway/lanes.js';
import type { OutputSpillOptions } from '../tools/outputSpill.js';
import type { ToolRegistry } from '../tools/registry.js';
import { createProductionLoopDeps, type LoopDeps } from './deps.js';

/**
 * Matches the blueprint's 200-turn safety ceiling (`forkSubagent.ts` /
 * `DEFAULT_SUBAGENT_MAX_TURNS`) so multi-step interactive sessions are not
 * prematurely cut off at 25 turns while keeping a finite runaway guard.
 */
export const DEFAULT_MAX_TURNS = 200;
export const DEFAULT_CONTEXT_WINDOW_TOKENS = 128_000;
export const DEFAULT_MAX_OUTPUT_TOKENS = 8_192;
export const MAX_OUTPUT_TOKENS_RECOVERY_LIMIT = 3;
export const DEFAULT_RETRY_BASE_DELAY_MS = 250;
export const MAX_TOKENS_CONTINUATION_NUDGE =
  'Your previous response was cut off at the maximum output length. Continue directly from where you stopped without repeating prior text.';

export type LoopTerminalReason =
  | 'completed'
  | 'max_turns'
  | 'budget_exceeded'
  | 'aborted'
  | 'error';

export type LoopEvent =
  | {
      readonly type: 'turn_start';
      readonly turnCount: number;
      readonly modelTarget: string;
    }
  | {
      readonly type: 'model_chunk';
      readonly turnCount: number;
      readonly chunk: StreamChunk;
    }
  | {
      readonly type: 'compaction';
      readonly tier: 'micro' | 'auto';
      readonly tokensSaved: number;
      readonly status: string;
      readonly summaryText?: string;
      readonly error?: string;
    }
  | {
      readonly type: 'tool_batch_start';
      readonly turnCount: number;
      readonly callCount: number;
      readonly batchCount: number;
    }
  | {
      readonly type: 'tool_progress';
      readonly turnCount: number;
      readonly toolCallId: string;
      readonly message: string;
      readonly fraction?: number;
    }
  | {
      readonly type: 'tool_result';
      readonly turnCount: number;
      readonly call: ToolCall;
      readonly message: Message;
      readonly durationMs: number;
      readonly spilled: boolean;
      readonly spilledPath?: string;
    }
  | {
      readonly type: 'recovery';
      readonly kind: 'max_tokens' | 'reactive_compact' | 'model_fallback' | 'image_fallback';
      readonly attempt: number;
      readonly detail?: string;
    }
  | {
      readonly type: 'checkpoint_saved';
      readonly sessionId: string;
      readonly turnCount: number;
    }
  | {
      readonly type: 'subagent_start';
      readonly subagentId: string;
      readonly parentToolCallId: string;
      readonly agentType: string;
      readonly description: string;
      readonly modelTarget: string;
    }
  | {
      readonly type: 'subagent_event';
      readonly subagentId: string;
      readonly parentToolCallId: string;
      readonly event: LoopEvent;
    }
  | {
      readonly type: 'subagent_complete';
      readonly subagentId: string;
      readonly parentToolCallId: string;
      readonly agentType: string;
      readonly status: LoopTerminalReason;
      readonly turnsUsed: number;
      readonly usage: UsageMetrics;
      readonly outputPreview: string;
    }
  | {
      readonly type: 'loop_complete';
      readonly reason: LoopTerminalReason;
      readonly state: LoopState;
      readonly error?: string;
    };

export interface LoopTerminalResult {
  readonly reason: LoopTerminalReason;
  readonly state: LoopState;
  readonly finalText: string;
  readonly error?: string;
}

export interface QueryLoopParams {
  readonly initialState: LoopState;
  readonly modelTarget: string;
  readonly fallbackModelTarget?: string;
  readonly systemPrompt?: string;
  readonly cacheableSystemPrompt?: string;
  readonly reasoningEffort?: ReasoningEffort;
  readonly temperature?: number;
  readonly maxOutputTokens?: number;
  readonly maxTurns?: number;
  readonly maxTotalTokens?: number;
  readonly maxOutputTokensRecoveries?: number;
  readonly maxTransientRetries?: number;
  readonly retryBaseDelayMs?: number;
  readonly toolTimeoutMs?: number;
  readonly keepRecentMessages?: number;
  readonly microCompact?: MicroCompactOptions;
  readonly spill?: OutputSpillOptions;
  readonly defaultContextWindowTokens?: number;
  /** Explicit context window override taking precedence over ModelCatalog metadata. */
  readonly contextWindowOverride?: number;
  readonly providerRegistry: ProviderRegistry;
  readonly catalog?: ModelCatalog;
  readonly toolRegistry: ToolRegistry;
  readonly env: ExecutionEnvironment;
  /** Optional separate execution environment for runtime state and spilled tool outputs. */
  readonly stateEnv?: ExecutionEnvironment;
  readonly hookRunner?: HookRunner;
  readonly memoryManager?: MemoryManager;
  readonly checkpointStore?: CheckpointStore;
  readonly steeringGate?: SteeringGateDrainSource;
  readonly now?: () => number;
  readonly signal?: AbortSignal;
  readonly deps?: Partial<LoopDeps>;
}

function extractTextFromBlocks(blocks: readonly ContentBlock[]): string {
  return blocks
    .filter((b): b is { type: 'text'; text: string } => b.type === 'text')
    .map((b) => b.text)
    .join('');
}

function getLastAssistantText(messages: readonly Message[]): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (msg && msg.role === 'assistant') {
      return extractTextFromBlocks(msg.content);
    }
  }
  return '';
}

function totalTokensFromUsage(usage: UsageMetrics): number {
  return usage.totalTokens ?? usage.inputTokens + usage.outputTokens;
}

export type ProviderMediaErrorKind =
  | 'rate_limit'
  | 'safety_blocked'
  | 'unsupported_media'
  | 'payload_too_large'
  | 'invalid_request'
  | 'upstream_error'
  | 'fatal'
  | 'other';

export function classifyProviderMediaError(err: NormalizedProviderError): ProviderMediaErrorKind {
  if (err.code === 'model_not_found' || err.code === 'aborted') {
    return 'fatal';
  }
  const msg = err.message.toLowerCase();
  if (
    err.code === 'rate_limit' ||
    err.statusCode === 429 ||
    msg.includes('rate limit') ||
    msg.includes('rate_limit') ||
    msg.includes('too many requests') ||
    msg.includes('resource_exhausted') ||
    msg.includes('quota exceeded') ||
    msg.includes('quota exhausted') ||
    msg.includes('throttl')
  ) {
    return 'rate_limit';
  }
  if (
    msg.includes('safety screening') ||
    msg.includes('content safety') ||
    msg.includes('safety filter') ||
    msg.includes('content filter') ||
    msg.includes('content_filter') ||
    msg.includes('moderation') ||
    msg.includes('policy') ||
    msg.includes('prohibited') ||
    msg.includes('harassment') ||
    msg.includes('recitation') ||
    msg.includes('blocked') ||
    msg.includes('unsafe')
  ) {
    return 'safety_blocked';
  }
  if (err.code === 'authentication' || err.statusCode === 401) {
    return 'fatal';
  }
  if (err.statusCode === 403) {
    return 'safety_blocked';
  }
  if (
    err.statusCode === 413 ||
    msg.includes('payload too large') ||
    msg.includes('request too large') ||
    msg.includes('too large') ||
    msg.includes('exceeds') && (msg.includes('size') || msg.includes('limit') || msg.includes('bytes'))
  ) {
    return 'payload_too_large';
  }
  if (
    err.statusCode === 415 ||
    msg.includes('image_url') ||
    msg.includes('inlinedata') ||
    msg.includes('inline_data') ||
    msg.includes('multimodal') ||
    /image.*(not support|unsupported|invalid|cannot|unable|disabled|failed|unavailable|rejected|too large|modality)/i.test(
      err.message,
    ) ||
    /vision.*(not support|unsupported|disabled|unavailable)/i.test(err.message) ||
    /(document|pdf|audio|video).*(not support|unsupported|invalid|disabled|unavailable|modality|inlinedata)/i.test(
      err.message,
    )
  ) {
    return 'unsupported_media';
  }
  if (err.code === 'invalid_request' || err.statusCode === 400 || err.statusCode === 422) {
    return 'invalid_request';
  }
  if (err.code === 'server_error' || err.statusCode === 500 || err.statusCode === 502 || err.statusCode === 503) {
    return 'upstream_error';
  }
  return 'other';
}

export function formatProviderErrorForSteering(
  err: NormalizedProviderError,
  kind: ProviderMediaErrorKind,
): string {
  if (kind === 'rate_limit') {
    return `Provider rate limit or quota exceeded (${err.provider}): ${err.message}. Please wait a moment and retry, or switch to another model/provider (e.g. Gemini) for immediate replies.`;
  }
  if (kind === 'safety_blocked') {
    return `Provider security/safety filter blocked this request (${err.provider}): ${err.message}. Try switching to another model/provider or sending a text summary.`;
  }
  if (kind === 'payload_too_large') {
    return `Attachment or request exceeded the provider size limit (${err.provider}): ${err.message}. Try sending a smaller file, fewer pages, or switching to another model/provider.`;
  }
  if (kind === 'unsupported_media') {
    return `The active model provider (${err.provider}) does not support this attachment type: ${err.message}. Switch to a multimodal model (e.g. Gemini) or send text.`;
  }
  return err.message;
}

function hasMediaOrDocumentContent(messages: readonly Message[]): boolean {
  for (const msg of messages) {
    for (const block of msg.content) {
      if (block.type === 'image' || block.type === 'document' || block.type === 'media') {
        return true;
      }
      if (block.type === 'tool_result' && block.images && block.images.length > 0) {
        return true;
      }
    }
  }
  return false;
}

async function tryExtractOcrText(base64Data: string): Promise<string | undefined> {
  if (!base64Data || base64Data.length < 32) return undefined;
  try {
    const buf = Buffer.from(base64Data, 'base64');
    const ocr = await ocrImageBuffer(buf, { timeoutMs: 20_000 });
    return ocr.ok && ocr.text.length > 0 ? ocr.text : undefined;
  } catch {
    return undefined;
  }
}

async function replaceMediaWithReminders(
  messages: readonly Message[],
  errorMessage: string,
  errorKind: ProviderMediaErrorKind,
): Promise<{ readonly messages: Message[]; readonly strippedCount: number; readonly ocrCount: number }> {
  let strippedCount = 0;
  let ocrCount = 0;
  const lowerError = errorMessage.toLowerCase();
  const isScreeningOutage =
    lowerError.includes('safety screening') && lowerError.includes('unavailable');
  const skipOcr =
    errorKind === 'rate_limit' || (errorKind === 'safety_blocked' && !isScreeningOutage);
  const updated: Message[] = [];

  for (const msg of messages) {
    let changed = false;
    const nextContent: ContentBlock[] = [];
    for (const block of msg.content) {
      if (block.type === 'image') {
        changed = true;
        strippedCount++;
        const ocrText = skipOcr ? undefined : await tryExtractOcrText(block.data);
        if (ocrText) ocrCount++;
        nextContent.push({
          type: 'text',
          text: formatImageUnavailableReminder({
            label: block.label ?? block.path ?? block.mimeType,
            path: block.path,
            errorMessage,
            ocrText,
          }),
        });
        continue;
      }
      if (block.type === 'document') {
        changed = true;
        strippedCount++;
        nextContent.push({
          type: 'text',
          text: formatMediaUnavailableReminder({
            kind: 'document',
            label: block.filename ?? block.path ?? block.mimeType,
            path: block.path,
            errorMessage,
          }),
        });
        continue;
      }
      if (block.type === 'media') {
        changed = true;
        strippedCount++;
        nextContent.push({
          type: 'text',
          text: formatMediaUnavailableReminder({
            kind: block.mediaKind,
            label: block.filename ?? block.label ?? block.mimeType,
            errorMessage,
          }),
        });
        continue;
      }
      if (block.type === 'tool_result' && block.images && block.images.length > 0) {
        changed = true;
        strippedCount += block.images.length;
        const reminders: string[] = [];
        for (const img of block.images) {
          const ocrText = skipOcr ? undefined : await tryExtractOcrText(img.data);
          if (ocrText) ocrCount++;
          reminders.push(
            formatImageUnavailableReminder({
              label: img.label ?? img.path ?? img.mimeType,
              path: img.path,
              errorMessage,
              ocrText,
            }),
          );
        }
        const existingText =
          typeof block.content === 'string'
            ? block.content
            : block.content.map((b) => b.text).join('');
        nextContent.push({
          ...block,
          content: existingText
            ? `${existingText}\n\n${reminders.join('\n\n')}`
            : reminders.join('\n\n'),
          images: undefined,
        });
        continue;
      }
      nextContent.push(block);
    }
    updated.push(changed ? { ...msg, content: nextContent } : msg);
  }
  return { messages: updated, strippedCount, ocrCount };
}

export async function* queryLoop(
  params: QueryLoopParams,
): AsyncGenerator<LoopEvent, LoopTerminalResult> {
  const deps = createProductionLoopDeps(params.providerRegistry, params.deps);
  const catalog = params.catalog ?? params.providerRegistry.catalog;
  const maxTurns = params.maxTurns ?? DEFAULT_MAX_TURNS;
  const maxOutputRecoveries = params.maxOutputTokensRecoveries ?? MAX_OUTPUT_TOKENS_RECOVERY_LIMIT;
  const maxTransientRetries = Math.max(0, params.maxTransientRetries ?? DEFAULT_MAX_RETRIES);
  const retryBaseDelayMs = params.retryBaseDelayMs ?? DEFAULT_RETRY_BASE_DELAY_MS;
  const defaultContextWindow = params.defaultContextWindowTokens ?? DEFAULT_CONTEXT_WINDOW_TOKENS;

  let activeTarget = params.modelTarget;
  let hasSwitchedToFallback = false;
  let hasAttemptedImageFallback = false;
  let maxOutputTokensRecoveryCount = 0;
  let hasAttemptedReactiveCompact = false;
  let transientRetryCount = 0;
  // Isolated per loop / sub-agent run so concurrent sessions never share read/mtime state.
  const readFileState: ReadFileStateMap = new Map();

  let producedAssistantMessageInRun = false;

  let state: LoopState = {
    ...params.initialState,
    messages: [...params.initialState.messages],
    metadata: {
      ...params.initialState.metadata,
      modelTarget: activeTarget,
    },
  };

  const saveCheckpoint = async (): Promise<LoopEvent | null> => {
    if (!params.checkpointStore) return null;
    await params.checkpointStore.save(state.sessionId, state);
    return {
      type: 'checkpoint_saved',
      sessionId: state.sessionId,
      turnCount: state.turnCount,
    };
  };

  const finish = async (
    reason: LoopTerminalReason,
    error?: string,
  ): Promise<LoopTerminalResult> => {
    const nextMetadata: Record<string, unknown> = {
      ...state.metadata,
      modelTarget: activeTarget,
      lastTerminalReason: reason,
    };
    if (error) {
      nextMetadata.lastTerminalError = error;
    } else {
      delete nextMetadata.lastTerminalError;
    }
    state = {
      ...state,
      metadata: nextMetadata,
    };
    await saveCheckpoint();
    return {
      reason,
      state,
      finalText:
        reason === 'error' || !producedAssistantMessageInRun
          ? ''
          : getLastAssistantText(state.messages),
      error,
    };
  };

  const resolveModelLimits = (target: string): {
    readonly providerId: string;
    readonly modelId: string;
    readonly contextWindowTokens: number;
    readonly maxOutputTokens: number;
  } => {
    const resolved = params.providerRegistry.resolveTarget(target);
    const info = resolved.modelInfo ?? catalog.getModel(resolved.providerId, resolved.modelId);
    return {
      providerId: resolved.providerId,
      modelId: resolved.modelId,
      contextWindowTokens:
        params.contextWindowOverride ?? info?.contextWindow ?? defaultContextWindow,
      maxOutputTokens:
        params.maxOutputTokens ?? info?.maxOutputTokens ?? DEFAULT_MAX_OUTPUT_TOKENS,
    };
  };

  const combinedSystemPrompt = [params.cacheableSystemPrompt, params.systemPrompt]
    .filter((s): s is string => typeof s === 'string' && s.trim().length > 0)
    .join('\n\n');

  const toolSchemas = params.toolRegistry.listSchemas();

  while (true) {
    if (params.signal?.aborted) {
      const done = await finish('aborted', 'Execution aborted.');
      yield { type: 'loop_complete', reason: done.reason, state: done.state, error: done.error };
      return done;
    }

    if (state.turnCount >= maxTurns) {
      const done = await finish('max_turns', `Reached maximum turns (${maxTurns}).`);
      yield { type: 'loop_complete', reason: done.reason, state: done.state, error: done.error };
      return done;
    }

    if (
      params.maxTotalTokens !== undefined &&
      totalTokensFromUsage(state.tokenUsage) >= params.maxTotalTokens
    ) {
      const done = await finish(
        'budget_exceeded',
        `Token budget exceeded (${totalTokensFromUsage(state.tokenUsage)} >= ${params.maxTotalTokens}).`,
      );
      yield { type: 'loop_complete', reason: done.reason, state: done.state, error: done.error };
      return done;
    }

    let limits;
    try {
      limits = resolveModelLimits(activeTarget);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const done = await finish('error', message);
      yield { type: 'loop_complete', reason: done.reason, state: done.state, error: done.error };
      return done;
    }

    // Pre-flight compaction: single-pass Tier 1 microCompact -> Tier 2 autoCompact.
    if (params.memoryManager) {
      const resolvedProvider = params.providerRegistry.resolveTarget(activeTarget).provider;
      const pipeline = await params.memoryManager.compactIfNeeded({
        sessionId: state.sessionId,
        messages: state.messages,
        compactionState: state.compaction,
        contextWindowTokens: limits.contextWindowTokens,
        maxOutputTokens: limits.maxOutputTokens,
        provider: resolvedProvider,
        modelConfig: {
          provider: limits.providerId,
          model: limits.modelId,
          maxOutputTokens: limits.maxOutputTokens,
        },
        systemPrompt: combinedSystemPrompt || undefined,
        tools: toolSchemas,
        microCompact: params.microCompact,
        keepRecentMessages: params.keepRecentMessages,
        lastReportedInputTokens: state.lastReportedInputTokens,
        hookRunner: params.hookRunner,
        turnCount: state.turnCount,
        now: deps.now(),
        signal: params.signal,
      });

      if (pipeline.micro.clearedCount > 0) {
        state = { ...state, messages: pipeline.micro.messages };
        yield {
          type: 'compaction',
          tier: 'micro',
          tokensSaved: pipeline.micro.tokensSaved,
          status: 'cleared',
        };
      }

      const autoResult: AutoCompactResult = pipeline.auto;
      if (
        autoResult.status === 'compacted' ||
        autoResult.status === 'circuit_open' ||
        autoResult.status === 'failed'
      ) {
        state = {
          ...state,
          messages: autoResult.messages,
          lastReportedInputTokens:
            autoResult.status === 'compacted' ? undefined : state.lastReportedInputTokens,
          compaction: autoResult.compactionState,
          compactionFailures: autoResult.compactionState.consecutiveFailures,
        };
        yield {
          type: 'compaction',
          tier: 'auto',
          tokensSaved: Math.max(0, autoResult.estimatedTokensBefore - autoResult.estimatedTokensAfter),
          status: autoResult.status,
          summaryText: autoResult.summaryText,
          error: autoResult.error,
        };
      }
    }

    const currentTurn = state.turnCount + 1;
    yield {
      type: 'turn_start',
      turnCount: currentTurn,
      modelTarget: activeTarget,
    };

    // Instantiate per-turn StreamingToolExecutor (blueprint src/query.ts +
    // StreamingToolExecutor.ts) so completed tool_use blocks start executing
    // mid-stream and stream results as soon as each finishes.
    const streamingToolExecutor = new StreamingToolExecutor(
      params.toolRegistry,
      {
        sessionId: state.sessionId,
        env: params.env,
        stateEnv: params.stateEnv,
        readFileState,
        activeModelTarget: activeTarget,
        providerRegistry: params.providerRegistry,
        now: params.now,
        signal: params.signal,
        metadata: {
          modelTarget: activeTarget,
          subagentDepth:
            typeof state.metadata.subagentDepth === 'number'
              ? state.metadata.subagentDepth
              : 0,
        },
      },
      {
        hookRunner: params.hookRunner,
        spill: params.spill,
        toolTimeoutMs: params.toolTimeoutMs,
      },
    );

    const emitStreamingItem = (
      item:
        | { readonly kind: 'nested_event'; readonly event: unknown }
        | { readonly kind: 'tool_result'; readonly record: import('../tools/orchestrator.js').ToolDispatchRecord },
    ): LoopEvent | null => {
      if (item.kind === 'nested_event') {
        if (item.event && typeof item.event === 'object' && 'type' in item.event) {
          const ev = item.event as Record<string, unknown>;
          if (ev.type === 'tool_progress' && typeof ev.turnCount !== 'number') {
            return {
              type: 'tool_progress',
              turnCount: currentTurn,
              toolCallId: String(ev.toolCallId ?? ''),
              message: String(ev.message ?? ''),
              ...(typeof ev.fraction === 'number' ? { fraction: ev.fraction } : {}),
            };
          }
          return item.event as LoopEvent;
        }
        return null;
      }
      const { record } = item;
      return {
        type: 'tool_result',
        turnCount: currentTurn,
        call: record.call,
        message: record.message,
        durationMs: record.durationMs,
        spilled: record.spilled,
        spilledPath: record.spilledPath,
      };
    };

    // Call provider via injectable LoopDeps seam.
    let assistantBlocks: ContentBlock[] = [];
    let stopReason: StreamChunk extends never ? never : string = 'end_turn';
    let turnUsage: UsageMetrics = { inputTokens: 0, outputTokens: 0, totalTokens: 0 };
    let providerError: NormalizedProviderError | undefined;
    let streamedText = '';

    try {
      const stream = deps.providerCall(activeTarget, {
        messages: state.messages,
        systemPrompt: params.systemPrompt,
        cacheableSystemPrompt: params.cacheableSystemPrompt,
        tools: toolSchemas,
        signal: params.signal,
        config: {
          maxOutputTokens: limits.maxOutputTokens,
          temperature: params.temperature,
          reasoningEffort: params.reasoningEffort,
        },
      });

      for await (const chunk of stream) {
        yield { type: 'model_chunk', turnCount: currentTurn, chunk };

        if (chunk.type === 'text_delta') {
          streamedText += chunk.delta;
        } else if (chunk.type === 'tool_call_end') {
          streamingToolExecutor.addTool({
            id: chunk.toolCallId,
            name: chunk.toolName,
            input: chunk.input,
            ...(chunk.signature ? { signature: chunk.signature } : {}),
          });
        } else if (chunk.type === 'message_complete') {
          assistantBlocks = [...chunk.content];
          stopReason = chunk.stopReason;
          turnUsage = chunk.usage;
        } else if (chunk.type === 'error') {
          providerError = chunk.error;
        }

        // Drain any completed tool results or nested subagent events right away
        // while the model continues streaming subsequent blocks.
        for (const completed of streamingToolExecutor.getCompletedResults()) {
          const ev = emitStreamingItem(completed);
          if (ev) yield ev;
        }
      }
    } catch (err) {
      providerError = normalizeProviderError(limits.providerId, err);
    }

    // Handle provider errors (abort, reactive compaction, transient retry, fallback).
    if (providerError) {
      streamingToolExecutor.discard();
      if (providerError.code === 'aborted' || params.signal?.aborted) {
        const done = await finish('aborted', providerError.message);
        yield { type: 'loop_complete', reason: done.reason, state: done.state, error: done.error };
        return done;
      }

      if (providerError.code === 'context_length_exceeded') {
        if (!hasAttemptedReactiveCompact && params.memoryManager) {
          hasAttemptedReactiveCompact = true;
          yield {
            type: 'recovery',
            kind: 'reactive_compact',
            attempt: state.compactionFailures + 1,
            detail: providerError.message,
          };

          const resolvedProvider = params.providerRegistry.resolveTarget(activeTarget).provider;
          const reactiveRes = await params.memoryManager.compactIfNeeded({
            sessionId: state.sessionId,
            messages: state.messages,
            compactionState: state.compaction,
            contextWindowTokens: limits.contextWindowTokens,
            maxOutputTokens: limits.maxOutputTokens,
            provider: resolvedProvider,
            modelConfig: {
              provider: limits.providerId,
              model: limits.modelId,
              maxOutputTokens: limits.maxOutputTokens,
            },
            systemPrompt: combinedSystemPrompt || undefined,
            tools: toolSchemas,
            keepRecentMessages: params.keepRecentMessages,
            hookRunner: params.hookRunner,
            turnCount: state.turnCount,
            now: deps.now(),
            force: true,
            signal: params.signal,
          });

          state = {
            ...state,
            messages: reactiveRes.messages,
            lastReportedInputTokens:
              reactiveRes.auto.status === 'compacted' ? undefined : state.lastReportedInputTokens,
            compaction: reactiveRes.compactionState,
            compactionFailures: reactiveRes.compactionState.consecutiveFailures,
          };

          yield {
            type: 'compaction',
            tier: 'auto',
            tokensSaved: Math.max(
              0,
              reactiveRes.auto.estimatedTokensBefore - reactiveRes.auto.estimatedTokensAfter,
            ),
            status: reactiveRes.auto.status,
            summaryText: reactiveRes.auto.summaryText,
            error: reactiveRes.auto.error,
          };

          if (reactiveRes.auto.status === 'compacted') {
            continue;
          }

          const done = await finish(
            'error',
            reactiveRes.auto.error ?? providerError.message,
          );
          yield { type: 'loop_complete', reason: done.reason, state: done.state, error: done.error };
          return done;
        }

        const done = await finish('error', providerError.message);
        yield { type: 'loop_complete', reason: done.reason, state: done.state, error: done.error };
        return done;
      }

      if (providerError.retryable && transientRetryCount < maxTransientRetries) {
        const delayMs = Math.min(30_000, retryBaseDelayMs * 2 ** transientRetryCount);
        transientRetryCount++;
        deps.logger.warn?.('Retrying transient provider error', {
          provider: providerError.provider,
          code: providerError.code,
          attempt: transientRetryCount,
          delayMs,
        });
        await deps.sleep(delayMs, params.signal);
        continue;
      }

      if (params.fallbackModelTarget && !hasSwitchedToFallback) {
        hasSwitchedToFallback = true;
        transientRetryCount = 0;
        const previousTarget = activeTarget;
        activeTarget = params.fallbackModelTarget;
        yield {
          type: 'recovery',
          kind: 'model_fallback',
          attempt: 1,
          detail: `${previousTarget} -> ${activeTarget}: ${providerError.message}`,
        };
        continue;
      }

      const mediaErrorKind = classifyProviderMediaError(providerError);

      // If this turn contains image/document/media attachment(s) and the provider rejected
      // them (safety filter, unsupported modality, payload too large, invalid request, or
      // upstream media error), replace those blocks with <system-reminder> steering guidance
      // once so the LLM can respond cleanly instead of killing the turn.
      // Never loop back onto the exact same provider for fatal/rate_limit errors.
      if (
        !hasAttemptedImageFallback &&
        mediaErrorKind !== 'fatal' &&
        mediaErrorKind !== 'rate_limit' &&
        mediaErrorKind !== 'other' &&
        hasMediaOrDocumentContent(state.messages)
      ) {
        hasAttemptedImageFallback = true;
        transientRetryCount = 0;
        const replaced = await replaceMediaWithReminders(
          state.messages,
          providerError.message,
          mediaErrorKind,
        );
        if (replaced.strippedCount > 0) {
          state = {
            ...state,
            messages: replaced.messages,
          };
          const ocrNote =
            replaced.ocrCount > 0
              ? `, OCR extracted text from ${replaced.ocrCount}`
              : '';
          yield {
            type: 'recovery',
            kind: 'image_fallback',
            attempt: 1,
            detail: `${providerError.message} (${replaced.strippedCount} attachment${replaced.strippedCount === 1 ? '' : 's'} replaced with steering reminder${ocrNote})`,
          };
          continue;
        }
      }

      const steeringError = formatProviderErrorForSteering(providerError, mediaErrorKind);
      const done = await finish('error', steeringError);
      yield { type: 'loop_complete', reason: done.reason, state: done.state, error: done.error };
      return done;
    }

    // Successful model call resets transient retry counter.
    transientRetryCount = 0;

    if (assistantBlocks.length === 0 && streamedText.length > 0) {
      assistantBlocks = [{ type: 'text', text: streamedText }];
    }

    const assistantMessage: Message = {
      id: deps.uuid(),
      role: 'assistant',
      content: assistantBlocks,
      timestamp: deps.now(),
    };
    producedAssistantMessageInRun = true;

    state = {
      ...state,
      turnCount: currentTurn,
      messages: [...state.messages, assistantMessage],
      tokenUsage: accumulateUsage(state.tokenUsage, turnUsage),
      lastReportedInputTokens:
        turnUsage.inputTokens > 0 ? turnUsage.inputTokens : state.lastReportedInputTokens,
    };

    // Inspect actual tool_use blocks (do not trust provider stop_reason alone).
    const toolCalls = extractToolCalls(assistantMessage);
    if (toolCalls.length > 0) {
      maxOutputTokensRecoveryCount = 0;
      hasAttemptedReactiveCompact = false;

      const batches = partitionToolCalls(toolCalls, params.toolRegistry);
      yield {
        type: 'tool_batch_start',
        turnCount: currentTurn,
        callCount: toolCalls.length,
        batchCount: batches.length,
      };

      // Add any tool calls not yet queued mid-stream (e.g. providers that
      // only materialize tool_use blocks inside message_complete).
      for (const call of toolCalls) {
        streamingToolExecutor.addTool(call);
      }

      // Yield nested subagent events and tool_result events live as each finishes
      // via Promise.race instead of waiting for the slowest sibling in a batch.
      for await (const item of streamingToolExecutor.getRemainingResults()) {
        const ev = emitStreamingItem(item);
        if (ev) yield ev;
      }

      const toolMessages = streamingToolExecutor.getOrderedMessages();
      state = {
        ...state,
        messages: [...state.messages, ...toolMessages],
      };

      const steeredAfterTools = params.steeringGate?.drain() ?? [];
      if (steeredAfterTools.length > 0) {
        const steeredMsgs = steeredAfterTools.map((item) =>
          createTextMessage(
            'user',
            item.source === 'background_announce'
              ? `[Background Task Update]:\n${item.text}`
              : `[New message from user while you were working]:\n${item.text}`,
            {
              id: deps.uuid(),
              timestamp: item.receivedAt || deps.now(),
              metadata: { steered: true, steeringId: item.id, source: item.source },
            },
          ),
        );
        state = {
          ...state,
          messages: [...state.messages, ...steeredMsgs],
        };
      }

      const cpEvent = await saveCheckpoint();
      if (cpEvent) yield cpEvent;
      continue;
    }

    streamingToolExecutor.dispose();

    // max_tokens truncation auto-continuation recovery.
    if (stopReason === 'max_tokens' && maxOutputTokensRecoveryCount < maxOutputRecoveries) {
      maxOutputTokensRecoveryCount++;
      yield {
        type: 'recovery',
        kind: 'max_tokens',
        attempt: maxOutputTokensRecoveryCount,
        detail: `Continuing truncated response (${maxOutputTokensRecoveryCount}/${maxOutputRecoveries}).`,
      };
      state = {
        ...state,
        messages: [
          ...state.messages,
          createTextMessage('user', MAX_TOKENS_CONTINUATION_NUDGE, {
            id: deps.uuid(),
            timestamp: deps.now(),
            metadata: { recovery: 'max_tokens', attempt: maxOutputTokensRecoveryCount },
          }),
        ],
      };
      const cpEvent = await saveCheckpoint();
      if (cpEvent) yield cpEvent;
      continue;
    }

    // Check steering gate right before finishing; if a message arrived while the
    // model was streaming text, handle it in this turn instead of dropping or delaying.
    if (params.steeringGate && params.steeringGate.accepting) {
      const steeredBeforeExit = params.steeringGate.drain();
      if (steeredBeforeExit.length > 0) {
        const steeredMsgs = steeredBeforeExit.map((item) =>
          createTextMessage(
            'user',
            item.source === 'background_announce'
              ? `[Background Task Update]:\n${item.text}`
              : `[Follow-up message from user sent while you were replying]:\n${item.text}`,
            {
              id: deps.uuid(),
              timestamp: item.receivedAt || deps.now(),
              metadata: { steered: true, steeringId: item.id, source: item.source },
            },
          ),
        );
        state = {
          ...state,
          messages: [...state.messages, ...steeredMsgs],
        };
        const cpEvent = await saveCheckpoint();
        if (cpEvent) yield cpEvent;
        continue;
      }
    }

    const done = await finish('completed');
    yield { type: 'loop_complete', reason: done.reason, state: done.state };
    return done;
  }
}
