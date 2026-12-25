/**
 * Composable system prompt builder that separates stable `cacheable: true`
 * prefix sections from volatile `cacheable: false` dynamic context sections.
 */

import type { ExecutionEnvironment } from '../types/tools.js';
import {
  SYSTEM_PROMPT_DYNAMIC_BOUNDARY,
  createDefaultStaticSections,
  formatPluginsStatusSection,
  formatRuntimeContextSection,
  formatSkillsCatalogSection,
  formatWorkspaceInstructionsSection,
  type PluginStatusEntry,
  type PromptSection,
  type RuntimeEnvironmentMeta,
  type SkillCatalogEntry,
} from './defaults.js';

export const DEFAULT_WORKSPACE_INSTRUCTIONS_PATH = '.agent/AGENTS.md';

export interface BuiltSystemPrompt {
  /** Full assembled prompt string (static prefix, optional boundary marker, dynamic suffix). */
  readonly text: string;
  /** Stable cacheable prefix portion. */
  readonly staticPart: string;
  /** Volatile per-session / per-workspace dynamic portion. */
  readonly dynamicPart: string;
  readonly sections: readonly PromptSection[];
}

export interface SystemPromptBuildOptions {
  /** Include the explicit boundary token between static and dynamic segments (default: false). */
  readonly includeDynamicBoundary?: boolean;
  /** Separator inserted between rendered sections (default: "\\n\\n"). */
  readonly separator?: string;
}

export interface BuildFromEnvironmentOptions extends SystemPromptBuildOptions {
  readonly env: ExecutionEnvironment;
  readonly workspaceInstructionsPath?: string;
  readonly workspaceInstructionsOverride?: string;
  readonly runtime?: RuntimeEnvironmentMeta;
  readonly skills?: readonly SkillCatalogEntry[];
  readonly includeDefaults?: boolean;
}

function renderSection(section: PromptSection): string {
  const body = section.content.trim();
  if (!section.title) {
    return body;
  }
  return `## ${section.title}\n\n${body}`;
}

function sortSections(sections: readonly PromptSection[]): PromptSection[] {
  return sections
    .map((section, idx) => ({ section, idx }))
    .sort((a, b) => {
      const orderDiff = (a.section.order ?? 100) - (b.section.order ?? 100);
      return orderDiff !== 0 ? orderDiff : a.idx - b.idx;
    })
    .map((entry) => entry.section);
}

export class SystemPromptBuilder {
  private readonly sections = new Map<string, PromptSection>();
  private readonly insertionOrder: string[] = [];

  public constructor(initialSections: readonly PromptSection[] = []) {
    for (const section of initialSections) {
      this.addSection(section);
    }
  }

  public static withDefaults(): SystemPromptBuilder {
    return new SystemPromptBuilder(createDefaultStaticSections());
  }

  public addSection(section: PromptSection): this {
    if (!this.sections.has(section.id)) {
      this.insertionOrder.push(section.id);
    }
    this.sections.set(section.id, section);
    return this;
  }

  public removeSection(id: string): boolean {
    return this.sections.delete(id);
  }

  public hasSection(id: string): boolean {
    return this.sections.has(id);
  }

  public setRuntimeContext(meta: RuntimeEnvironmentMeta): this {
    const section = formatRuntimeContextSection(meta);
    if (section.content.trim().length > 0) {
      this.addSection(section);
    }
    return this;
  }

  public setWorkspaceInstructions(
    instructions: string,
    source = DEFAULT_WORKSPACE_INSTRUCTIONS_PATH,
  ): this {
    if (instructions.trim().length > 0) {
      this.addSection(formatWorkspaceInstructionsSection(instructions, source));
    }
    return this;
  }

  public async loadWorkspaceInstructions(
    env: ExecutionEnvironment,
    filePath = DEFAULT_WORKSPACE_INSTRUCTIONS_PATH,
  ): Promise<boolean> {
    try {
      const content = await env.readFile(filePath, 'utf8');
      if (content.trim().length > 0) {
        this.setWorkspaceInstructions(content, filePath);
        return true;
      }
      return false;
    } catch {
      return false;
    }
  }

  public setPluginsStatus(plugins: readonly PluginStatusEntry[]): this {
    this.addSection(formatPluginsStatusSection(plugins));
    return this;
  }

  public setSkillsCatalog(skills: readonly SkillCatalogEntry[]): this {
    this.addSection(formatSkillsCatalogSection(skills));
    return this;
  }

  public getOrderedSections(): PromptSection[] {
    const active: PromptSection[] = [];
    for (const id of this.insertionOrder) {
      const section = this.sections.get(id);
      if (section && section.content.trim().length > 0) {
        active.push(section);
      }
    }

    const staticSections = sortSections(active.filter((s) => s.cacheable));
    const dynamicSections = sortSections(active.filter((s) => !s.cacheable));
    return [...staticSections, ...dynamicSections];
  }

  public build(options: SystemPromptBuildOptions = {}): BuiltSystemPrompt {
    const separator = options.separator ?? '\n\n';
    const ordered = this.getOrderedSections();

    const staticSections = ordered.filter((s) => s.cacheable);
    const dynamicSections = ordered.filter((s) => !s.cacheable);

    const staticPart = staticSections.map(renderSection).join(separator);
    const dynamicPart = dynamicSections.map(renderSection).join(separator);

    let text: string;
    if (staticPart && dynamicPart) {
      text = options.includeDynamicBoundary
        ? `${staticPart}${separator}${SYSTEM_PROMPT_DYNAMIC_BOUNDARY}${separator}${dynamicPart}`
        : `${staticPart}${separator}${dynamicPart}`;
    } else {
      text = staticPart || dynamicPart;
    }

    return {
      text,
      staticPart,
      dynamicPart,
      sections: ordered,
    };
  }
}

export async function buildSystemPromptFromEnvironment(
  options: BuildFromEnvironmentOptions,
): Promise<BuiltSystemPrompt> {
  const builder =
    options.includeDefaults === false
      ? new SystemPromptBuilder()
      : SystemPromptBuilder.withDefaults();

  if (options.runtime) {
    builder.setRuntimeContext({
      cwd: options.env.cwd,
      ...options.runtime,
    });
  } else {
    builder.setRuntimeContext({
      cwd: options.env.cwd,
      currentDate: new Date().toISOString().slice(0, 10),
    });
  }

  if (options.workspaceInstructionsOverride !== undefined) {
    builder.setWorkspaceInstructions(options.workspaceInstructionsOverride, 'programmatic');
  } else {
    await builder.loadWorkspaceInstructions(
      options.env,
      options.workspaceInstructionsPath ?? DEFAULT_WORKSPACE_INSTRUCTIONS_PATH,
    );
  }

  if (options.skills && options.skills.length > 0) {
    builder.setSkillsCatalog(options.skills);
  }

  return builder.build({
    includeDynamicBoundary: options.includeDynamicBoundary,
    separator: options.separator,
  });
}
