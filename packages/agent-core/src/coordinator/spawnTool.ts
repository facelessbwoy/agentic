/**
 * `spawn_agent` tool (`isReadOnly: true`, `isConcurrencySafe: true`).
 *
 * Because `spawn_agent` is marked concurrency-safe, emitting multiple
 * `spawn_agent` tool calls in one parent turn causes Phase 2's
 * `partitionToolCalls()` to dispatch them concurrently via `Promise.all`
 * while live nested events bubble up through the parent's `LoopEvent` stream.
 */

import type { ExtensionRegistry } from '../extensions/index.js';
import type { HookRunner } from '../extensions/hooks/runner.js';
import type { LoopEvent } from '../loop/queryLoop.js';
import type { MemoryManager } from '../memory/index.js';
import type { ModelCatalog, ProviderRegistry } from '../providers/index.js';
import type { ReasoningEffort } from '../types/providers.js';
import type { AgentTool, ExecutionEnvironment, ToolExecutionResult } from '../types/tools.js';
import type { ToolRegistry } from '../tools/registry.js';
import { runSubagent } from './runSubagent.js';
import { SPAWN_AGENT_TOOL_NAME } from './toolFilter.js';
import type { AgentDefinition, SubagentExecutionMode, ToolFilterPolicy } from './types.js';

export interface SpawnAgentToolInput extends Record<string, unknown> {
  readonly agent_type: string;
  readonly description: string;
  readonly prompt: string;
  readonly model?: string;
  readonly reasoning_effort?: ReasoningEffort;
  readonly max_turns?: number;
}

export interface SpawnAgentRegistrySource {
  get(agentType: string): AgentDefinition | undefined;
  list(): AgentDefinition[];
}

export interface CreateSpawnAgentToolOptions {
  readonly subagentRegistry: SpawnAgentRegistrySource;
  readonly providerRegistry: ProviderRegistry;
  readonly catalog?: ModelCatalog;
  readonly parentToolRegistry: ToolRegistry;
  readonly defaultParentModelTarget: string;
  readonly env?: ExecutionEnvironment;
  readonly stateEnv?: ExecutionEnvironment;
  readonly extensions?: ExtensionRegistry;
  readonly hookRunner?: HookRunner;
  readonly memoryManager?: MemoryManager;
  readonly executionMode?: SubagentExecutionMode;
  readonly maxDepth?: number;
  readonly toolFilterOverrides?: Omit<
    ToolFilterPolicy,
    'sourceTier' | 'tools' | 'disallowedTools' | 'depth' | 'maxDepth' | 'executionMode'
  >;
}

function buildSpawnToolDescription(registry: SpawnAgentRegistrySource): string {
  const agents = registry.list();
  const catalogLines =
    agents.length > 0
      ? agents.map((a) => `- \`${a.agentType}\` (${a.sourceTier}): ${a.whenToUse}`).join('\n')
      : '- (no sub-agents currently registered)';

  return [
    'Spawn an isolated specialist sub-agent to handle a self-contained subtask in a fresh context window.',
    'Safe to call multiple times in the same turn — independent calls execute concurrently in parallel.',
    '',
    'Registered sub-agent types:',
    catalogLines,
  ].join('\n');
}

export function formatSubagentToolResponse(params: {
  readonly agentType: string;
  readonly subagentId: string;
  readonly status: string;
  readonly turnsUsed: number;
  readonly finalResponse: string;
}): string {
  const header = `[Subagent ${params.agentType} (${params.subagentId}) | status=${params.status} | turns=${params.turnsUsed}]`;
  const body = params.finalResponse.trim() || '(no output returned)';
  return `${header}\n${body}`;
}

export function createSpawnAgentTool(
  options: CreateSpawnAgentToolOptions,
): AgentTool<SpawnAgentToolInput> {
  return {
    name: SPAWN_AGENT_TOOL_NAME,
    get description(): string {
      return buildSpawnToolDescription(options.subagentRegistry);
    },
    isReadOnly: true,
    isConcurrencySafe: () => true,
    inputSchema: {
      type: 'object',
      properties: {
        agent_type: {
          type: 'string',
          description: 'Registered sub-agent type to spawn (e.g. "explore", "plan", "verifier", "general-purpose").',
        },
        description: {
          type: 'string',
          description: 'Short 3-8 word label describing the delegated task.',
        },
        prompt: {
          type: 'string',
          description: 'Complete self-contained instructions for the isolated sub-agent.',
        },
        model: {
          type: 'string',
          description: 'Optional model target override for this sub-agent worker.',
        },
        reasoning_effort: {
          type: 'string',
          enum: ['none', 'low', 'medium', 'high', 'auto'],
          description: 'Optional reasoning effort override for this sub-agent worker.',
        },
        max_turns: {
          type: 'integer',
          minimum: 1,
          description: 'Optional turn limit override for this sub-agent worker.',
        },
      },
      required: ['agent_type', 'description', 'prompt'],
      additionalProperties: false,
    },
    async execute(input, context): Promise<ToolExecutionResult> {
      const agent = options.subagentRegistry.get(input.agent_type);
      if (!agent) {
        const available = options.subagentRegistry
          .list()
          .map((a) => a.agentType)
          .join(', ');
        return {
          content: `Unknown sub-agent type "${input.agent_type}". Available types: ${available || 'none'}.`,
          isError: true,
        };
      }

      const currentDepth =
        typeof context.metadata?.subagentDepth === 'number'
          ? context.metadata.subagentDepth
          : 0;
      const parentModelTarget =
        typeof context.metadata?.modelTarget === 'string'
          ? context.metadata.modelTarget
          : options.defaultParentModelTarget;

      const emitEvent = context.emitEvent
        ? (event: LoopEvent) => context.emitEvent?.(event)
        : undefined;

      const runResult = await runSubagent({
        agent,
        description: input.description,
        taskPrompt: input.prompt,
        parentToolCallId: context.toolUseId,
        parentModelTarget,
        parentSessionId: context.sessionId,
        depth: currentDepth + 1,
        maxDepth: options.maxDepth ?? 0,
        executionMode: options.executionMode ?? 'interactive',
        modelOverride: input.model,
        reasoningEffortOverride: input.reasoning_effort,
        maxTurnsOverride: input.max_turns,
        providerRegistry: options.providerRegistry,
        catalog: options.catalog,
        parentToolRegistry: options.parentToolRegistry,
        env: context.env ?? options.env!,
        stateEnv: context.stateEnv ?? options.stateEnv,
        extensions: options.extensions,
        hookRunner: options.hookRunner,
        memoryManager: options.memoryManager,
        toolFilterOverrides: options.toolFilterOverrides,
        onEvent: emitEvent,
        signal: context.signal,
      });

      const isError = runResult.status === 'error' || runResult.status === 'aborted';
      return {
        content: formatSubagentToolResponse({
          agentType: runResult.agentType,
          subagentId: runResult.subagentId,
          status: runResult.status,
          turnsUsed: runResult.turnsUsed,
          finalResponse: runResult.finalResponse,
        }),
        isError,
        data: runResult,
        metadata: {
          subagentId: runResult.subagentId,
          agentType: runResult.agentType,
          modelTarget: runResult.modelTarget,
          status: runResult.status,
          turnsUsed: runResult.turnsUsed,
          durationMs: runResult.durationMs,
        },
      };
    },
  };
}
