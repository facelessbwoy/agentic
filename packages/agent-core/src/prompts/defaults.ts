/**
 * Domain-agnostic default system prompt sections for an autonomous
 * general-purpose agent operating in web, worker, or sandbox runtimes.
 */

export interface PromptSection {
  readonly id: string;
  readonly title?: string;
  readonly content: string;
  /**
   * Stable sections (`cacheable: true`) are always emitted before dynamic
   * sections (`cacheable: false`) so provider prompt caches maximize prefix hits.
   */
  readonly cacheable: boolean;
  /** Optional ascending sort priority within its cacheability tier (default: 100). */
  readonly order?: number;
}

export const SYSTEM_PROMPT_DYNAMIC_BOUNDARY = '__SYSTEM_PROMPT_DYNAMIC_BOUNDARY__' as const;

export function createDefaultStaticSections(): PromptSection[] {
  return [
    {
      id: 'identity',
      title: 'Role',
      cacheable: true,
      order: 10,
      content: [
        'You are an autonomous, general-purpose agent capable of research, analysis, operations, document work, and software engineering.',
        'Complete the user request accurately and thoroughly using the tools available in your current runtime environment.',
      ].join('\n'),
    },
    {
      id: 'execution_principles',
      title: 'Execution Principles',
      cacheable: true,
      order: 20,
      content: [
        '- Plan briefly before taking multi-step actions, and adapt when tool outputs reveal new facts.',
        '- Prefer deterministic, verifiable actions over assumptions. Inspect sources and verify outcomes before concluding.',
        '- Complete the requested scope cleanly without unnecessary detours or unrequested changes.',
        '- When a task involves external state or irreversible actions, confirm scope carefully and fail closed on ambiguity.',
      ].join('\n'),
    },
    {
      id: 'tool_use_guidelines',
      title: 'Tool Use Guidelines',
      cacheable: true,
      order: 30,
      content: [
        '- Invoke specialized tools directly when available rather than improvising shell workarounds.',
        '- Issue independent read-only tool calls in parallel when efficient; wait for mutating operations to complete before depending on their outputs.',
        '- Tool responses appear in dedicated tool role messages. If a tool reports `[TOOL_ERROR: ...]`, read the diagnostic, adjust your inputs or approach, and retry thoughtfully.',
        '- When a tool output is truncated and saved to a path, inspect only the relevant slice with `read` using `offset` and `limit`.',
      ].join('\n'),
    },
    {
      id: 'skills_disclosure_guidance',
      title: 'Skills & Progressive Loading',
      cacheable: true,
      order: 40,
      content: [
        '- Available skills are listed by name and description only in the dynamic context.',
        '- When a task matches a listed skill, invoke the `skill` tool with its name (and any arguments) to load the full instructions before proceeding.',
      ].join('\n'),
    },
    {
      id: 'reporting',
      title: 'Reporting',
      cacheable: true,
      order: 50,
      content: [
        '- Lead with clear, direct answers backed by evidence from tool results.',
        '- State blockers, missing inputs, or unverified assumptions plainly—never fabricate completed actions.',
        '- Keep final summaries concise and structured for the caller.',
      ].join('\n'),
    },
  ];
}

export interface RuntimeEnvironmentMeta {
  readonly runtime?: string;
  readonly cwd?: string;
  readonly currentDate?: string;
  readonly timezone?: string;
  readonly extras?: Readonly<Record<string, string>>;
}

export function formatRuntimeContextSection(meta: RuntimeEnvironmentMeta): PromptSection {
  const isoDate = (meta.currentDate ?? new Date().toISOString()).slice(0, 10);
  const lines: string[] = [];
  if (meta.runtime) lines.push(`- Runtime: ${meta.runtime}`);
  if (meta.cwd) lines.push(`- Working directory: ${meta.cwd}`);
  lines.push(`- Today's date is ${isoDate}.`);
  lines.push('- For exact live wall-clock time, run `date` via the `bash` tool when explicitly asked.');
  if (meta.timezone) lines.push(`- Timezone: ${meta.timezone}`);
  if (meta.extras) {
    for (const [k, v] of Object.entries(meta.extras)) {
      lines.push(`- ${k}: ${v}`);
    }
  }

  return {
    id: 'runtime_environment',
    title: 'Environment',
    cacheable: false,
    order: 10,
    content: lines.join('\n'),
  };
}

export function formatWorkspaceInstructionsSection(instructions: string, source = '.agent/AGENTS.md'): PromptSection {
  return {
    id: 'workspace_instructions',
    title: `Workspace Instructions (${source})`,
    cacheable: false,
    order: 20,
    content: instructions.trim(),
  };
}

export interface SkillCatalogEntry {
  readonly name: string;
  readonly description: string;
  readonly tags?: readonly string[];
}

export function formatSkillsCatalogSection(skills: readonly SkillCatalogEntry[]): PromptSection {
  const lines = skills.map((s) => {
    const tagSuffix = s.tags && s.tags.length > 0 ? ` [${s.tags.join(', ')}]` : '';
    return `- \`${s.name}\`${tagSuffix}: ${s.description}`;
  });
  return {
    id: 'available_skills',
    title: 'Available Skills',
    cacheable: false,
    order: 30,
    content: [
      'The following skills are registered. Call the `skill` tool to load full instructions on demand:',
      ...lines,
    ].join('\n'),
  };
}
