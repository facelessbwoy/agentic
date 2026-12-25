/**
 * Phase 6A: Coordinator & sub-agent orchestration contracts.
 *
 * All definitions are provider-agnostic, runtime-agnostic (zero direct
 * `node:fs` or terminal UI dependencies), and ready to be wrapped by an
 * HTTP/SSE API service.
 */

import type { ExtensionRegistry } from '../extensions/index.js';
import type { HookRunner } from '../extensions/hooks/runner.js';
import type { LoopEvent } from '../loop/queryLoop.js';
import type { MemoryManager } from '../memory/index.js';
import type { ModelCatalog, ProviderRegistry } from '../providers/index.js';
import type { ReasoningEffort, UsageMetrics } from '../types/providers.js';
import type { ExecutionEnvironment } from '../types/tools.js';
import type { ToolRegistry } from '../tools/registry.js';

export type SubagentSourceTier = 'built-in' | 'workspace' | 'plugin' | 'api';

export type SubagentExecutionMode = 'interactive' | 'background';

export type SubagentTerminalStatus =
  | 'completed'
  | 'max_turns'
  | 'budget_exceeded'
  | 'aborted'
  | 'error';

/**
 * Unified 3-tier (+ API) sub-agent specification matching the reference
 * `BaseAgentDefinition` shape without proprietary fields or branding.
 */
export interface AgentDefinition {
  readonly agentType: string;
  readonly whenToUse: string;
  /** Explicit allowed tool names, or `['*']` to inherit all filtered tools. */
  readonly tools: readonly string[];
  readonly disallowedTools?: readonly string[];
  /** Optional provider/model target override (e.g. `"nvidia/fast-model"` or `"fast-model"`). */
  readonly model?: string;
  readonly reasoningEffort?: ReasoningEffort;
  readonly maxTurns?: number;
  /** Optional skill names to preload into the child worker's context. */
  readonly skills?: readonly string[];
  readonly systemPrompt: string;
  readonly sourceTier: SubagentSourceTier;
  /** Optional plugin identifier when `sourceTier === 'plugin'`. */
  readonly plugin?: string;
  /** Optional origin path or URI for debugging / reload support. */
  readonly source?: string;
}

export interface ToolFilterPolicy {
  readonly sourceTier: SubagentSourceTier;
  readonly executionMode?: SubagentExecutionMode;
  /** Current nesting depth (0 = root parent, 1 = child worker, ...). */
  readonly depth?: number;
  /** Maximum allowed recursive nesting depth (`0` disables nested `spawn_agent`). */
  readonly maxDepth?: number;
  /** Additional global meta-tools stripped at Layer 1. */
  readonly extraGlobalDisallowed?: readonly string[];
  /** Additional restrictions applied to non-built-in tiers at Layer 2. */
  readonly extraCustomDisallowed?: readonly string[];
  /** Explicit allowlist of tools permitted in background mode at Layer 3. */
  readonly backgroundAllowedTools?: readonly string[];
  /** Per-agent allowlist (`['*']` allows all tools surviving Layers 1-3). */
  readonly tools?: readonly string[];
  /** Per-agent explicit denylist subtracted at Layer 4. */
  readonly disallowedTools?: readonly string[];
}

export interface ToolFilterResult {
  readonly registry: ToolRegistry;
  readonly allowed: readonly string[];
  readonly blockedByLayer1: readonly string[];
  readonly blockedByLayer2: readonly string[];
  readonly blockedByLayer3: readonly string[];
  readonly blockedByLayer4: readonly string[];
  readonly unknownRequested: readonly string[];
}

export type SubagentEventEmitter = (event: LoopEvent) => void;

export interface SubagentRunOptions {
  readonly agent: AgentDefinition;
  readonly description: string;
  readonly taskPrompt: string;
  readonly parentToolCallId: string;
  readonly parentModelTarget: string;
  readonly parentSessionId?: string;
  readonly subagentId?: string;
  readonly depth?: number;
  readonly maxDepth?: number;
  readonly executionMode?: SubagentExecutionMode;
  readonly modelOverride?: string;
  readonly reasoningEffortOverride?: ReasoningEffort;
  readonly maxTurnsOverride?: number;
  readonly maxTotalTokens?: number;
  readonly contextWindowOverride?: number;
  readonly providerRegistry: ProviderRegistry;
  readonly catalog?: ModelCatalog;
  readonly parentToolRegistry: ToolRegistry;
  readonly env: ExecutionEnvironment;
  readonly stateEnv?: ExecutionEnvironment;
  readonly extensions?: ExtensionRegistry;
  readonly hookRunner?: HookRunner;
  readonly memoryManager?: MemoryManager;
  readonly toolFilterOverrides?: Omit<
    ToolFilterPolicy,
    'sourceTier' | 'tools' | 'disallowedTools' | 'depth' | 'maxDepth' | 'executionMode'
  >;
  readonly onEvent?: SubagentEventEmitter;
  readonly now?: () => number;
  readonly signal?: AbortSignal;
}

export interface SubagentRunResult {
  readonly subagentId: string;
  readonly parentToolCallId: string;
  readonly agentType: string;
  readonly modelTarget: string;
  readonly status: SubagentTerminalStatus;
  readonly turnsUsed: number;
  readonly durationMs: number;
  readonly usage: UsageMetrics;
  readonly finalResponse: string;
  readonly error?: string;
}
