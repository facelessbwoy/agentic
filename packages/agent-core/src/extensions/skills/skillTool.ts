/**
 * Built-in `skill` AgentTool implementing progressive skill disclosure:
 * the system prompt only exposes each skill's name and description; calling
 * `skill({ name, arguments })` loads the full rendered instructions and
 * `allowedTools` metadata on demand.
 */

import type { SkillDefinition } from '../../types/skills.js';
import type { AgentTool, JsonSchemaObject, ToolExecutionResult } from '../../types/tools.js';
import { substituteSkillArguments } from './parser.js';

export const SKILL_TOOL_NAME = 'skill' as const;

export interface SkillLookup {
  getSkill(name: string): SkillDefinition | undefined;
  listSkills(): readonly SkillDefinition[];
}

export interface SkillToolInput extends Record<string, unknown> {
  readonly name: string;
  readonly arguments?: string;
}

export interface SkillToolOutput {
  readonly name: string;
  readonly description: string;
  readonly renderedPrompt: string;
  readonly allowedTools?: readonly string[];
  readonly tags?: readonly string[];
  readonly source?: string;
}

export const skillToolSchema: JsonSchemaObject = {
  type: 'object',
  properties: {
    name: {
      type: 'string',
      minLength: 1,
      description: 'Registered skill name or trigger to load.',
    },
    arguments: {
      type: 'string',
      description: 'Optional argument string substituted into $ARGUMENTS and $1, $2 placeholders.',
    },
  },
  required: ['name'],
  additionalProperties: false,
};

export function createSkillTool(lookup: SkillLookup): AgentTool<SkillToolInput, SkillToolOutput> {
  return {
    name: SKILL_TOOL_NAME,
    description:
      'Load the full instructions for a registered skill on demand. Call this tool when a task matches a skill listed in Available Skills.',
    inputSchema: skillToolSchema,
    isReadOnly: true,
    isConcurrencySafe: () => true,

    async execute(input): Promise<ToolExecutionResult<SkillToolOutput>> {
      const requested = input.name.trim();
      const skill =
        lookup.getSkill(requested) ??
        lookup.getSkill(requested.toLowerCase());

      if (!skill) {
        const available = lookup
          .listSkills()
          .map((s) => s.frontmatter.name)
          .sort((a, b) => a.localeCompare(b));
        const hint =
          available.length > 0
            ? ` Available skills: ${available.join(', ')}.`
            : ' No skills are currently registered.';
        return {
          content: `Unknown skill "${requested}".${hint}`,
          isError: true,
        };
      }

      const renderedPrompt = substituteSkillArguments(
        skill.promptTemplate,
        input.arguments,
        skill.frontmatter.arguments,
      );

      const headerLines: string[] = [
        `# Skill: ${skill.frontmatter.name}`,
        skill.frontmatter.description,
      ];

      if (skill.frontmatter.allowedTools && skill.frontmatter.allowedTools.length > 0) {
        headerLines.push(`Allowed tools: ${skill.frontmatter.allowedTools.join(', ')}`);
      }
      if (skill.frontmatter.tags && skill.frontmatter.tags.length > 0) {
        headerLines.push(`Tags: ${skill.frontmatter.tags.join(', ')}`);
      }

      const content = `${headerLines.join('\n')}\n\n${renderedPrompt}`;

      return {
        content,
        data: {
          name: skill.frontmatter.name,
          description: skill.frontmatter.description,
          renderedPrompt,
          allowedTools: skill.frontmatter.allowedTools,
          tags: skill.frontmatter.tags,
          source: skill.source,
        },
        metadata: {
          skillName: skill.frontmatter.name,
          allowedTools: skill.frontmatter.allowedTools,
          source: skill.source,
        },
      };
    },
  };
}
