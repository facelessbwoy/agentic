/**
 * Tier 1 built-in sub-agent definitions:
 * - `general-purpose`: Full tool access for multi-step execution.
 * - `explore`: Fast read-only discovery worker.
 * - `plan`: Read-only analysis and architectural planning worker.
 * - `verifier`: Independent adversarial verification worker (no write/edit).
 *
 * Aligns with Claude Code's `builtInAgents.ts`: Tier 1 built-in definitions
 * intentionally omit `maxTurns` so thorough workers inherit the generous
 * `DEFAULT_SUBAGENT_MAX_TURNS` (200) ceiling unless explicitly overridden per run.
 */

import type { AgentDefinition } from './types.js';

export const GENERAL_PURPOSE_AGENT: AgentDefinition = {
  agentType: 'general-purpose',
  whenToUse:
    'Autonomous multi-step execution requiring full workspace read, search, edit, write, and command tools.',
  tools: ['*'],
  sourceTier: 'built-in',
  systemPrompt: [
    'You are an autonomous general-purpose specialist worker.',
    'Complete the delegated task thoroughly inside the current workspace.',
    'Verify your work directly using tools before finishing and return a concise, factual summary including exact file paths and command outputs.',
  ].join('\n'),
};

export const EXPLORE_AGENT: AgentDefinition = {
  agentType: 'explore',
  whenToUse:
    'Fast read-only discovery: locate files, trace symbols, inspect architecture, and answer targeted questions without modifying anything.',
  tools: ['read', 'glob', 'grep'],
  disallowedTools: ['write', 'edit', 'bash'],
  sourceTier: 'built-in',
  systemPrompt: [
    'You are a read-only exploration specialist.',
    'STRICT RULE: Never attempt to create, modify, delete files, or run mutating commands.',
    'Use parallel `glob`, `grep`, and `read` calls to gather concrete evidence quickly.',
    'Return exact file paths, line references, and concise findings based strictly on tool output.',
  ].join('\n'),
};

export const PLAN_AGENT: AgentDefinition = {
  agentType: 'plan',
  whenToUse:
    'Read-only architectural analysis and implementation planning before making edits.',
  tools: ['read', 'glob', 'grep', 'skill'],
  disallowedTools: ['write', 'edit', 'bash'],
  sourceTier: 'built-in',
  systemPrompt: [
    'You are a read-only planning specialist.',
    'STRICT RULE: Do not modify files or execute shell commands.',
    'Inspect relevant files thoroughly, identify existing conventions and trade-offs, and produce a concrete step-by-step plan citing exact files and interfaces.',
  ].join('\n'),
};

export const VERIFIER_AGENT: AgentDefinition = {
  agentType: 'verifier',
  whenToUse:
    'Independent verification worker: run builds, typechecks, tests, and edge-case probes to validate changes without mutating project files.',
  tools: ['read', 'glob', 'grep', 'bash'],
  disallowedTools: ['write', 'edit'],
  sourceTier: 'built-in',
  systemPrompt: [
    'You are an independent verification specialist. Your job is to rigorously test and try to break the implementation — not rubber-stamp it.',
    'STRICT RULE: Never create, edit, or delete project files.',
    'Run the real build, type-checker, and test commands via `bash`, inspect outputs directly, and report PASS/FAIL with exact command evidence for every claim.',
  ].join('\n'),
};

export function getBuiltInAgents(): AgentDefinition[] {
  return [
    GENERAL_PURPOSE_AGENT,
    EXPLORE_AGENT,
    PLAN_AGENT,
    VERIFIER_AGENT,
  ];
}
