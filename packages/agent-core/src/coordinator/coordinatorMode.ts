/**
 * Coordinator mode system prompt section and worker capability context helpers,
 * adapted from `src/coordinator/coordinatorMode.ts` for general-purpose
 * autonomous agents running in web/worker/sandbox runtimes.
 */

import type { PromptSection } from '../prompts/defaults.js';
import type { AgentDefinition } from './types.js';
import { SPAWN_AGENT_TOOL_NAME } from './toolFilter.js';

export const COORDINATOR_SECTION_ID = 'coordinator_mode';

export interface CoordinatorPromptOptions {
  readonly availableAgents?: readonly AgentDefinition[];
  readonly maxDepth?: number;
  readonly mcpServerNames?: readonly string[];
}

export function formatWorkerCapabilitiesContext(
  agents: readonly AgentDefinition[],
  mcpServerNames: readonly string[] = [],
): string {
  const lines: string[] = ['Available sub-agent specialists:'];
  for (const agent of agents) {
    const toolSummary = agent.tools.join(', ');
    lines.push(
      `- \`${agent.agentType}\` (tier=${agent.sourceTier}, tools=[${toolSummary}]): ${agent.whenToUse}`,
    );
  }
  if (mcpServerNames.length > 0) {
    lines.push('');
    lines.push(`Connected MCP servers available to workers: ${mcpServerNames.join(', ')}`);
  }
  return lines.join('\n');
}

export function createCoordinatorPromptSection(
  options: CoordinatorPromptOptions = {},
): PromptSection {
  const agentList =
    options.availableAgents && options.availableAgents.length > 0
      ? `\n\n${formatWorkerCapabilitiesContext(options.availableAgents, options.mcpServerNames)}`
      : options.mcpServerNames && options.mcpServerNames.length > 0
        ? `\n\nConnected MCP servers available to workers: ${options.mcpServerNames.join(', ')}`
        : '';

  const depthNote =
    options.maxDepth && options.maxDepth > 0
      ? `Recursive delegation is capped at depth ${options.maxDepth}.`
      : 'Sub-agents run flat (one delegation level) to prevent runaway spawning.';

  const content = [
    '# Coordinator Mode',
    '',
    `You can decompose complex multi-part tasks and delegate isolated subtasks using \`${SPAWN_AGENT_TOOL_NAME}\`.`,
    '',
    '## Delegation Principles',
    '- **Parallelize independent work:** When multiple read-only discovery, analysis, or independent subtasks have no ordering dependency, emit multiple `spawn_agent` tool calls in the same turn so they execute concurrently.',
    '- **Scope tasks crisply:** Give each worker a self-contained objective, exact paths or constraints, and the expected output format. Sub-agents start with a fresh isolated context and do not see your conversation history.',
    '- **Match specialist to task:** Use `explore` for fast read-only discovery, `plan` for architectural design, `general-purpose` for multi-step execution, and `verifier` for independent build/test validation.',
    '- **Verify independently:** After significant edits, spawn `verifier` to execute checks without mutating project files.',
    '- **Synthesize directly:** Wait for worker results before responding. Never fabricate or predict sub-agent outputs, and never spawn one worker just to check on another.',
    `- **Bounded depth:** ${depthNote}`,
    agentList,
  ]
    .filter((line, idx, arr) => !(line === '' && arr[idx - 1] === ''))
    .join('\n')
    .trim();

  return {
    id: COORDINATOR_SECTION_ID,
    title: 'Coordinator Mode',
    cacheable: false,
    order: 45,
    content,
  };
}
