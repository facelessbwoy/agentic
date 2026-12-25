/**
 * Autonomous marketplace tools registered in the agent loop:
 * - `find_skills`: Read-only search across `product`, `claude`, and `openai` marketplaces
 * - `install_skill`: Installs a skill package to `.agent/skills/<name>/` and hot-registers it
 */

import type { AgentTool, JsonSchemaObject, ToolExecutionResult } from '../../types/tools.js';
import type { ExtensionRegistry } from '../index.js';
import {
  installSkillFromMarketplace,
  type MarketplaceSkillSummary,
  type SkillMarketplaceRegistry,
  type SkillMarketplaceSourceId,
} from './marketplace.js';

export const FIND_SKILLS_TOOL_NAME = 'find_skills' as const;
export const INSTALL_SKILL_TOOL_NAME = 'install_skill' as const;

export interface FindSkillsInput extends Record<string, unknown> {
  readonly query?: string;
  readonly source?: 'all' | SkillMarketplaceSourceId;
  readonly limit?: number;
}

export interface FindSkillsOutput {
  readonly query: string;
  readonly source: 'all' | SkillMarketplaceSourceId;
  readonly skills: readonly MarketplaceSkillSummary[];
  readonly errors: readonly { readonly source: SkillMarketplaceSourceId; readonly error: string }[];
}

export interface InstallSkillInput extends Record<string, unknown> {
  readonly skillId: string;
  readonly source: SkillMarketplaceSourceId;
}

export interface InstallSkillOutput {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly source: SkillMarketplaceSourceId;
  readonly baseDir: string;
  readonly filesWritten: readonly string[];
}

export const findSkillsSchema: JsonSchemaObject = {
  type: 'object',
  properties: {
    query: {
      type: 'string',
      description: 'Search keywords for the skill capability you need (leave empty to browse featured skills).',
    },
    source: {
      type: 'string',
      enum: ['all', 'product', 'claude', 'openai'],
      description: 'Marketplace source to search (default: "all").',
    },
    limit: {
      type: 'integer',
      minimum: 1,
      maximum: 30,
      description: 'Maximum results per marketplace source (default: 10).',
    },
  },
  additionalProperties: false,
};

export const installSkillSchema: JsonSchemaObject = {
  type: 'object',
  properties: {
    skillId: {
      type: 'string',
      minLength: 1,
      description: 'Exact skill ID returned by find_skills.',
    },
    source: {
      type: 'string',
      enum: ['product', 'claude', 'openai'],
      description: 'Marketplace source containing the skill.',
    },
  },
  required: ['skillId', 'source'],
  additionalProperties: false,
};

function getInstalledSkillNames(extensions: ExtensionRegistry): Set<string> {
  const names = new Set<string>();
  for (const s of extensions.listSkills()) {
    names.add(s.id.toLowerCase());
    names.add(s.trigger.toLowerCase());
    names.add(s.frontmatter.name.toLowerCase());
  }
  return names;
}

export function createFindSkillsTool(
  marketplace: SkillMarketplaceRegistry,
  extensions: ExtensionRegistry,
): AgentTool<FindSkillsInput, FindSkillsOutput> {
  return {
    name: FIND_SKILLS_TOOL_NAME,
    description:
      'Search skill marketplaces (`product`, `claude` from anthropics/skills, and `openai` from openai/skills) to discover SKILL.md packages before installing them with `install_skill`.',
    inputSchema: findSkillsSchema,
    isReadOnly: true,
    isConcurrencySafe: () => true,

    async execute(input, context): Promise<ToolExecutionResult<FindSkillsOutput>> {
      const query = typeof input.query === 'string' ? input.query.trim() : '';
      const source = input.source ?? 'all';
      const limit = typeof input.limit === 'number' ? Math.min(30, Math.max(1, input.limit)) : 10;

      const installedNames = getInstalledSkillNames(extensions);
      const { skills, errors } = await marketplace.search({
        query,
        source,
        limit,
        installedNames,
        signal: context.signal,
      });

      const lines: string[] = [];
      if (skills.length === 0) {
        lines.push(
          query
            ? `No marketplace skills matched "${query}" (source: ${source}).`
            : `No marketplace skills returned (source: ${source}).`,
        );
      } else {
        lines.push(`Found ${skills.length} skill(s) (source: ${source}):`);
        for (const s of skills) {
          const status = s.installed ? ' [installed]' : '';
          const args = s.argumentHint ? ` | args: ${s.argumentHint}` : '';
          lines.push(`- \`${s.id}\` (${s.source})${status}: ${s.description}${args}`);
        }
        lines.push('');
        lines.push('To install one, call `install_skill({ skillId, source })`, then invoke `skill({ name })`.');
      }

      if (errors.length > 0) {
        lines.push('');
        lines.push('Source warnings:');
        for (const err of errors) {
          lines.push(`- ${err.source}: ${err.error}`);
        }
      }

      return {
        content: lines.join('\n'),
        data: { query, source, skills, errors },
      };
    },
  };
}

export function createInstallSkillTool(
  marketplace: SkillMarketplaceRegistry,
  extensions: ExtensionRegistry,
): AgentTool<InstallSkillInput, InstallSkillOutput> {
  return {
    name: INSTALL_SKILL_TOOL_NAME,
    description:
      'Download and install a SKILL.md package from the `product`, `claude`, or `openai` marketplace into `.agent/skills/<skillId>/` and hot-register it immediately so the `skill` tool can load it on the next turn.',
    inputSchema: installSkillSchema,
    isReadOnly: false,

    async execute(input, context): Promise<ToolExecutionResult<InstallSkillOutput>> {
      const skillId = input.skillId.trim();
      const source = input.source;

      try {
        const installed = await installSkillFromMarketplace({
          marketplace,
          skillId,
          source,
          env: context.env,
          extensions,
          signal: context.signal,
        });

        return {
          content: [
            `Installed skill \`${installed.skill.frontmatter.name}\` from \`${installed.source}\`.`,
            `Base directory: ${installed.installDir}`,
            `Files written: ${installed.filesWritten.join(', ')}`,
            `It is now registered and ready to invoke with \`skill({ name: "${installed.skill.frontmatter.name}" })\`.`,
          ].join('\n'),
          data: {
            id: installed.skill.id,
            name: installed.skill.frontmatter.name,
            description: installed.skill.frontmatter.description,
            source: installed.source,
            baseDir: installed.installDir,
            filesWritten: installed.filesWritten,
          },
          metadata: {
            skillName: installed.skill.frontmatter.name,
            source: installed.source,
            baseDir: installed.installDir,
          },
        };
      } catch (err) {
        return {
          content: `Failed to install skill "${skillId}" from "${source}": ${err instanceof Error ? err.message : String(err)}`,
          isError: true,
        };
      }
    },
  };
}
