/**
 * Tier 2 (`.agent/agents/*.md`) and Tier 3 (plugin-bundled) agent loaders.
 *
 * Strictly uses `ExecutionEnvironment` — zero direct `node:fs` imports — and
 * reuses Phase 3's YAML frontmatter parser (`extractFrontmatter`).
 */

import { extractFrontmatter } from '../extensions/skills/parser.js';
import type { ReasoningEffort } from '../types/providers.js';
import type { PluginManifest } from '../types/skills.js';
import type { ExecutionEnvironment } from '../types/tools.js';
import type { AgentDefinition, SubagentSourceTier } from './types.js';

export const DEFAULT_AGENTS_DIR = '.agent/agents';

const VALID_EFFORTS = new Set<ReasoningEffort>(['none', 'low', 'medium', 'high', 'auto']);

function toStringList(value: unknown): string[] | undefined {
  if (Array.isArray(value)) {
    const cleaned = value.map((item) => String(item).trim()).filter((s) => s.length > 0);
    return cleaned.length > 0 ? cleaned : undefined;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return undefined;
    const cleaned = trimmed
      .split(',')
      .map((s) => s.trim())
      .filter((s) => s.length > 0);
    return cleaned.length > 0 ? cleaned : undefined;
  }
  return undefined;
}

function toPositiveInt(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isInteger(value) && value > 0) {
    return value;
  }
  if (typeof value === 'string' && value.trim().length > 0) {
    const parsed = Number.parseInt(value.trim(), 10);
    if (Number.isInteger(parsed) && parsed > 0) {
      return parsed;
    }
  }
  return undefined;
}

function toReasoningEffort(value: unknown): ReasoningEffort | undefined {
  if (typeof value !== 'string') return undefined;
  const normalized = value.trim().toLowerCase() as ReasoningEffort;
  return VALID_EFFORTS.has(normalized) ? normalized : undefined;
}

function fileStem(filePath: string): string {
  const normalized = filePath.replace(/\\/g, '/');
  const base = normalized.slice(normalized.lastIndexOf('/') + 1);
  return base.replace(/\.md$/i, '').trim();
}

export interface ParseAgentMarkdownOptions {
  readonly sourceTier?: SubagentSourceTier;
  readonly source?: string;
  readonly fallbackName?: string;
  readonly plugin?: string;
}

/**
 * Parse a markdown sub-agent definition file containing YAML frontmatter
 * (`name`, `description`/`whenToUse`, `tools`, `disallowedTools`, `model`,
 * `reasoningEffort`/`effort`, `maxTurns`, `skills`) and a markdown prompt body.
 */
export function parseAgentMarkdown(
  markdown: string,
  options: ParseAgentMarkdownOptions = {},
): AgentDefinition {
  const { data, body } = extractFrontmatter(markdown);

  const rawName =
    typeof data.name === 'string' && data.name.trim().length > 0
      ? data.name.trim()
      : options.fallbackName ?? (options.source ? fileStem(options.source) : 'custom-agent');

  const rawWhenToUse =
    typeof data.whenToUse === 'string' && data.whenToUse.trim().length > 0
      ? data.whenToUse.trim()
      : typeof data.description === 'string' && data.description.trim().length > 0
        ? data.description.trim()
        : `Custom sub-agent "${rawName}".`;

  const tools = toStringList(data.tools) ?? ['*'];
  const disallowedTools = toStringList(data.disallowedTools ?? data['disallowed-tools']);
  const skills = toStringList(data.skills);
  const model =
    typeof data.model === 'string' &&
    data.model.trim().length > 0 &&
    data.model.trim().toLowerCase() !== 'inherit'
      ? data.model.trim()
      : undefined;
  const reasoningEffort = toReasoningEffort(data.reasoningEffort ?? data.effort);
  const maxTurns = toPositiveInt(data.maxTurns ?? data['max-turns']);

  return {
    agentType: rawName,
    whenToUse: rawWhenToUse,
    tools,
    disallowedTools,
    model,
    reasoningEffort,
    maxTurns,
    skills,
    systemPrompt: body.trim() || `You are specialist sub-agent "${rawName}".`,
    sourceTier: options.sourceTier ?? 'workspace',
    plugin: options.plugin,
    source: options.source,
  };
}

export interface LoadAgentsResult {
  readonly agents: readonly AgentDefinition[];
  readonly errors: readonly { readonly path: string; readonly error: string }[];
}

/**
 * Tier 2 workspace discovery: loads all `.agent/agents/*.md` definitions via
 * `ExecutionEnvironment` without touching `node:fs` directly.
 */
export async function loadAgentsFromEnvironment(
  env: ExecutionEnvironment,
  agentsDir = DEFAULT_AGENTS_DIR,
): Promise<LoadAgentsResult> {
  let entries;
  try {
    entries = await env.listFiles(agentsDir, true);
  } catch {
    return { agents: [], errors: [] };
  }

  const mdFiles = entries
    .filter((entry) => !entry.isDirectory && /\.md$/i.test(entry.name))
    .sort((a, b) => a.path.localeCompare(b.path));

  const agents: AgentDefinition[] = [];
  const errors: { path: string; error: string }[] = [];

  for (const file of mdFiles) {
    try {
      const content = await env.readFile(file.path, 'utf8');
      agents.push(
        parseAgentMarkdown(content, {
          sourceTier: 'workspace',
          source: file.path,
          fallbackName: fileStem(file.path),
        }),
      );
    } catch (err) {
      errors.push({
        path: file.path,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  return { agents, errors };
}

/**
 * Tier 3 plugin extraction: normalizes any `PluginManifest.agents` descriptors
 * into unified `AgentDefinition` entries tagged with `sourceTier: 'plugin'`.
 */
export function extractPluginAgents(manifest: PluginManifest): AgentDefinition[] {
  if (!manifest.agents || manifest.agents.length === 0) {
    return [];
  }

  return manifest.agents.map((raw) => ({
    agentType: raw.agentType,
    whenToUse: raw.whenToUse,
    tools: raw.tools ? [...raw.tools] : ['*'],
    disallowedTools: raw.disallowedTools ? [...raw.disallowedTools] : undefined,
    model: raw.model,
    reasoningEffort: raw.reasoningEffort,
    maxTurns: raw.maxTurns,
    skills: raw.skills ? [...raw.skills] : undefined,
    systemPrompt: raw.systemPrompt,
    sourceTier: 'plugin',
    plugin: manifest.id,
    source: `plugin:${manifest.id}`,
  }));
}
