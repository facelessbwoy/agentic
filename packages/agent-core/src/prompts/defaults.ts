/**
 * Domain-agnostic default system prompt sections for an autonomous
 * general-purpose agent operating in web, worker, or sandbox runtimes.
 */

import {
  formatTimestampInTimezone,
  getConfiguredDefaultTimezone,
  normalizeIanaTimezone,
} from '../utils/timezone.js';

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
      title: 'Skills & Marketplace System',
      cacheable: true,
      order: 40,
      content: [
        '- You have an active Skills & Multi-Marketplace system (`product`, `claude`, and `openai` marketplaces) powered by `skill`, `find_skills`, and `install_skill`.',
        '- NEVER invent, guess, or hallucinate skill names. Only call `skill` with a skill name explicitly listed inside the `skill` tool description `<available_skills>` or Available Skills section.',
        '- When a task could benefit from a skill that is not currently installed, call `find_skills` to search the marketplaces, then call `install_skill` to install and hot-register it before invoking `skill`.',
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

export interface PromptUserLocation {
  readonly city?: string;
  readonly region?: string;
  readonly country?: string;
  readonly countryCode?: string;
  readonly currency?: string;
  readonly timezone?: string;
}

export interface RuntimeEnvironmentMeta {
  readonly runtime?: string;
  readonly cwd?: string;
  readonly currentDate?: string;
  /** Optional epoch ms timestamp used to compute local date in `timezone`. */
  readonly nowMs?: number;
  /** User/runtime IANA timezone. `null` disables default timezone and falls back explicitly to UTC. */
  readonly timezone?: string | null;
  /** Optional per-user location (never set in group chats). */
  readonly userLocation?: PromptUserLocation;
  readonly extras?: Readonly<Record<string, string>>;
}

export function formatRuntimeContextSection(meta: RuntimeEnvironmentMeta): PromptSection {
  const explicitNoTz = meta.timezone === null;
  const locationTz = normalizeIanaTimezone(meta.userLocation?.timezone);
  const metaTz = normalizeIanaTimezone(meta.timezone ?? undefined);
  const resolvedTz = explicitNoTz
    ? locationTz
    : metaTz ?? locationTz ?? getConfiguredDefaultTimezone();

  const rawDate = meta.currentDate?.trim();
  const isDateOnlyString = Boolean(rawDate && /^\d{4}-\d{2}-\d{2}$/.test(rawDate));
  const parsedMs =
    typeof meta.nowMs === 'number' && Number.isFinite(meta.nowMs)
      ? meta.nowMs
      : rawDate && !isDateOnlyString && Number.isFinite(Date.parse(rawDate))
        ? Date.parse(rawDate)
        : Date.now();

  const isUtcFallback = !resolvedTz;
  const effectiveTz = resolvedTz ?? 'UTC';
  const formatted = formatTimestampInTimezone(parsedMs, effectiveTz);
  const isoDate = isDateOnlyString && rawDate ? rawDate : formatted.isoDate;
  const ddmmyy =
    isDateOnlyString && rawDate
      ? `${rawDate.slice(8, 10)}/${rawDate.slice(5, 7)}/${rawDate.slice(2, 4)}`
      : formatted.ddmmyy;

  const city = meta.userLocation?.city?.trim() || '';
  const region = meta.userLocation?.region?.trim() || '';
  const country = meta.userLocation?.country?.trim() || '';
  const hasFullLocation = Boolean(city && region && country);

  const lines: string[] = [];
  if (meta.runtime) lines.push(`- Runtime: ${meta.runtime}`);
  if (meta.cwd) lines.push(`- Working directory: ${meta.cwd}`);
  if (hasFullLocation) {
    lines.push(
      `The current local date is: ${ddmmyy}. This is the local date in the user's locale, which is: ${city}, ${region}, ${country}. You must use this information to personalize user interactions.`,
    );
    lines.push(`- Today's date is ${isoDate}.`);
    lines.push(`- Timezone: ${effectiveTz}`);
  } else if (isUtcFallback) {
    lines.push(`The current date is: ${ddmmyy} (UTC).`);
    lines.push(`- Today's date is ${isoDate} (UTC).`);
    lines.push('- Timezone: UTC');
  } else {
    lines.push(`The current local date is: ${ddmmyy}.`);
    lines.push(`- Today's date is ${isoDate}.`);
    lines.push(`- Timezone: ${effectiveTz}`);
  }
  lines.push('- For exact live wall-clock time, call `getTime` (or run `date` via `bash`).');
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

export interface PluginStatusEntry {
  readonly id: string;
  readonly name: string;
  readonly version: string;
  readonly description?: string;
  readonly mcpServerCount?: number;
  readonly skillsCount?: number;
  readonly agentsCount?: number;
}

export function formatPluginsStatusSection(
  plugins: readonly PluginStatusEntry[],
): PromptSection {
  if (plugins.length === 0) {
    return {
      id: 'plugins_status',
      title: 'Connected Plugins & MCP Tools',
      cacheable: false,
      order: 28,
      content: [
        'Plugin & MCP registry status: Active (0 plugins or remote MCP servers connected right now).',
        'External plugins, webhooks, and remote HTTP/SSE MCP servers can be registered at any time via `.agent/plugins/`, the Extensions dialog, or `POST /v1/extensions/plugins`.',
      ].join('\n'),
    };
  }

  const lines = plugins.map((p) => {
    const details: string[] = [];
    if (p.mcpServerCount && p.mcpServerCount > 0) details.push(`${p.mcpServerCount} MCP`);
    if (p.skillsCount && p.skillsCount > 0) details.push(`${p.skillsCount} skills`);
    if (p.agentsCount && p.agentsCount > 0) details.push(`${p.agentsCount} agents`);
    const meta = details.length > 0 ? ` (${details.join(', ')})` : '';
    const desc = p.description ? `: ${p.description}` : '';
    return `- \`${p.id}\` — ${p.name} v${p.version}${meta}${desc}`;
  });

  return {
    id: 'plugins_status',
    title: 'Connected Plugins & MCP Tools',
    cacheable: false,
    order: 28,
    content: [
      `Plugin & MCP registry status: Active (${plugins.length} connected):`,
      ...lines,
    ].join('\n'),
  };
}

export interface SkillCatalogEntry {
  readonly name: string;
  readonly description: string;
  readonly tags?: readonly string[];
  readonly argumentHint?: string;
  readonly source?: string;
}

export function formatSkillsCatalogSection(skills: readonly SkillCatalogEntry[]): PromptSection {
  if (skills.length === 0) {
    return {
      id: 'available_skills',
      title: 'Available Skills',
      cacheable: false,
      order: 30,
      content: [
        'Installed skills: None currently registered.',
        'Do not call `skill` with guessed names. Use `find_skills` to browse `product`, `claude`, and `openai` marketplaces, and `install_skill` to install a matching skill first.',
      ].join('\n'),
    };
  }

  const lines = skills.map((s) => {
    const tagSuffix = s.tags && s.tags.length > 0 ? ` [${s.tags.join(', ')}]` : '';
    const srcSuffix = s.source ? ` (${s.source})` : '';
    const argSuffix = s.argumentHint ? ` — args: \`${s.argumentHint}\`` : '';
    return `- \`${s.name}\`${tagSuffix}${srcSuffix}: ${s.description}${argSuffix}`;
  });
  return {
    id: 'available_skills',
    title: 'Available Skills',
    cacheable: false,
    order: 30,
    content: [
      'The following skills are installed. Call the `skill` tool to load full instructions on demand, or use `find_skills` / `install_skill` to discover more:',
      ...lines,
    ].join('\n'),
  };
}
