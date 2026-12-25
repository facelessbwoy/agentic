/**
 * Isolated child `queryLoop()` runner with live nested event bubbling.
 *
 * Security & isolation invariants:
 * - Starts every sub-agent in a fresh single-message context window (parent
 *   conversation history is never leaked into child workers).
 * - Applies the exact 4-layer `filterToolsForAgent()` pipeline before start.
 * - Supports per-agent `model` / `reasoningEffort` / `maxTurns` overrides so
 *   a flagship coordinator can delegate subtasks to faster/cheaper models.
 * - Preloads declared `agent.skills` via `ExtensionRegistry` when available.
 * - Bubbles `subagent_start`, `subagent_event`, and `subagent_complete` in real
 *   time to the parent stream emitter.
 */

import { randomUUID } from 'node:crypto';
import { queryLoop } from '../loop/queryLoop.js';
import { InMemoryExecutionEnvironment } from '../tools/environments/memory.js';
import { createTextMessage } from '../types/messages.js';
import { createInitialLoopState } from '../types/state.js';
import { filterToolsForAgent } from './toolFilter.js';
import type { SubagentRunOptions, SubagentRunResult, SubagentTerminalStatus } from './types.js';

/**
 * Matches Claude Code (`runAgent.ts` + `forkSubagent.ts`) generous sub-agent
 * safety ceiling instead of prematurely cutting off thorough specialist workers.
 * Precedence remains: `options.maxTurnsOverride ?? agent.maxTurns ?? DEFAULT_SUBAGENT_MAX_TURNS`.
 */
export const DEFAULT_SUBAGENT_MAX_TURNS = 200;
const OUTPUT_PREVIEW_MAX_CHARS = 500;

function formatOutputPreview(text: string): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  return clean.length > OUTPUT_PREVIEW_MAX_CHARS
    ? `${clean.slice(0, OUTPUT_PREVIEW_MAX_CHARS)}...`
    : clean;
}

function resolveChildModelTarget(
  rawOverride: string | undefined,
  parentModelTarget: string,
  options: SubagentRunOptions,
): string {
  const candidate = rawOverride?.trim();
  if (!candidate || candidate.toLowerCase() === 'inherit') {
    return parentModelTarget;
  }

  // If candidate already includes a registered provider prefix (e.g. "openai/gpt-4o-mini"),
  // use it directly. Otherwise preserve the parent's provider prefix so shorthand model IDs
  // (e.g. "fast-model" or "nvidia/nemotron-...") resolve seamlessly.
  const slashIdx = candidate.indexOf('/');
  if (slashIdx > 0) {
    const maybeProvider = candidate.slice(0, slashIdx);
    if (options.providerRegistry.has(maybeProvider)) {
      return candidate;
    }
  }

  const parentSlash = parentModelTarget.indexOf('/');
  if (parentSlash > 0) {
    const parentProvider = parentModelTarget.slice(0, parentSlash);
    return `${parentProvider}/${candidate}`;
  }

  return candidate;
}

function buildPreloadedSkillsSection(options: SubagentRunOptions): string {
  const requested = options.agent.skills;
  if (!requested || requested.length === 0 || !options.extensions) {
    return '';
  }

  const blocks: string[] = [];
  for (const name of requested) {
    const skill = options.extensions.getSkill(name);
    if (!skill) continue;
    blocks.push(
      `## Preloaded Skill: ${skill.frontmatter.name}\n\n${skill.promptTemplate}`,
    );
  }
  return blocks.join('\n\n');
}

export async function runSubagent(options: SubagentRunOptions): Promise<SubagentRunResult> {
  const startedAt = Date.now();
  const subagentId = options.subagentId ?? `sub_${randomUUID().slice(0, 8)}`;
  const depth = options.depth ?? 1;
  const maxDepth = options.maxDepth ?? 0;

  const modelTarget = resolveChildModelTarget(
    options.modelOverride ?? options.agent.model,
    options.parentModelTarget,
    options,
  );
  const reasoningEffort = options.reasoningEffortOverride ?? options.agent.reasoningEffort;
  const maxTurns =
    options.maxTurnsOverride ?? options.agent.maxTurns ?? DEFAULT_SUBAGENT_MAX_TURNS;

  const filtered = filterToolsForAgent(options.parentToolRegistry, {
    sourceTier: options.agent.sourceTier,
    executionMode: options.executionMode ?? 'interactive',
    depth,
    maxDepth,
    tools: options.agent.tools,
    disallowedTools: options.agent.disallowedTools,
    ...options.toolFilterOverrides,
  });

  const preloadedSkills = buildPreloadedSkillsSection(options);
  const systemPrompt = [options.agent.systemPrompt, preloadedSkills]
    .filter((s) => s.trim().length > 0)
    .join('\n\n');

  const childStateEnv =
    options.stateEnv ?? new InMemoryExecutionEnvironment({ cwd: `/subagent-state/${subagentId}` });

  // Isolated fresh context window: strictly the delegated task prompt only.
  const initialState = {
    ...createInitialLoopState(
      `${options.parentSessionId ?? 'session'}:${subagentId}`,
      {
        modelTarget,
        subagentId,
        parentToolCallId: options.parentToolCallId,
        agentType: options.agent.agentType,
        subagentDepth: depth,
      },
    ),
    messages: [createTextMessage('user', options.taskPrompt, { timestamp: startedAt })],
  };

  options.onEvent?.({
    type: 'subagent_start',
    subagentId,
    parentToolCallId: options.parentToolCallId,
    agentType: options.agent.agentType,
    description: options.description,
    modelTarget,
  });

  let status: SubagentTerminalStatus = 'error';
  let turnsUsed = 0;
  let finalResponse = '';
  let errorText: string | undefined;
  let usage = initialState.tokenUsage;

  try {
    const generator = queryLoop({
      initialState,
      modelTarget,
      systemPrompt,
      reasoningEffort,
      maxTurns,
      maxTotalTokens: options.maxTotalTokens,
      contextWindowOverride: options.contextWindowOverride,
      providerRegistry: options.providerRegistry,
      catalog: options.catalog,
      toolRegistry: filtered.registry,
      env: options.env,
      stateEnv: childStateEnv,
      hookRunner: options.hookRunner,
      memoryManager: options.memoryManager,
      now: options.now,
      signal: options.signal,
    });

    while (true) {
      const next = await generator.next();
      if (next.done) {
        const terminal = next.value;
        status = terminal.reason;
        turnsUsed = terminal.state.turnCount;
        usage = terminal.state.tokenUsage;
        finalResponse = terminal.finalText;
        errorText = terminal.error;
        break;
      }

      options.onEvent?.({
        type: 'subagent_event',
        subagentId,
        parentToolCallId: options.parentToolCallId,
        event: next.value,
      });
    }
  } catch (err) {
    status = options.signal?.aborted ? 'aborted' : 'error';
    errorText = err instanceof Error ? err.message : String(err);
  }

  const outputPreview = formatOutputPreview(finalResponse || errorText || '');
  options.onEvent?.({
    type: 'subagent_complete',
    subagentId,
    parentToolCallId: options.parentToolCallId,
    agentType: options.agent.agentType,
    status,
    turnsUsed,
    usage,
    outputPreview,
  });

  return {
    subagentId,
    parentToolCallId: options.parentToolCallId,
    agentType: options.agent.agentType,
    modelTarget,
    status,
    turnsUsed,
    durationMs: Date.now() - startedAt,
    usage,
    finalResponse: finalResponse || errorText || '',
    error: errorText,
  };
}
