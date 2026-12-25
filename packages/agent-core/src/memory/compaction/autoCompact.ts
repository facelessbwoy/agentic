/**
 * Tier 2 — Auto-Compaction.
 *
 * Calculates the effective context window minus reserved summary output and
 * buffer tokens, enforces the 3-consecutive-failure circuit breaker, invokes
 * `pre_compact` lifecycle hooks, summarizes older turns via `LLMProvider`, and
 * preserves recent boundary turns intact.
 */

import type { HookRunner } from '../../extensions/hooks/runner.js';
import { createTextMessage, type Message } from '../../types/messages.js';
import type { LLMProvider, ModelConfig, UsageMetrics } from '../../types/providers.js';
import {
  DEFAULT_MAX_COMPACTION_FAILURES,
  type CompactionState,
} from '../../types/state.js';
import type { ToolDefinition } from '../../types/tools.js';
import { estimateConversationTokens } from '../tokenEstimator.js';
import {
  COMPACTION_SYSTEM_PROMPT,
  buildCompactionUserPrompt,
  extractCompactionSummary,
} from './prompt.js';

export const MAX_OUTPUT_TOKENS_FOR_SUMMARY = 20_000;
export const AUTOCOMPACT_BUFFER_TOKENS = 13_000;
export const WARNING_THRESHOLD_BUFFER_TOKENS = 20_000;
export const MANUAL_COMPACT_BUFFER_TOKENS = 3_000;
export const MAX_CONSECUTIVE_AUTOCOMPACT_FAILURES = DEFAULT_MAX_COMPACTION_FAILURES;
export const DEFAULT_KEEP_RECENT_MESSAGES = 4;

export interface CompactionThresholdConfig {
  readonly contextWindowTokens: number;
  readonly maxOutputTokens?: number;
  readonly reservedSummaryTokens?: number;
  readonly bufferTokens?: number;
}

export interface CompactionThresholds {
  readonly contextWindowTokens: number;
  readonly reservedSummaryTokens: number;
  readonly bufferTokens: number;
  readonly effectiveWindowTokens: number;
  readonly effectiveLimit: number;
  readonly warningLimit: number;
}

export function computeCompactionThresholds(
  config: CompactionThresholdConfig,
): CompactionThresholds {
  const maxOutput = config.maxOutputTokens ?? MAX_OUTPUT_TOKENS_FOR_SUMMARY;
  const reservedSummaryTokens =
    config.reservedSummaryTokens ?? Math.min(maxOutput, MAX_OUTPUT_TOKENS_FOR_SUMMARY);
  const bufferTokens = config.bufferTokens ?? AUTOCOMPACT_BUFFER_TOKENS;
  const effectiveWindowTokens = Math.max(0, config.contextWindowTokens - reservedSummaryTokens);
  const effectiveLimit = Math.max(0, effectiveWindowTokens - bufferTokens);
  const warningLimit = Math.max(0, effectiveLimit - WARNING_THRESHOLD_BUFFER_TOKENS);

  return {
    contextWindowTokens: config.contextWindowTokens,
    reservedSummaryTokens,
    bufferTokens,
    effectiveWindowTokens,
    effectiveLimit,
    warningLimit,
  };
}

export interface AutoCompactOptions extends CompactionThresholdConfig {
  readonly sessionId: string;
  readonly messages: readonly Message[];
  readonly compactionState?: CompactionState;
  readonly provider: LLMProvider;
  readonly modelConfig: ModelConfig;
  readonly systemPrompt?: string;
  readonly tools?: readonly ToolDefinition[];
  readonly hookRunner?: HookRunner;
  readonly keepRecentMessages?: number;
  /** Most recent provider-reported input token count for accurate threshold evaluation. */
  readonly lastReportedInputTokens?: number;
  /** Tokens pruned locally (e.g. by microCompact) since lastReportedInputTokens was captured. */
  readonly prunedTokensSinceReport?: number;
  readonly turnCount?: number;
  readonly now?: number;
  readonly force?: boolean;
  readonly signal?: AbortSignal;
}

export type AutoCompactStatus =
  | 'skipped_below_threshold'
  | 'skipped_insufficient_messages'
  | 'circuit_open'
  | 'compacted'
  | 'failed';

export interface AutoCompactResult {
  readonly status: AutoCompactStatus;
  readonly messages: readonly Message[];
  readonly compactionState: CompactionState;
  readonly estimatedTokensBefore: number;
  readonly estimatedTokensAfter: number;
  readonly effectiveLimit: number;
  readonly summaryText?: string;
  readonly usage?: UsageMetrics;
  readonly error?: string;
}

function defaultCompactionState(maxFailures = MAX_CONSECUTIVE_AUTOCOMPACT_FAILURES): CompactionState {
  return {
    compacted: false,
    consecutiveFailures: 0,
    maxConsecutiveFailures: maxFailures,
  };
}

export async function autoCompactMessages(
  options: AutoCompactOptions,
): Promise<AutoCompactResult> {
  const state = options.compactionState ?? defaultCompactionState();
  const maxFailures = state.maxConsecutiveFailures || MAX_CONSECUTIVE_AUTOCOMPACT_FAILURES;
  const thresholds = computeCompactionThresholds(options);

  const estimatedTokensBefore = estimateConversationTokens({
    messages: options.messages,
    systemPrompt: options.systemPrompt,
    tools: options.tools,
  });

  const adjustedReportedTokens =
    options.lastReportedInputTokens !== undefined && options.lastReportedInputTokens > 0
      ? Math.max(0, options.lastReportedInputTokens - (options.prunedTokensSinceReport ?? 0))
      : 0;
  const effectiveTokensBefore = Math.max(estimatedTokensBefore, adjustedReportedTokens);

  if (state.consecutiveFailures >= maxFailures) {
    return {
      status: 'circuit_open',
      messages: options.messages,
      compactionState: state,
      estimatedTokensBefore: effectiveTokensBefore,
      estimatedTokensAfter: effectiveTokensBefore,
      effectiveLimit: thresholds.effectiveLimit,
      error: `Auto-compaction circuit breaker open after ${state.consecutiveFailures} consecutive failures.`,
    };
  }

  if (!options.force && effectiveTokensBefore < thresholds.effectiveLimit) {
    return {
      status: 'skipped_below_threshold',
      messages: options.messages,
      compactionState: state,
      estimatedTokensBefore: effectiveTokensBefore,
      estimatedTokensAfter: effectiveTokensBefore,
      effectiveLimit: thresholds.effectiveLimit,
    };
  }

  const keepRecent = Math.max(0, options.keepRecentMessages ?? DEFAULT_KEEP_RECENT_MESSAGES);
  const splitIndex = Math.max(0, options.messages.length - keepRecent);

  // Avoid splitting away from an assistant tool_use leaving orphaned role:"tool" messages at the head.
  let safeSplitIndex = splitIndex;
  while (safeSplitIndex > 0 && options.messages[safeSplitIndex]?.role === 'tool') {
    safeSplitIndex--;
  }

  const toSummarize = options.messages.slice(0, safeSplitIndex);
  const preservedTail = options.messages.slice(safeSplitIndex);

  if (toSummarize.length === 0) {
    return {
      status: 'skipped_insufficient_messages',
      messages: options.messages,
      compactionState: state,
      estimatedTokensBefore: effectiveTokensBefore,
      estimatedTokensAfter: effectiveTokensBefore,
      effectiveLimit: thresholds.effectiveLimit,
    };
  }

  let extraHookInstructions: string | undefined;
  if (options.hookRunner) {
    const hookResults = await options.hookRunner.run('pre_compact', {
      sessionId: options.sessionId,
      signal: options.signal,
      payload: {
        messages: options.messages,
        estimatedTokens: effectiveTokensBefore,
        thresholdTokens: thresholds.effectiveLimit,
      },
    });
    const notes = hookResults
      .map((r) => r.additionalContext?.trim())
      .filter((n): n is string => Boolean(n && n.length > 0));
    if (notes.length > 0) {
      extraHookInstructions = notes.join('\n');
    }
  }

  try {
    const userPrompt = buildCompactionUserPrompt(
      toSummarize,
      state.summaryText,
      extraHookInstructions,
    );

    let streamedText = '';
    let finalUsage: UsageMetrics | undefined;
    let streamError: string | undefined;

    for await (const chunk of options.provider.stream({
      systemPrompt: COMPACTION_SYSTEM_PROMPT,
      messages: [createTextMessage('user', userPrompt)],
      config: {
        ...options.modelConfig,
        maxOutputTokens: Math.min(
          options.modelConfig.maxOutputTokens ?? MAX_OUTPUT_TOKENS_FOR_SUMMARY,
          MAX_OUTPUT_TOKENS_FOR_SUMMARY,
        ),
      },
      signal: options.signal,
    })) {
      if (chunk.type === 'text_delta') {
        streamedText += chunk.delta;
      } else if (chunk.type === 'message_complete') {
        finalUsage = chunk.usage;
        if (!streamedText) {
          streamedText = chunk.content
            .filter((b): b is { type: 'text'; text: string } => b.type === 'text')
            .map((b) => b.text)
            .join('');
        }
      } else if (chunk.type === 'error') {
        streamError = chunk.error.message;
      }
    }

    if (streamError) {
      throw new Error(streamError);
    }

    const summaryText = extractCompactionSummary(streamedText);
    if (!summaryText) {
      throw new Error('Compaction provider returned an empty summary.');
    }

    const summaryMessage = createTextMessage(
      'user',
      `## Compacted Conversation Summary\n\n${summaryText}`,
      {
        timestamp: options.now ?? Date.now(),
        metadata: { compactedBoundary: true, summarizedMessageCount: toSummarize.length },
      },
    );

    const nextMessages: Message[] = [summaryMessage, ...preservedTail];
    const estimatedTokensAfter = estimateConversationTokens({
      messages: nextMessages,
      systemPrompt: options.systemPrompt,
      tools: options.tools,
    });

    const nextState: CompactionState = {
      compacted: true,
      lastCompactedAt: options.now ?? Date.now(),
      lastCompactedTurn: options.turnCount ?? state.lastCompactedTurn,
      consecutiveFailures: 0,
      maxConsecutiveFailures: maxFailures,
      summaryText,
    };

    return {
      status: 'compacted',
      messages: nextMessages,
      compactionState: nextState,
      estimatedTokensBefore: effectiveTokensBefore,
      estimatedTokensAfter,
      effectiveLimit: thresholds.effectiveLimit,
      summaryText,
      usage: finalUsage,
    };
  } catch (err) {
    const errorMsg = err instanceof Error ? err.message : String(err);
    const nextState: CompactionState = {
      ...state,
      consecutiveFailures: state.consecutiveFailures + 1,
      maxConsecutiveFailures: maxFailures,
    };

    return {
      status: 'failed',
      messages: options.messages,
      compactionState: nextState,
      estimatedTokensBefore: effectiveTokensBefore,
      estimatedTokensAfter: effectiveTokensBefore,
      effectiveLimit: thresholds.effectiveLimit,
      error: errorMsg,
    };
  }
}
