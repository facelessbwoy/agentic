/**
 * Plugin loader supporting both workspace discovery (`.agent/plugins/*\/plugin.json`
 * via `ExecutionEnvironment`) and programmatic API/UI manifest registration.
 */

import type {
  HookEvent,
  HookRegistration,
  McpServerConfig,
  PluginManifest,
  SkillDefinition,
} from '../../types/skills.js';
import type { ExecutionEnvironment } from '../../types/tools.js';
import { parseSkillMarkdown } from '../skills/parser.js';

export const DEFAULT_PLUGINS_DIR = '.agent/plugins';

export interface WebhookHookManifestEntry {
  readonly id: string;
  readonly event: HookEvent;
  readonly url: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly timeoutMs?: number;
  readonly toolNameMatcher?: string;
}

export interface RawPluginManifestJson {
  readonly id?: string;
  readonly name: string;
  readonly version: string;
  readonly description?: string;
  /** Relative paths inside the plugin directory pointing to SKILL.md files. */
  readonly skills?: readonly string[];
  readonly mcpServers?: readonly McpServerConfig[];
  readonly webhooks?: readonly WebhookHookManifestEntry[];
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export interface LoadedPluginRecord {
  readonly manifest: PluginManifest;
  readonly webhooks: readonly WebhookHookManifestEntry[];
  readonly source?: string;
}

export interface LoadPluginsResult {
  readonly plugins: readonly LoadedPluginRecord[];
  readonly errors: readonly { readonly path: string; readonly error: string }[];
}

function parentDir(filePath: string): string {
  const normalized = filePath.replace(/\\/g, '/');
  const idx = normalized.lastIndexOf('/');
  return idx === -1 ? '.' : normalized.slice(0, idx);
}

function joinPosix(base: string, rel: string): string {
  const cleanBase = base.replace(/\\/g, '/').replace(/\/+$/, '');
  const cleanRel = rel.replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '');
  return cleanBase === '.' || cleanBase === '' ? cleanRel : `${cleanBase}/${cleanRel}`;
}

export function normalizePluginManifest(
  raw: RawPluginManifestJson,
  options: {
    readonly loadedSkills?: readonly SkillDefinition[];
    readonly hooks?: readonly HookRegistration[];
  } = {},
): PluginManifest {
  const id =
    raw.id && raw.id.trim().length > 0
      ? raw.id.trim()
      : raw.name.trim().toLowerCase().replace(/[^a-z0-9_-]+/g, '-');

  return {
    id,
    name: raw.name,
    version: raw.version,
    description: raw.description,
    skills: options.loadedSkills,
    mcpServers: raw.mcpServers,
    hooks: options.hooks,
    metadata: raw.metadata,
  };
}

export async function loadPluginsFromEnvironment(
  env: ExecutionEnvironment,
  pluginsDir = DEFAULT_PLUGINS_DIR,
): Promise<LoadPluginsResult> {
  let entries;
  try {
    entries = await env.listFiles(pluginsDir, true);
  } catch {
    return { plugins: [], errors: [] };
  }

  const manifestFiles = entries
    .filter((e) => !e.isDirectory && /(?:^|\/)plugin\.json$/i.test(e.path))
    .sort((a, b) => a.path.localeCompare(b.path));

  const plugins: LoadedPluginRecord[] = [];
  const errors: { path: string; error: string }[] = [];

  for (const file of manifestFiles) {
    try {
      const jsonText = await env.readFile(file.path, 'utf8');
      const raw = JSON.parse(jsonText) as RawPluginManifestJson;

      if (!raw || typeof raw.name !== 'string' || typeof raw.version !== 'string') {
        throw new Error('plugin.json must define string "name" and "version" fields.');
      }

      const pluginDir = parentDir(file.path);
      const loadedSkills: SkillDefinition[] = [];

      if (Array.isArray(raw.skills)) {
        for (const relSkillPath of raw.skills) {
          const fullSkillPath = joinPosix(pluginDir, relSkillPath);
          const skillMd = await env.readFile(fullSkillPath, 'utf8');
          loadedSkills.push(
            parseSkillMarkdown(skillMd, {
              source: fullSkillPath,
              fallbackName: raw.name,
            }),
          );
        }
      }

      const manifest = normalizePluginManifest(raw, { loadedSkills });
      plugins.push({
        manifest,
        webhooks: Array.isArray(raw.webhooks) ? raw.webhooks : [],
        source: file.path,
      });
    } catch (err) {
      errors.push({
        path: file.path,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  return { plugins, errors };
}
