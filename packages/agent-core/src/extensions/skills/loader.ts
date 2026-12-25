/**
 * Discovers `.agent/skills/**\/SKILL.md` through `ExecutionEnvironment`
 * (zero direct `node:fs` dependency so it works in local, in-memory, and
 * remote sandbox runtimes identically).
 */

import type { SkillDefinition } from '../../types/skills.js';
import type { ExecutionEnvironment } from '../../types/tools.js';
import { parseSkillMarkdown } from './parser.js';

export const DEFAULT_SKILLS_DIR = '.agent/skills';

export interface LoadSkillsResult {
  readonly skills: readonly SkillDefinition[];
  readonly errors: readonly { readonly path: string; readonly error: string }[];
}

function computeBaseDir(skillPath: string): string {
  const normalized = skillPath.replace(/\\/g, '/');
  const slashIdx = normalized.lastIndexOf('/');
  return slashIdx > 0 ? normalized.slice(0, slashIdx) : '.';
}

function fallbackNameFromPath(skillPath: string): string {
  const parts = skillPath.replace(/\\/g, '/').split('/').filter(Boolean);
  if (parts.length >= 2) {
    return parts[parts.length - 2]!;
  }
  return 'unnamed-skill';
}

export async function loadSkillsFromEnvironment(
  env: ExecutionEnvironment,
  skillsDir = DEFAULT_SKILLS_DIR,
): Promise<LoadSkillsResult> {
  let entries;
  try {
    entries = await env.listFiles(skillsDir, true);
  } catch {
    return { skills: [], errors: [] };
  }

  const skillFiles = entries
    .filter((e) => !e.isDirectory && /(?:^|\/)SKILL\.md$/i.test(e.path))
    .sort((a, b) => a.path.localeCompare(b.path));

  const skills: SkillDefinition[] = [];
  const errors: { path: string; error: string }[] = [];

  for (const file of skillFiles) {
    try {
      const markdown = await env.readFile(file.path, 'utf8');
      skills.push(
        parseSkillMarkdown(markdown, {
          source: file.path,
          baseDir: computeBaseDir(file.path),
          fallbackName: fallbackNameFromPath(file.path),
        }),
      );
    } catch (err) {
      errors.push({
        path: file.path,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  return { skills, errors };
}
