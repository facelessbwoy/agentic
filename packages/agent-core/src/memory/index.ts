/**
 * Phase 4: Context compaction (Tier 1 microCompact + Tier 2 autoCompact),
 * pluggable durable memory stores (no manual remember/recall tools), and
 * gated background consolidation (autoDream).
 */

export const MEMORY_MODULE_PHASE = 4 as const;

export * from './tokenEstimator.js';
export * from './compaction/microCompact.js';
export * from './compaction/prompt.js';
export * from './compaction/autoCompact.js';
export * from './store/types.js';
export * from './store/envStore.js';
export * from './store/inMemoryStore.js';
export * from './dream/autoDream.js';

import type { HookRunner } from '../extensions/hooks/runner.js';
import type { PromptSection } from '../prompts/defaults.js';
import type { Message } from '../types/messages.js';
import type { LLMProvider, ModelConfig } from '../types/providers.js';
import type { CompactionState } from '../types/state.js';
import type { ToolDefinition } from '../types/tools.js';
import {
  autoCompactMessages,
  type AutoCompactResult,
  type CompactionThresholdConfig,
} from './compaction/autoCompact.js';
import {
  microCompactMessages,
  type MicroCompactOptions,
  type MicroCompactResult,
} from './compaction/microCompact.js';
import {
  runAutoDream,
  type AutoDreamConfig,
  type AutoDreamResult,
} from './dream/autoDream.js';
import {
  MAX_INDEX_BYTES,
  MAX_INDEX_LINES,
  formatMemoryPromptSection,
  type ConsolidationState,
  type MemoryStore,
} from './store/types.js';
import { estimateConversationTokens } from './tokenEstimator.js';

export interface MemoryManagerOptions {
  readonly store: MemoryStore;
  readonly hookRunner?: HookRunner;
  readonly maxIndexLines?: number;
  readonly maxIndexBytes?: number;
  readonly dreamConfig?: AutoDreamConfig;
}

export interface CompactIfNeededParams extends CompactionThresholdConfig {
  readonly sessionId: string;
  readonly messages: readonly Message[];
  readonly compactionState?: CompactionState;
  readonly provider: LLMProvider;
  readonly modelConfig: ModelConfig;
  readonly systemPrompt?: string;
  readonly tools?: readonly ToolDefinition[];
  readonly microCompact?: MicroCompactOptions;
  readonly keepRecentMessages?: number;
  readonly lastReportedInputTokens?: number;
  readonly hookRunner?: HookRunner;
  readonly turnCount?: number;
  readonly now?: number;
  readonly force?: boolean;
  readonly signal?: AbortSignal;
}

export interface CompactPipelineResult {
  readonly micro: MicroCompactResult;
  readonly auto: AutoCompactResult;
  readonly messages: readonly Message[];
  readonly compactionState: CompactionState;
}

export class MemoryManager {
  public readonly store: MemoryStore;
  private readonly hookRunner?: HookRunner;
  private readonly maxIndexLines: number;
  private readonly maxIndexBytes: number;
  private readonly dreamConfig: AutoDreamConfig;

  public constructor(options: MemoryManagerOptions) {
    this.store = options.store;
    this.hookRunner = options.hookRunner;
    this.maxIndexLines = options.maxIndexLines ?? MAX_INDEX_LINES;
    this.maxIndexBytes = options.maxIndexBytes ?? MAX_INDEX_BYTES;
    this.dreamConfig = options.dreamConfig ?? {};
  }

  public estimateTokens(input: {
    readonly messages: readonly Message[];
    readonly systemPrompt?: string;
    readonly tools?: readonly ToolDefinition[];
  }): number {
    return estimateConversationTokens(input);
  }

  public microCompact(
    messages: readonly Message[],
    options?: MicroCompactOptions,
  ): MicroCompactResult {
    return microCompactMessages(messages, options);
  }

  public async compactIfNeeded(
    params: CompactIfNeededParams,
  ): Promise<CompactPipelineResult> {
    const micro = microCompactMessages(params.messages, params.microCompact);
    const auto = await autoCompactMessages({
      ...params,
      messages: micro.messages,
      prunedTokensSinceReport: micro.tokensSaved,
      hookRunner: params.hookRunner ?? this.hookRunner,
    });

    return {
      micro,
      auto,
      messages: auto.messages,
      compactionState: auto.compactionState,
    };
  }

  public async getPromptSection(): Promise<PromptSection> {
    const index = await this.store.readIndex();
    return formatMemoryPromptSection(index, {
      maxLines: this.maxIndexLines,
      maxBytes: this.maxIndexBytes,
    });
  }

  public async recordSessionCompleted(): Promise<ConsolidationState> {
    const state = await this.store.getConsolidationState();
    const updated: ConsolidationState = {
      ...state,
      sessionsSinceLastConsolidation: state.sessionsSinceLastConsolidation + 1,
    };
    await this.store.setConsolidationState(updated);
    return updated;
  }

  public async maybeRunAutoDream(params: {
    readonly provider: LLMProvider;
    readonly modelConfig: ModelConfig;
    readonly sessionNotes: readonly string[];
    readonly timezone?: string;
    readonly now?: number;
    readonly force?: boolean;
    readonly signal?: AbortSignal;
  }): Promise<AutoDreamResult> {
    return runAutoDream({
      ...this.dreamConfig,
      ...params,
      store: this.store,
    });
  }

  public async runAutoDream(params: {
    readonly provider: LLMProvider;
    readonly modelConfig: ModelConfig;
    readonly sessionNotes: readonly string[];
    readonly timezone?: string;
    readonly now?: number;
    readonly force?: boolean;
    readonly signal?: AbortSignal;
  }): Promise<AutoDreamResult> {
    return this.maybeRunAutoDream(params);
  }
}
