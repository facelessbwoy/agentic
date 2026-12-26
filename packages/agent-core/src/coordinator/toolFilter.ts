/**
 * Exact 4-layer `filterToolsForAgent()` defense-in-depth pipeline inspired by
 * `src/tools/AgentTool/agentToolUtils.ts` and `src/constants/tools.ts`:
 *
 *   Layer 1: Global meta-tool blocklist (`ALL_AGENT_DISALLOWED_TOOLS`)
 *            Strips `spawn_agent` unless bounded recursion (`depth < maxDepth`)
 *            is explicitly configured, plus parent-only orchestration tools.
 *   Layer 2: Custom / external agent guardrail (`CUSTOM_AGENT_DISALLOWED_TOOLS`)
 *            Applies stricter baseline restrictions to Tier 2 (`workspace`),
 *            Tier 3 (`plugin`), and untrusted `api` agents vs. Tier 1 built-ins.
 *   Layer 3: Execution mode filter (`interactive` vs. `background`)
 *            Headless/background workers strip interactive-only tools.
 *   Layer 4: Per-agent `tools` allowlist & `disallowedTools` denylist
 *            Resolves `['*']` vs. explicit names and subtracts `disallowedTools`.
 */

import { ToolRegistry } from '../tools/registry.js';
import type { ToolFilterPolicy, ToolFilterResult } from './types.js';

export const SPAWN_AGENT_TOOL_NAME = 'spawn_agent';

/**
 * Layer 1 global blocklist applied to every sub-agent (unless recursive
 * `spawn_agent` is explicitly permitted via `depth < maxDepth`).
 */
export const ALL_AGENT_DISALLOWED_TOOLS: ReadonlySet<string> = new Set([
  SPAWN_AGENT_TOOL_NAME,
  'enter_plan_mode',
  'exit_plan_mode',
  'ask_user',
  'task_stop',
  'task_output',
  'workflow',
]);

/**
 * Layer 2 guardrail applied to non-built-in tiers (`workspace`, `plugin`, `api`)
 * on top of Layer 1. Prevents untrusted definitions from invoking interactive
 * escalation, cron scheduling, or team-control tools.
 */
export const CUSTOM_AGENT_DISALLOWED_TOOLS: ReadonlySet<string> = new Set([
  'schedule_cron',
  'team_create',
  'team_delete',
  'send_message',
]);

/**
 * Layer 3 baseline tools permitted for headless / background workers.
 * MCP tools (`mcp__*`) are allowed in background mode automatically.
 */
export const BACKGROUND_ALLOWED_TOOLS: ReadonlySet<string> = new Set([
  'read',
  'glob',
  'grep',
  'write',
  'edit',
  'bash',
  'skill',
  'web_fetch',
  'web_search',
  'getTime',
]);

export function filterToolsForAgent(
  parentRegistry: ToolRegistry,
  policy: ToolFilterPolicy,
): ToolFilterResult {
  const isBuiltIn = policy.sourceTier === 'built-in';
  const executionMode = policy.executionMode ?? 'interactive';
  const depth = policy.depth ?? 1;
  const maxDepth = policy.maxDepth ?? 0;
  const allowRecursiveSpawn = depth < maxDepth;

  const globalBlocklist = new Set([
    ...ALL_AGENT_DISALLOWED_TOOLS,
    ...(policy.extraGlobalDisallowed ?? []),
  ]);
  if (allowRecursiveSpawn && !policy.extraGlobalDisallowed?.includes(SPAWN_AGENT_TOOL_NAME)) {
    globalBlocklist.delete(SPAWN_AGENT_TOOL_NAME);
  }

  const customBlocklist = new Set([
    ...CUSTOM_AGENT_DISALLOWED_TOOLS,
    ...(policy.extraCustomDisallowed ?? []),
  ]);

  const backgroundAllowlist = policy.backgroundAllowedTools
    ? new Set(policy.backgroundAllowedTools)
    : BACKGROUND_ALLOWED_TOOLS;

  const blockedByLayer1: string[] = [];
  const blockedByLayer2: string[] = [];
  const blockedByLayer3: string[] = [];
  const blockedByLayer4: string[] = [];
  const unknownRequested: string[] = [];

  const survivingLayer1To3: string[] = [];
  const allTools = parentRegistry.list();

  for (const tool of allTools) {
    const name = tool.name;

    // Layer 1: Global meta-tool blocklist
    if (globalBlocklist.has(name)) {
      blockedByLayer1.push(name);
      continue;
    }

    // Layer 2: Non-built-in guardrail
    if (!isBuiltIn && customBlocklist.has(name)) {
      blockedByLayer2.push(name);
      continue;
    }

    // Layer 3: Execution mode filter (background strips interactive-only tools)
    if (
      executionMode === 'background' &&
      !name.startsWith('mcp__') &&
      !backgroundAllowlist.has(name)
    ) {
      blockedByLayer3.push(name);
      continue;
    }

    survivingLayer1To3.push(name);
  }

  // Layer 4: Per-agent allowlist & denylist intersection
  const requestedAllowlist = policy.tools;
  const hasWildcard =
    !requestedAllowlist ||
    requestedAllowlist.length === 0 ||
    (requestedAllowlist.length === 1 && requestedAllowlist[0] === '*');

  const denylist = new Set(policy.disallowedTools ?? []);
  const survivingSet = new Set(survivingLayer1To3);
  const allowedSet = new Set<string>();

  if (hasWildcard) {
    for (const name of survivingLayer1To3) {
      if (denylist.has(name)) {
        blockedByLayer4.push(name);
      } else {
        allowedSet.add(name);
      }
    }
  } else {
    const requestedSet = new Set(requestedAllowlist);
    for (const reqName of requestedAllowlist) {
      if (reqName === '*') {
        for (const name of survivingLayer1To3) {
          if (denylist.has(name)) {
            if (!blockedByLayer4.includes(name)) blockedByLayer4.push(name);
          } else {
            allowedSet.add(name);
          }
        }
        continue;
      }

      if (!parentRegistry.has(reqName)) {
        unknownRequested.push(reqName);
        continue;
      }

      if (!survivingSet.has(reqName)) {
        // Already blocked by Layers 1-3; do not double-count in Layer 4.
        continue;
      }

      if (denylist.has(reqName)) {
        if (!blockedByLayer4.includes(reqName)) blockedByLayer4.push(reqName);
        continue;
      }

      allowedSet.add(reqName);
    }

    // Track surviving tools excluded because they weren't in the explicit allowlist.
    for (const name of survivingLayer1To3) {
      if (!requestedSet.has(name) && !requestedSet.has('*') && !blockedByLayer4.includes(name)) {
        blockedByLayer4.push(name);
      }
    }
  }

  const scopedRegistry = new ToolRegistry();
  const allowed: string[] = [];
  for (const name of survivingLayer1To3) {
    if (!allowedSet.has(name)) continue;
    const tool = parentRegistry.get(name);
    if (tool) {
      scopedRegistry.register(tool);
      allowed.push(name);
    }
  }

  return {
    registry: scopedRegistry,
    allowed,
    blockedByLayer1,
    blockedByLayer2,
    blockedByLayer3,
    blockedByLayer4,
    unknownRequested,
  };
}
