/**
 * Phase 6A: Coordinator & Multi-Agent Delegation module.
 *
 * Exports `SubagentRegistry` unifying:
 * - Tier 1 built-in agents (`general-purpose`, `explore`, `plan`, `verifier`)
 * - Tier 2 workspace agents (`.agent/agents/*.md` via `ExecutionEnvironment`)
 * - Tier 3 plugin-bundled agents (`PluginManifest.agents`)
 * - Programmatic API registration (`registerAgent(def)`)
 */

export * from './types.js';
export * from './builtInAgents.js';
export * from './loader.js';
export * from './toolFilter.js';
export * from './runSubagent.js';
export * from './coordinatorMode.js';
export * from './spawnTool.js';

import type { PluginManifest } from '../types/skills.js';
import type { ExecutionEnvironment } from '../types/tools.js';
import { getBuiltInAgents } from './builtInAgents.js';
import {
  DEFAULT_AGENTS_DIR,
  extractPluginAgents,
  loadAgentsFromEnvironment,
  type LoadAgentsResult,
} from './loader.js';
import type { AgentDefinition } from './types.js';

export interface SubagentRegistryOptions {
  /** Include Tier 1 built-in agents on construction (default: true). */
  readonly includeBuiltIns?: boolean;
  readonly initialAgents?: readonly AgentDefinition[];
}

export class SubagentRegistry {
  private readonly agents = new Map<string, AgentDefinition>();

  public constructor(options: SubagentRegistryOptions = {}) {
    if (options.includeBuiltIns !== false) {
      for (const builtIn of getBuiltInAgents()) {
        this.agents.set(builtIn.agentType, builtIn);
      }
    }
    if (options.initialAgents) {
      for (const agent of options.initialAgents) {
        this.registerAgent(agent);
      }
    }
  }

  public registerAgent(definition: AgentDefinition): this {
    this.agents.set(definition.agentType, definition);
    return this;
  }

  public unregisterAgent(agentType: string): boolean {
    return this.agents.delete(agentType);
  }

  public get(agentType: string): AgentDefinition | undefined {
    return this.agents.get(agentType);
  }

  public has(agentType: string): boolean {
    return this.agents.has(agentType);
  }

  public list(): AgentDefinition[] {
    return Array.from(this.agents.values());
  }

  public async loadFromEnvironment(
    env: ExecutionEnvironment,
    agentsDir = DEFAULT_AGENTS_DIR,
  ): Promise<LoadAgentsResult> {
    const result = await loadAgentsFromEnvironment(env, agentsDir);
    for (const agent of result.agents) {
      this.registerAgent(agent);
    }
    return result;
  }

  public registerPluginAgents(manifest: PluginManifest): AgentDefinition[] {
    const loaded = extractPluginAgents(manifest);
    for (const agent of loaded) {
      this.registerAgent(agent);
    }
    return loaded;
  }
}
