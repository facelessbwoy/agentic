/**
 * Registry storing executable `AgentTool` definitions and projecting clean,
 * serializable `ToolDefinition` schemas for LLM providers.
 */

import {
  toToolDefinition,
  type AgentTool,
  type ToolDefinition,
} from '../types/tools.js';

export type AnyAgentTool = AgentTool<any, any>;

export interface ToolFilter {
  readonly names?: readonly string[];
  readonly excludeNames?: readonly string[];
  readonly readOnlyOnly?: boolean;
  readonly predicate?: (tool: AnyAgentTool) => boolean;
}

export class ToolRegistry {
  private readonly tools = new Map<string, AnyAgentTool>();

  public constructor(initialTools: readonly AnyAgentTool[] = []) {
    for (const tool of initialTools) {
      this.register(tool);
    }
  }

  public register(tool: AnyAgentTool): this {
    if (!tool.name || tool.name.trim().length === 0) {
      throw new Error('Cannot register a tool with an empty name.');
    }
    this.tools.set(tool.name, tool);
    return this;
  }

  public unregister(name: string): boolean {
    return this.tools.delete(name);
  }

  public has(name: string): boolean {
    return this.tools.has(name);
  }

  public get(name: string): AnyAgentTool | undefined {
    return this.tools.get(name);
  }

  public list(): AnyAgentTool[] {
    return Array.from(this.tools.values());
  }

  public listSchemas(): ToolDefinition[] {
    return this.list().map((tool) =>
      toToolDefinition(tool as AgentTool<Record<string, unknown>, unknown>),
    );
  }

  public filter(criteria: ToolFilter): ToolRegistry {
    const allowed = criteria.names ? new Set(criteria.names) : undefined;
    const excluded = criteria.excludeNames ? new Set(criteria.excludeNames) : undefined;
    const filtered = new ToolRegistry();

    for (const tool of this.tools.values()) {
      if (allowed && !allowed.has(tool.name)) continue;
      if (excluded && excluded.has(tool.name)) continue;
      if (criteria.readOnlyOnly && !tool.isReadOnly) continue;
      if (criteria.predicate && !criteria.predicate(tool)) continue;
      filtered.register(tool);
    }

    return filtered;
  }

  public get size(): number {
    return this.tools.size;
  }
}
