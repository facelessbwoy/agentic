/**
 * Loop execution state, compaction circuit-breaker tracking, and stateless
 * checkpoint persistence contracts.
 */

import type { Message } from './messages.js';
import type { UsageMetrics } from './providers.js';

export type MemoryCategory = 'user' | 'feedback' | 'project' | 'reference';

export interface CompactionState {
  readonly compacted: boolean;
  readonly lastCompactedAt?: number;
  readonly lastCompactedTurn?: number;
  /** Consecutive compaction failures used as a circuit breaker. */
  readonly consecutiveFailures: number;
  readonly maxConsecutiveFailures: number;
  readonly summaryText?: string;
}

export interface LoopState {
  readonly sessionId: string;
  readonly messages: readonly Message[];
  readonly turnCount: number;
  readonly tokenUsage: UsageMetrics;
  /** Most recent provider-reported prompt/input token count (used by autoCompact). */
  readonly lastReportedInputTokens?: number;
  /** Total consecutive compaction failures (circuit breaker shortcut). */
  readonly compactionFailures: number;
  readonly compaction?: CompactionState;
  readonly metadata: Readonly<Record<string, unknown>>;
}

export interface CheckpointMetadata {
  readonly sessionId: string;
  readonly updatedAt: number;
  readonly turnCount: number;
  readonly messageCount: number;
}

/**
 * Storage adapter enabling stateless / serverless loop resumption.
 */
export interface CheckpointStore {
  save(sessionId: string, state: LoopState): Promise<void>;
  load(sessionId: string): Promise<LoopState | null>;
  delete?(sessionId: string): Promise<void>;
  list?(): Promise<CheckpointMetadata[]>;
}

export const DEFAULT_MAX_COMPACTION_FAILURES = 3;

export function createInitialUsageMetrics(): UsageMetrics {
  return {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    thinkingTokens: 0,
    totalTokens: 0,
  };
}

export function createInitialLoopState(
  sessionId: string,
  metadata: Readonly<Record<string, unknown>> = {},
): LoopState {
  return {
    sessionId,
    messages: [],
    turnCount: 0,
    tokenUsage: createInitialUsageMetrics(),
    compactionFailures: 0,
    compaction: {
      compacted: false,
      consecutiveFailures: 0,
      maxConsecutiveFailures: DEFAULT_MAX_COMPACTION_FAILURES,
    },
    metadata,
  };
}
