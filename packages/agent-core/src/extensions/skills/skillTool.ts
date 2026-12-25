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
  readonly baseDir?: string;
}

export const skillToolSchema: JsonSchemaObject = {
  type: 'object',
  properties: {
    name: {
      type: 'string',
      minLength: 1,
      description: 'Exact name or trigger of an installed skill listed in <available_skills>.',
    },
    arguments: {
      type: 'string',
      description: 'Optional argument string substituted into $ARGUMENTS and $1, $2 placeholders.',
    },
  },
  required: ['name'],
  additionalProperties: false,
};

function escapeXmlAttr(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

export function buildSkillToolDescription(skills: readonly SkillDefinition[]): string {
  const header = [
    'Load the full instructions for an installed skill on demand.',
    'STRICT RULE: ONLY call this tool with an exact skill name listed inside <available_skills> below. NEVER invent, guess, or assume a skill name.',
    'If a task needs a skill not listed below, call `find_skills` to search the `product`, `claude`, and `openai` marketplaces, then call `install_skill` to install and hot-register it.',
  ];

  if (skills.length === 0) {
    return [
      ...header,
      '',
      '<available_skills>',
      '  (none installed yet — use find_skills and install_skill first)',
      '</available_skills>',
    ].join('\n');
  }

  const lines = skills.map((s) => {
    const parts: string[] = [
      `  <skill name="${escapeXmlAttr(s.frontmatter.name)}"`,
    ];
    if (s.source) {
      parts.push(` source="${escapeXmlAttr(s.source)}"`);
    }
    if (s.frontmatter.argumentHint) {
      parts.push(` argument_hint="${escapeXmlAttr(s.frontmatter.argumentHint)}"`);
    }
    parts.push(`>${escapeXmlAttr(s.frontmatter.description)}</skill>`);
    return parts.join('');
  });

  return [
    ...header,
    '',
    '<available_skills>',
    ...lines,
    '</available_skills>',
  ].join('\n');
}

export function createSkillTool(lookup: SkillLookup): AgentTool<SkillToolInput, SkillToolOutput> {
  return {
    name: SKILL_TOOL_NAME,
    description: () => buildSkillToolDescription(lookup.listSkills()),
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
            ? ` Valid installed skills: ${available.join(', ')}. To discover or install another skill, call \`find_skills\` and then \`install_skill\`.`
            : ' No skills are currently installed. Call `find_skills` to search the `product`, `claude`, and `openai` marketplaces, then call `install_skill` to install one.';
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

      if (skill.baseDir) {
        headerLines.push(`Base directory: ${skill.baseDir}`);
      }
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
          baseDir: skill.baseDir,
        },
        metadata: {
          skillName: skill.frontmatter.name,
          allowedTools: skill.frontmatter.allowedTools,
          source: skill.source,
          baseDir: skill.baseDir,
        },
      };
    },
  };
}
